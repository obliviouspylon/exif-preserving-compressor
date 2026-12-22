// The metadata engine (spec, Phase 4 section 4.2, ticket M01b): reads and
// writes JPEG and PNG metadata with the user's ExifTool.
//
// Each call starts its own ExifTool process (owner decision 2026-12-21). The
// file goes in through stdin and comes out through stdout, so nothing is
// written to disk. A long-running ExifTool would be about 0.5 s faster per
// photo, but it reads its commands from stdin and so needs temp files.
//
// Callers never pass ExifTool arguments. Writes name tags from ALLOWED_TAGS;
// the engine checks each value and builds the arguments itself.
import { runExifTool } from './exiftool.mjs';

export const MAX_FILE_BYTES = 100 * 1024 * 1024;
const TIMEOUT_MS = 60_000;
// ExifTool processes running at once; more requests wait in a queue.
const CONCURRENCY = 2;
const QUEUE_LIMIT = 32;
// The JSON of one file's tags. Large binary tags appear as placeholders.
const READ_OUTPUT_LIMIT = 16 * 1024 * 1024;

const READ_ARGS = ['-json', '-a', '-G1', '-s', '-n', '-charset', 'iptc=UTF8', '-api', 'RequestTags=ImageDataHash', '-api', 'ImageHashType=SHA256', '-'];

export class MetadataError extends Error {
  constructor(status, kind, message) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

// --- File type -------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function sniffType(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return 'image/png';
  return null;
}

// --- Allowed tags ----------------------------------------------------------

const EXIF_DATE = /^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/;
const OFFSET = /^[+-]\d{2}:\d{2}$/;
// XMP dates: 2019-06-12T14:30:00, with optional fractions and offset.
const XMP_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?([+-]\d{2}:\d{2}|Z)?$/;
const TEXT_LIMIT = 4000;
const LIST_LIMIT = 200;

const isNumber = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const text = v => typeof v === 'string' && v.length <= TEXT_LIMIT && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
const oneOf = (...values) => v => values.includes(v);
const list = v => Array.isArray(v) && v.length <= LIST_LIMIT && v.every(x => text(x) && x.length > 0);

// Tag name, as ExifTool writes it, and the check for its value. `numeric`
// writes the number itself (ExifTool's `#=`), not its printed form.
export const ALLOWED_TAGS = {
  'EXIF:DateTimeOriginal': { check: v => EXIF_DATE.test(v) },
  'EXIF:CreateDate': { check: v => EXIF_DATE.test(v) },
  'EXIF:OffsetTimeOriginal': { check: v => OFFSET.test(v) },
  'EXIF:OffsetTimeDigitized': { check: v => OFFSET.test(v) },
  'EXIF:OffsetTime': { check: v => OFFSET.test(v) },
  'EXIF:SubSecTimeOriginal': { check: v => /^\d{1,9}$/.test(v) },
  'XMP-exif:DateTimeOriginal': { check: v => XMP_DATE.test(v) },
  'XMP-photoshop:DateCreated': { check: v => XMP_DATE.test(v) },
  'XMP-xmp:CreateDate': { check: v => XMP_DATE.test(v) },
  // IPTC keeps the date and the time, with its offset, apart.
  'IPTC:DateCreated': { check: v => /^\d{4}:\d{2}:\d{2}$/.test(v), iptc: true },
  'IPTC:TimeCreated': { check: v => /^\d{2}:\d{2}:\d{2}([+-]\d{2}:\d{2})?$/.test(v), iptc: true },
  // EXIF GPS stores the size and the hemisphere apart. Zero is a position.
  'EXIF:GPSLatitude': { check: v => isNumber(v, 0, 90), numeric: true },
  'EXIF:GPSLatitudeRef': { check: oneOf('N', 'S') },
  'EXIF:GPSLongitude': { check: v => isNumber(v, 0, 180), numeric: true },
  'EXIF:GPSLongitudeRef': { check: oneOf('E', 'W') },
  'EXIF:GPSAltitude': { check: v => isNumber(v, 0, 100_000), numeric: true },
  'EXIF:GPSAltitudeRef': { check: oneOf(0, 1), numeric: true },
  // XMP GPS takes signed decimal degrees.
  'XMP-exif:GPSLatitude': { check: v => isNumber(v, -90, 90), numeric: true },
  'XMP-exif:GPSLongitude': { check: v => isNumber(v, -180, 180), numeric: true },
  'EXIF:ImageDescription': { check: text },
  'XMP-dc:Description': { check: text },
  'IPTC:Caption-Abstract': { check: v => text(v) && v.length <= 2000, iptc: true },
  // -1 is rejected, 0 unrated, 1 to 5 stars.
  'XMP-xmp:Rating': { check: v => Number.isInteger(v) && v >= -1 && v <= 5, numeric: true },
  // The Windows copies of the rating, in IFD0: stars 0 to 5 and a percentage.
  'EXIF:Rating': { check: v => Number.isInteger(v) && v >= 0 && v <= 5, numeric: true },
  'EXIF:RatingPercent': { check: v => Number.isInteger(v) && v >= 0 && v <= 100, numeric: true },
  'XMP-dc:Subject': { check: list, list: true },
  'IPTC:Keywords': { check: v => list(v) && v.every(x => x.length <= 64), list: true, iptc: true },
  'EXIF:Orientation': { check: v => Number.isInteger(v) && v >= 1 && v <= 8, numeric: true },
  'EXIF:PixelXDimension': { check: v => Number.isInteger(v) && v > 0 && v <= 1_000_000, numeric: true },
  'EXIF:PixelYDimension': { check: v => Number.isInteger(v) && v > 0 && v <= 1_000_000, numeric: true },
};

// Values go to ExifTool as ASCII with HTML character references, decoded by
// its -E option. The Windows exiftool.exe may read its command line in the
// system code page, which would garble other characters.
export function escapeValue(value) {
  let out = '';
  for (const ch of String(value)) {
    const code = ch.codePointAt(0);
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (code < 0x20 || code > 0x7e) out += `&#x${code.toString(16)};`;
    else out += ch;
  }
  return out;
}

// Turns { tag: value } into ExifTool arguments. null deletes the tag. Throws
// MetadataError for a tag off the list or a value that fails its check.
export function writeArgs(tags) {
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) throw new MetadataError(400, 'bad-tags', 'The tags must be an object of tag names and values.');
  const names = Object.keys(tags);
  if (!names.length) throw new MetadataError(400, 'bad-tags', 'No tags to write.');
  const args = [];
  let iptc = false;
  for (const name of names) {
    const rule = Object.hasOwn(ALLOWED_TAGS, name) ? ALLOWED_TAGS[name] : null;
    if (!rule) throw new MetadataError(400, 'tag-not-allowed', `${name} is not a tag this app writes.`);
    const value = tags[name];
    iptc ||= !!rule.iptc;
    if (value === null) {
      args.push(`-${name}=`);
      continue;
    }
    if (!rule.check(value)) throw new MetadataError(400, 'bad-value', `The value for ${name} is not valid.`);
    const op = rule.numeric ? '#=' : '=';
    if (rule.list) {
      // An empty assignment first, so the list replaces the old one.
      args.push(`-${name}=`);
      for (const item of value) args.push(`-${name}${op}${escapeValue(item)}`);
    } else {
      args.push(`-${name}${op}${escapeValue(value)}`);
    }
  }
  // IPTC text is Latin-1 unless the file says UTF-8.
  if (iptc) args.push('-charset', 'iptc=UTF8', '-IPTC:CodedCharacterSet=UTF8');
  return args;
}

// --- Engine ----------------------------------------------------------------

export function createMetadataEngine(tool, { timeoutMs = TIMEOUT_MS, concurrency = CONCURRENCY, queueLimit = QUEUE_LIMIT, run = runExifTool } = {}) {
  let running = 0;
  const waiting = [];

  async function slot(fn) {
    if (running >= concurrency) {
      if (waiting.length >= queueLimit) throw new MetadataError(503, 'busy', 'The photo server is busy with other metadata requests. Try again shortly.');
      await new Promise(resolve => waiting.push(resolve));
    }
    running++;
    try {
      return await fn();
    } finally {
      running--;
      waiting.shift()?.();
    }
  }

  function failed(r, what) {
    if (r.tooLarge) return new MetadataError(422, 'exiftool-failed', `ExifTool's ${what} output was larger than expected.`);
    if (r.timedOut) return new MetadataError(504, 'timeout', `ExifTool did not finish the ${what} within ${timeoutMs / 1000} s.`);
    if (r.spawnError) return new MetadataError(503, 'exiftool-unavailable', `ExifTool could not start (${r.spawnError.code || r.spawnError.message}).`);
    const detail = String(r.stderr || '').split(/\r?\n/).filter(Boolean)[0]?.slice(0, 300);
    return new MetadataError(422, 'exiftool-failed', detail ? `ExifTool refused the ${what}: ${detail}` : `ExifTool failed the ${what} with exit code ${r.code}.`);
  }

  function checkFile(bytes) {
    if (bytes.length > MAX_FILE_BYTES) throw new MetadataError(413, 'too-large', `The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
    const type = sniffType(bytes);
    if (!type) throw new MetadataError(415, 'unsupported-type', 'Only JPEG and PNG files are supported.');
    return type;
  }

  // Returns { type, tags, imageDataSha256, warnings }. ExifTool's warnings
  // about the file are reported, not fatal: reading a damaged file is how
  // the user finds out it is damaged.
  async function read(bytes) {
    const type = checkFile(bytes);
    const r = await slot(() => run(tool, READ_ARGS, bytes, timeoutMs, { outputLimit: READ_OUTPUT_LIMIT }));
    if (r.spawnError || r.timedOut || r.tooLarge) throw failed(r, 'read');
    let parsed;
    try {
      [parsed] = JSON.parse(r.stdout.toString('utf8'));
    } catch {
      throw failed({ ...r, code: r.code ?? 1 }, 'read');
    }
    if (!parsed || typeof parsed !== 'object') throw failed({ ...r, code: r.code ?? 1 }, 'read');
    if (parsed['ExifTool:Error']) throw new MetadataError(422, 'exiftool-failed', `ExifTool could not read the file: ${parsed['ExifTool:Error']}`);
    const warnings = [].concat(parsed['ExifTool:Warning'] ?? []).map(String);
    const imageDataSha256 = parsed['File:ImageDataHash'] ?? null;
    const tags = {};
    for (const [key, value] of Object.entries(parsed)) {
      // System tags describe the pipe, not the file.
      if (key === 'SourceFile' || key.startsWith('System:') || key === 'ExifTool:Warning' || key === 'ExifTool:Error' || key === 'File:ImageDataHash') continue;
      tags[key] = value;
    }
    return { type, tags, imageDataSha256, warnings };
  }

  // Returns the written file. Any message from ExifTool fails the write
  // (spec 4.2), and NoMandatory stops ExifTool adding tags of its own.
  async function write(bytes, tags) {
    const type = checkFile(bytes);
    const tagArgs = writeArgs(tags);
    const args = ['-q', '-E', '-api', 'NoMandatory=1', ...tagArgs, '-o', '-', '-'];
    // The written file can grow by the new tags, never by megabytes.
    const r = await slot(() => run(tool, args, bytes, timeoutMs, { outputLimit: bytes.length + 1024 * 1024 }));
    if (r.spawnError || r.timedOut || r.tooLarge || r.code !== 0 || r.stderr) throw failed({ ...r, code: r.code ?? 1 }, 'write');
    if (!r.stdout.length || sniffType(r.stdout) !== type) throw new MetadataError(422, 'exiftool-failed', 'ExifTool returned no file of the same type.');
    return { type, bytes: r.stdout };
  }

  return { read, write, stats: () => ({ running, waiting: waiting.length }) };
}
