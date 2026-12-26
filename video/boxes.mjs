// Reads the box structure of an MP4 file and copies the original's metadata
// into the new one byte for byte (trial VC01). ffmpeg and ExifTool lose data
// they do not know, such as Samsung's phone model and preview.
import { open } from 'node:fs/promises';

const HEAD = 16;
const MAX_MOOV = 256 * 1024 * 1024;
// Boxes that describe the stored video itself. The new file has its own.
const STRUCTURE = ['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'styp', 'sidx', 'moof', 'mfra', 'pdin'];
const MOOV_STRUCTURE = ['mvhd', 'trak', 'iods', 'mvex', 'free', 'skip'];

export class BoxError extends Error {}

function readHeader(b, at, end) {
  if (at + 8 > end) throw new BoxError('The file structure is damaged.');
  let size = b.readUInt32BE(0);
  let head = 8;
  if (size === 1) {
    if (b.length < 16) throw new BoxError('The file structure is damaged.');
    size = Number(b.readBigUInt64BE(8));
    head = 16;
  } else if (size === 0) size = end - at;
  if (size < head || at + size > end) throw new BoxError('The file structure is damaged.');
  return { type: b.toString('latin1', 4, 8), start: at, head, end: at + size };
}

// The boxes inside a buffer range.
export function parseBoxes(b, from = 0, to = b.length) {
  const list = [];
  for (let at = from; at < to;) {
    // Some writers end udta with four zero bytes.
    if (to - at < 8) break;
    const box = readHeader(b.subarray(at, Math.min(to, at + HEAD)), at, to);
    list.push(box);
    at = box.end;
  }
  return list;
}

export async function readRange(file, start, end) {
  const b = Buffer.alloc(end - start);
  for (let done = 0; done < b.length;) {
    const { bytesRead } = await file.read(b, done, b.length - done, start + done);
    if (!bytesRead) throw new BoxError('The file ended early.');
    done += bytesRead;
  }
  return b;
}

export async function topLevel(file) {
  const { size } = await file.stat();
  const list = [];
  for (let at = 0; at < size;) {
    const box = readHeader(await readRange(file, at, Math.min(size, at + HEAD)), at, size);
    list.push(box);
    at = box.end;
  }
  return list;
}

export const children = (b, box) => parseBoxes(b, box.start + box.head, box.end);
export const bytesOf = (b, box) => b.subarray(box.start, box.end);
export function find(b, box, ...path) {
  return path.reduce((at, type) => at && children(b, at).find(x => x.type === type), box);
}

export async function readMoov(file, top) {
  const box = top.find(x => x.type === 'moov');
  if (!box) throw new BoxError('The file has no moov box.');
  if (box.end - box.start > MAX_MOOV) throw new BoxError('The file structure is too large.');
  const b = await readRange(file, box.start, box.end);
  return { b, root: { ...box, start: 0, end: b.length } };
}

async function hasContent(file, box) {
  const step = 1024 * 1024;
  for (let at = box.start + box.head; at < box.end; at += step) {
    if ((await readRange(file, at, Math.min(box.end, at + step))).some(x => x !== 0)) return true;
  }
  return false;
}

// { brand, tracks, linkedTracks, hiddenData } for blockReason().
export async function listBoxes(path) {
  const file = await open(path, 'r');
  try {
    const top = await topLevel(file);
    const ftyp = top.find(x => x.type === 'ftyp');
    const { b, root } = await readMoov(file, top);
    let hiddenData = false;
    // Security cameras store their own data in a skip box.
    for (const box of top) if (box.type === 'skip' && !hiddenData) hiddenData = await hasContent(file, box);
    const traks = children(b, root).filter(x => x.type === 'trak');
    return {
      brand: ftyp ? (await readRange(file, ftyp.start + ftyp.head, ftyp.start + ftyp.head + 4)).toString('latin1') : null,
      tracks: traks.length,
      // A tref box names other tracks, for example a second audio track that
      // replaces the first. ffmpeg does not keep it.
      linkedTracks: traks.some(t => find(b, t, 'tref')),
      hiddenData,
    };
  } finally {
    await file.close();
  }
}

export function makeBox(type, ...parts) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + parts.reduce((n, p) => n + p.length, 0));
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, ...parts]);
}

// Creation and modification dates in mvhd, tkhd and mdhd. Version 1 boxes
// hold 64-bit dates.
function copyDates(from, to) {
  for (const k of [0, 1]) {
    const date = from[8] ? from.readBigUInt64BE(12 + 8 * k) : BigInt(from.readUInt32BE(12 + 4 * k));
    if (to[8]) to.writeBigUInt64BE(date, 12 + 8 * k);
    else if (date > 0xffffffffn) throw new BoxError('A date does not fit the new file.');
    else to.writeUInt32BE(Number(date), 12 + 4 * k);
  }
}

function copyTail(from, to, length, skipEnd = 0) {
  from.copy(to, to.length - length, from.length - length, from.length - skipEnd);
}

const handler = (b, trak) => {
  const h = find(b, trak, 'mdia', 'hdlr');
  return h ? b.toString('latin1', h.start + h.head + 8, h.start + h.head + 12) : null;
};

// One track of the new file with the original's dates, language, layer,
// rotation, handler name and track metadata.
function rebuildTrak(o, oTrak, e, eTrak) {
  const parts = [];
  const seen = new Set();
  for (const box of children(e, eTrak)) {
    seen.add(box.type);
    const copy = Buffer.from(bytesOf(e, box));
    if (box.type === 'tkhd') {
      const from = bytesOf(o, find(o, oTrak, 'tkhd'));
      copyDates(from, copy);
      from.copy(copy, 9, 9, 12); // flags
      copyTail(from, copy, 52); // layer, group, volume, matrix, picture size
    } else if (box.type === 'mdia') {
      const inner = children(e, box).map(m => {
        const original = find(o, oTrak, 'mdia', m.type);
        if (m.type === 'hdlr' && original) return bytesOf(o, original);
        const part = Buffer.from(bytesOf(e, m));
        if (m.type === 'mdhd') {
          copyDates(bytesOf(o, original), part);
          copyTail(bytesOf(o, original), part, 4, 2); // language
        }
        return part;
      });
      parts.push(makeBox('mdia', ...inner));
      continue;
    }
    if (box.type !== 'udta' && box.type !== 'meta') parts.push(copy);
  }
  for (const box of children(o, oTrak)) if (['udta', 'meta', 'uuid'].includes(box.type)) parts.push(bytesOf(o, box));
  return makeBox('trak', ...parts);
}

// Whole numbers in boxes whose layout depends on their version. `at` is the
// offset in a version 0 box, `at1` in a version 1 box.
const readField = (b, at, at1) => (b[8] ? Number(b.readBigUInt64BE(at1)) : b.readUInt32BE(at));
const writeField = (b, value, at, at1) => { if (b[8]) b.writeBigUInt64BE(BigInt(value), at1); else b.writeUInt32BE(value, at); };
const scaleOf = b => b.readUInt32BE(b[8] ? 28 : 20); // mvhd and mdhd

// A copy of a box with one inner box replaced by change(bytes).
function edit(b, box, path, change) {
  if (!path.length) return change(Buffer.from(bytesOf(b, box)));
  return makeBox(box.type, ...children(b, box).map(x => (x.type === path[0] ? edit(b, x, path.slice(1), change) : bytesOf(b, x))));
}
export const editRoot = (b, path, change) => edit(b, parseBoxes(b)[0], path, change);

// ffmpeg does not keep how long the last picture stays on screen. Gives the
// video track the original's length by changing the time of its last frame.
export function matchLength(trak, seconds, movieScale) {
  const root = parseBoxes(trak)[0];
  const tkhd = bytesOf(trak, find(trak, root, 'tkhd'));
  const mdhd = bytesOf(trak, find(trak, root, 'mdia', 'mdhd'));
  const wanted = Math.round(seconds * movieScale);
  const before = readField(tkhd, 28, 36);
  const change = Math.round((wanted - before) / movieScale * scaleOf(mdhd));
  if (!wanted || !before || !change || Math.abs(wanted - before) > movieScale) return trak;
  const stts = bytesOf(trak, find(trak, root, 'mdia', 'minf', 'stbl', 'stts'));
  const end = stts.length - 8;
  const count = stts.readUInt32BE(end);
  const last = stts.readUInt32BE(end + 4) + change;
  if (last <= 0) return trak;
  let out = editRoot(trak, ['mdia', 'minf', 'stbl', 'stts'], b => {
    if (count === 1) {
      b.writeUInt32BE(last, end + 4);
      return b;
    }
    b.writeUInt32BE(count - 1, end);
    b.writeUInt32BE(b.readUInt32BE(12) + 1, 12);
    const entry = Buffer.alloc(8);
    entry.writeUInt32BE(1);
    entry.writeUInt32BE(last, 4);
    const longer = Buffer.concat([b, entry]);
    longer.writeUInt32BE(longer.length);
    return longer;
  });
  out = editRoot(out, ['mdia', 'mdhd'], b => { writeField(b, readField(b, 24, 32) + change, 24, 32); return b; });
  out = editRoot(out, ['tkhd'], b => { writeField(b, wanted, 28, 36); return b; });
  return editRoot(out, ['edts', 'elst'], b => {
    const at = b.length - (b[8] ? 20 : 12);
    if (b[8]) b.writeBigUInt64BE(b.readBigUInt64BE(at) + BigInt(wanted - before), at);
    else b.writeUInt32BE(b.readUInt32BE(at) + wanted - before, at);
    return b;
  });
}

const trackLength = trak => readField(bytesOf(trak, find(trak, parseBoxes(trak)[0], 'tkhd')), 28, 36);

// The new file's moov with everything of the original that is not about how
// the video is stored.
export function rebuildMoov(o, e) {
  const [oRoot, eRoot] = [o, e].map(b => parseBoxes(b)[0]);
  const oTraks = children(o, oRoot).filter(x => x.type === 'trak');
  const eTraks = children(e, eRoot).filter(x => x.type === 'trak');
  if (oTraks.length !== eTraks.length || oTraks.some((t, i) => handler(o, t) !== handler(e, eTraks[i]))) throw new BoxError('The tracks of the new file are in another order.');
  const mvhd = Buffer.from(bytesOf(e, find(e, eRoot, 'mvhd')));
  const from = bytesOf(o, find(o, oRoot, 'mvhd'));
  copyDates(from, mvhd);
  copyTail(from, mvhd, 80, 4); // rate, volume, matrix, preview times
  const traks = eTraks.map((t, i) => {
    const trak = rebuildTrak(o, oTraks[i], e, t);
    if (handler(o, oTraks[i]) !== 'vide') return trak;
    return matchLength(trak, trackLength(bytesOf(o, oTraks[i])) / scaleOf(from), scaleOf(mvhd));
  });
  writeField(mvhd, Math.max(...traks.map(trackLength)), 24, 32);
  return makeBox(
    'moov',
    mvhd,
    ...traks,
    ...children(o, oRoot).filter(x => !MOOV_STRUCTURE.includes(x.type)).map(x => bytesOf(o, x)),
  );
}

// Changes `encoded` in place. ffmpeg must have written moov as the last box,
// which it does without +faststart, so the video data does not move.
export async function copyMetadataBoxes(original, encoded) {
  const from = await open(original, 'r');
  try {
    const to = await open(encoded, 'r+');
    try {
      const oTop = await topLevel(from);
      const eTop = await topLevel(to);
      const last = eTop.at(-1);
      if (last.type !== 'moov') throw new BoxError('The new file has its structure in another place.');
      const moov = rebuildMoov((await readMoov(from, oTop)).b, (await readMoov(to, eTop)).b);
      let at = last.start;
      await to.truncate(at);
      const write = async b => { await to.write(b, 0, b.length, at); at += b.length; };
      await write(moov);
      // Samsung's trailer and other data after the video.
      for (const box of oTop) if (!STRUCTURE.includes(box.type)) await write(await readRange(from, box.start, box.end));
      await to.sync();
    } finally {
      await to.close();
    }
  } finally {
    await from.close();
  }
}
