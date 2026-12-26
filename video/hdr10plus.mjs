// HDR10+ data tells a screen how bright each frame is. HEVC keeps it in SEI
// messages and AV1 in metadata OBUs, with the same bytes inside. SVT-AV1 does
// not write it, so this copies it from the original into the finished encode.
import { open } from 'node:fs/promises';
import { BoxError, bytesOf, children, editRoot, find, makeBox, parseBoxes, readMoov, readRange, topLevel } from './boxes.mjs';
import { INPUT } from './probe.mjs';
import { run } from './tools.mjs';

// United States, Samsung, provider code 1, application 4 (SMPTE ST 2094-40).
const MARK = Buffer.from('b5003c000104', 'hex');
const isHdr10Plus = b => b.length > MARK.length && b.subarray(0, MARK.length).equals(MARK);
const FIRST_READ = 16 * 1024;

const [OBU_FRAME_HEADER, OBU_METADATA, OBU_FRAME] = [3, 5, 6];
const METADATA_T35 = 4;

function one(found) {
  if (found.length > 1) throw new BoxError('A frame has HDR10+ data twice.');
  return found[0] ?? null;
}

// --- HEVC ---------------------------------------------------------------------

// The HDR10+ data of one SEI unit, without the bytes that HEVC inserts so
// that data never looks like the start of a unit.
export function seiPayloads(nal) {
  const plain = [];
  for (let i = 2, zeros = 0; i < nal.length; i++) {
    if (zeros >= 2 && nal[i] === 3) { zeros = 0; continue; }
    zeros = nal[i] === 0 ? zeros + 1 : 0;
    plain.push(nal[i]);
  }
  const b = Buffer.from(plain);
  const list = [];
  let at = 0;
  const number = () => {
    let n = 0;
    while (b[at] === 0xff) { n += 255; at++; }
    return n + (b[at++] ?? NaN);
  };
  // The last byte only marks the end.
  while (at < b.length - 1) {
    const type = number();
    const size = number();
    if (!(at + size <= b.length)) throw new BoxError('The HDR data of a frame is damaged.');
    const data = b.subarray(at, at + size);
    if (type === 4 && isHdr10Plus(data)) list.push(data);
    at += size;
  }
  return list;
}

// The HDR10+ data of one stored HEVC frame, or null. SEI units of a frame
// come before its picture, so a large frame is not read to its end.
export function hevcPayload(sample, lengthSize, total = sample.length) {
  const found = [];
  for (let at = 0; at < total;) {
    if (at + lengthSize + 2 > sample.length) return sample.length < total ? undefined : one(found);
    const size = sample.readUIntBE(at, lengthSize);
    const type = (sample[at + lengthSize] >> 1) & 63;
    if (type < 32) break; // the picture
    const end = at + lengthSize + size;
    if (end > total) throw new BoxError('A frame of the video is damaged.');
    if (type === 39) {
      if (end > sample.length) return undefined; // read more
      found.push(...seiPayloads(sample.subarray(at + lengthSize, end)));
    }
    at = end;
  }
  return one(found);
}

function videoTrak(b, root) {
  return children(b, root).findIndex(x => {
    const h = x.type === 'trak' && find(b, x, 'mdia', 'hdlr');
    return h && b.toString('latin1', h.start + h.head + 8, h.start + h.head + 12) === 'vide';
  });
}

// How many bytes hold the length of each unit, from the hvcC box.
function lengthSizeOf(b, root) {
  const stsd = find(b, children(b, root)[videoTrak(b, root)], 'mdia', 'minf', 'stbl', 'stsd');
  const entry = parseBoxes(b, stsd.start + stsd.head + 8, stsd.end)[0];
  const hvcC = parseBoxes(b, entry.start + entry.head + 78, entry.end).find(x => x.type === 'hvcC');
  if (!hvcC) throw new BoxError('The file does not describe its video.');
  return (b[hvcC.start + hvcC.head + 21] & 3) + 1;
}

// --- AV1 ----------------------------------------------------------------------

function leb128(n) {
  const out = [];
  do {
    out.push((n & 127) | (n > 127 ? 128 : 0));
    n >>>= 7;
  } while (n);
  return Buffer.from(out);
}

export function parseObus(b) {
  const list = [];
  for (let at = 0; at < b.length;) {
    const start = at;
    const head = b[at++];
    if (head & 4) at++;
    let size = b.length - at;
    if (head & 2) {
      size = 0;
      for (let i = 0; ; i++) {
        if (i === 8 || at >= b.length) throw new BoxError('A frame of the new file is damaged.');
        size += (b[at] & 127) * 2 ** (7 * i);
        if (!(b[at++] & 128)) break;
      }
    }
    if (at + size > b.length) throw new BoxError('A frame of the new file is damaged.');
    list.push({ type: (head >> 3) & 15, start, data: at, end: at + size });
    at += size;
  }
  return list;
}

const makeObu = payload => {
  const content = Buffer.concat([Buffer.from([METADATA_T35]), payload, Buffer.from([0x80])]);
  return Buffer.concat([Buffer.from([OBU_METADATA << 3 | 2]), leb128(content.length), content]);
};

// A stored AV1 frame can hold hidden frames before the one that is shown. The
// data belongs right before the last one.
export function insertPayload(sample, payload) {
  const shown = parseObus(sample).findLast(o => o.type === OBU_FRAME_HEADER || o.type === OBU_FRAME);
  if (!shown) throw new BoxError('A frame of the new file has no picture.');
  return Buffer.concat([sample.subarray(0, shown.start), makeObu(payload), sample.subarray(shown.start)]);
}

export function av1Payload(sample) {
  return one(parseObus(sample)
    .filter(o => o.type === OBU_METADATA && sample[o.data] === METADATA_T35)
    .map(o => sample.subarray(o.data + 1, sample.subarray(0, o.end).findLastIndex(x => x !== 0)))
    .filter(isHdr10Plus));
}

// --- Files --------------------------------------------------------------------

// The HDR10+ data of every frame in the order they are shown, null where a
// frame has none.
export async function readPayloads(tools, path, codec, { signal } = {}) {
  const { stdout } = await run(tools.ffprobe, ['-v', 'error', ...INPUT, '-select_streams', 'v:0', '-show_entries', 'packet=pts,size,pos,flags', '-of', 'csv=p=0', path], { signal });
  const packets = stdout.toString().split(/\r?\n/).filter(Boolean).map(line => {
    const [pts, size, pos, flags = ''] = line.split(',');
    return { pts: Number(pts), size: Number(size), pos: Number(pos), flags };
  });
  if (packets.some(p => ![p.pts, p.size, p.pos].every(Number.isFinite))) throw new BoxError('The file does not say where its frames are.');
  const file = await open(path, 'r');
  try {
    const { b, root } = await readMoov(file, await topLevel(file));
    const lengthSize = codec === 'hevc' ? lengthSizeOf(b, root) : 0;
    for (const p of packets) {
      signal?.throwIfAborted();
      if (codec === 'hevc') {
        p.payload = hevcPayload(await readRange(file, p.pos, p.pos + Math.min(p.size, FIRST_READ)), lengthSize, p.size);
        if (p.payload === undefined) p.payload = hevcPayload(await readRange(file, p.pos, p.pos + p.size), lengthSize);
      } else p.payload = av1Payload(await readRange(file, p.pos, p.pos + p.size));
    }
  } finally {
    await file.close();
  }
  // Frames that an edit list hides carry a D and are not in the copy.
  return packets.filter(p => !p.flags.includes('D')).sort((x, y) => x.pts - y.pts).map(p => p.payload && Buffer.from(p.payload));
}

export const samePayloads = (a, b) => a.length === b.length && a.every((x, i) => (x && b[i] ? x.equals(b[i]) : x === b[i]));

const numbers = (b, from, count, step = 4) => Array.from({ length: count }, (_, i) => b.readUInt32BE(from + step * i));

// The chunks of one track: where each starts, and the sizes of its samples.
function readChunks(b, trak) {
  const table = type => { const x = find(b, trak, 'mdia', 'minf', 'stbl', type); return x && bytesOf(b, x); };
  const stsz = table('stsz');
  const stsc = table('stsc');
  const [stco, co64] = [table('stco'), table('co64')];
  if (!stsz || !stsc || !(stco || co64)) throw new BoxError('The new file has a track without a sample table.');
  const count = stsz.readUInt32BE(16);
  const fixed = stsz.readUInt32BE(12);
  const sizes = fixed ? Array(count).fill(fixed) : numbers(stsz, 20, count);
  const offsets = stco ? numbers(stco, 16, stco.readUInt32BE(12)) : Array.from({ length: co64.readUInt32BE(12) }, (_, i) => Number(co64.readBigUInt64BE(16 + 8 * i)));
  const runs = stsc.readUInt32BE(12);
  const [first, per] = [numbers(stsc, 16, runs, 12), numbers(stsc, 20, runs, 12)];
  let sample = 0;
  let r = 0;
  const chunks = offsets.map((offset, i) => {
    while (r + 1 < runs && first[r + 1] <= i + 1) r++;
    const list = sizes.slice(sample, sample + per[r]);
    sample += per[r];
    return { offset, sizes: list };
  });
  if (sample !== count) throw new BoxError('The sample table of the new file is damaged.');
  return chunks;
}

const table = (type, head, values, wide = false) => {
  const b = Buffer.alloc(4 + 4 * head.length + values.length * (wide ? 8 : 4));
  head.forEach((v, i) => b.writeUInt32BE(v, 4 + 4 * i));
  values.forEach((v, i) => (wide ? b.writeBigUInt64BE(BigInt(v), 4 + 4 * head.length + 8 * i) : b.writeUInt32BE(v, 4 + 4 * head.length + 4 * i)));
  return makeBox(type, b);
};

// Writes `input`, an AV1 file from ffmpeg, to `output` with payloads[i] in
// frame i. The other tracks and all times stay the same.
export async function addPayloads(input, output, payloads, { signal } = {}) {
  const from = await open(input, 'r');
  try {
    const to = await open(output, 'wx');
    try {
      const top = await topLevel(from);
      const { b, root } = await readMoov(from, top);
      const boxes = children(b, root);
      const video = videoTrak(b, root);
      const chunks = boxes.flatMap((x, t) => (x.type === 'trak' ? readChunks(b, x).map((c, i) => ({ ...c, t, i })) : []));
      let frame = 0;
      for (const c of chunks) if (c.t === video) { c.frame = frame; frame += c.sizes.length; }
      if (frame !== payloads.length) throw new BoxError('The new file has another number of frames.');

      let at = 0;
      const write = async data => { await to.writeFile(data); at += data.length; };
      const ftyp = top.find(x => x.type === 'ftyp');
      await write(await readRange(from, ftyp.start, ftyp.end));
      const mdat = at;
      await write(Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from('mdat'), Buffer.alloc(8)]));
      for (const c of [...chunks].sort((x, y) => x.offset - y.offset)) {
        signal?.throwIfAborted();
        const data = await readRange(from, c.offset, c.offset + c.sizes.reduce((n, s) => n + s, 0));
        c.moved = at;
        if (c.t !== video) { await write(data); continue; }
        let done = 0;
        const samples = c.sizes.map((size, k) => {
          const sample = data.subarray(done, done += size);
          const payload = payloads[c.frame + k];
          return payload ? insertPayload(sample, payload) : sample;
        });
        c.sizes = samples.map(s => s.length);
        await write(Buffer.concat(samples));
      }
      const size = Buffer.alloc(8);
      size.writeBigUInt64BE(BigInt(at - mdat));

      const wide = at > 0xffffffff;
      const moov = makeBox('moov', ...boxes.map((x, t) => {
        if (x.type !== 'trak') return bytesOf(b, x);
        const mine = chunks.filter(c => c.t === t);
        const path = ['mdia', 'minf', 'stbl'];
        let trak = bytesOf(b, x);
        const offsets = () => table(wide ? 'co64' : 'stco', [mine.length], mine.map(c => c.moved), wide);
        for (const type of ['stco', 'co64']) trak = editRoot(trak, [...path, type], offsets);
        if (t !== video) return trak;
        const sizes = mine.flatMap(c => c.sizes);
        return editRoot(trak, [...path, 'stsz'], () => table('stsz', [0, sizes.length], sizes));
      }));
      await write(moov);
      await to.write(size, 0, 8, mdat + 8);
      await to.sync();
    } finally {
      await to.close();
    }
  } finally {
    await from.close();
  }
}
