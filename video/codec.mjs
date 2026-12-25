// Finds the video codec of an MP4 or MOV file that is still in Immich. Immich
// does not list codecs, so this reads the few kilobytes of the file that name
// it, and follows the box sizes past everything else.
const WINDOW = 16 * 1024;
const MAX_READS = 12;
const MAX_BOXES = 200;

const NAMES = { avc1: 'h264', avc3: 'h264', hvc1: 'hevc', hev1: 'hevc', dvh1: 'hevc', dvhe: 'hevc', av01: 'av1' };
export const CODECS = ['h264', 'hevc', 'av1', 'other'];

// size: of the file. read(start, end) returns those bytes, end not included.
// Returns 'h264', 'hevc', 'av1', 'other', or null when the file does not say
// within a few reads.
export async function readCodec(size, read) {
  let window = { start: 0, bytes: Buffer.alloc(0) };
  let reads = 0;
  let boxes = 0;
  const bytes = async (at, length) => {
    if (at < window.start || at + length > window.start + window.bytes.length) {
      if (at + length > size || ++reads > MAX_READS) return null;
      window = { start: at, bytes: await read(at, Math.min(size, at + Math.max(WINDOW, length))) };
      if (window.bytes.length < length) return null;
    }
    return window.bytes.subarray(at - window.start, at - window.start + length);
  };
  // The first box between two places for which test(box) is true.
  const find = async (from, to, test) => {
    for (let at = from; at + 8 <= to;) {
      if (++boxes > MAX_BOXES) return null;
      const head = await bytes(at, 8);
      if (!head) return null;
      let length = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      let skip = 8;
      if (length === 1) {
        const long = await bytes(at + 8, 8);
        if (!long) return null;
        length = Number(long.readBigUInt64BE(0));
        skip = 16;
      } else if (length === 0) length = to - at;
      if (length < skip || at + length > to) return null;
      const box = { type, from: at + skip, to: at + length };
      if (await test(box)) return box;
      at = box.to;
    }
    return null;
  };
  const child = (box, type) => box && find(box.from, box.to, b => b.type === type);

  const moov = await find(0, size, b => b.type === 'moov');
  let media = null;
  if (!moov) return null;
  await find(moov.from, moov.to, async trak => {
    if (trak.type !== 'trak') return false;
    const mdia = await child(trak, 'mdia');
    const hdlr = await child(mdia, 'hdlr');
    const kind = hdlr && await bytes(hdlr.from + 8, 4);
    if (kind?.toString('latin1') !== 'vide') return false;
    media = mdia;
    return true;
  });
  const stsd = await child(await child(await child(media, 'minf'), 'stbl'), 'stsd');
  // Version and flags, the number of entries, then the size of the first one.
  const entry = stsd && await bytes(stsd.from + 12, 4);
  return entry ? NAMES[entry.toString('latin1')] ?? 'other' : null;
}
