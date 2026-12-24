// The metadata plan (spec, Phase 4 sections 4.3 and 4.5, ticket M03): the
// user's choice per field, the tags that carry it into the compressed photo,
// and the check of ExifTool's read-back. Pure, so Node unit tests import it.
//
// Tag policy (owner decision 2026-12-22): write the field's main tag, and
// update every other place the file already holds that field, so no copy
// disagrees. No new EXIF, XMP or IPTC copies beyond the main tag, and never
// IPTC in a PNG, where ExifTool warns and the engine fails the write.
//
// A plan is { [fieldId]: { choice, value } } for the fields that change.
// choice is 'immich', 'manual' or 'clear'; value is the field's comparable
// form from normalize.js (null to clear).
import { GPS_TOLERANCE, normalizeEmbedded, parseDate, parseOffset, sameWall } from './normalize.js';

// The fields the user may change: capture date and time, location and
// description (owner decisions 2026-12-22). Immich keeps edits to these in
// its database, not in the photo. Every other tag, camera, lens and
// exposure included, is kept exactly as it is, and the photo server
// refuses to write it.
export const EDITABLE = [
  { id: 'date', label: 'Capture date and time' },
  { id: 'offset', label: 'UTC offset' },
  { id: 'gps', label: 'Latitude and longitude' },
  { id: 'description', label: 'Description' },
];

export const CHOICE_TEXT = { keep: 'Keep the file\'s value', immich: 'Use Immich\'s value', manual: 'Enter a value', clear: 'Remove it' };

// ExifTool reads a tag under its exact group (ExifIFD, IFD0, GPS) and writes
// it under the family name (EXIF). Read name -> write name.
const WRITE_NAME = {
  'ExifIFD:DateTimeOriginal': 'EXIF:DateTimeOriginal',
  'ExifIFD:OffsetTimeOriginal': 'EXIF:OffsetTimeOriginal',
  'ExifIFD:SubSecTimeOriginal': 'EXIF:SubSecTimeOriginal',
  'XMP-exif:DateTimeOriginal': 'XMP-exif:DateTimeOriginal',
  'XMP-photoshop:DateCreated': 'XMP-photoshop:DateCreated',
  'IPTC:DateCreated': 'IPTC:DateCreated',
  'IPTC:TimeCreated': 'IPTC:TimeCreated',
  'GPS:GPSLatitude': 'EXIF:GPSLatitude',
  'GPS:GPSLatitudeRef': 'EXIF:GPSLatitudeRef',
  'GPS:GPSLongitude': 'EXIF:GPSLongitude',
  'GPS:GPSLongitudeRef': 'EXIF:GPSLongitudeRef',
  'GPS:GPSAltitude': 'EXIF:GPSAltitude',
  'GPS:GPSAltitudeRef': 'EXIF:GPSAltitudeRef',
  'XMP-exif:GPSLatitude': 'XMP-exif:GPSLatitude',
  'XMP-exif:GPSLongitude': 'XMP-exif:GPSLongitude',
  'IFD0:ImageDescription': 'EXIF:ImageDescription',
  'XMP-dc:Description': 'XMP-dc:Description',
  'IPTC:Caption-Abstract': 'IPTC:Caption-Abstract',
  'IPTC:CodedCharacterSet': 'IPTC:CodedCharacterSet',
};
const READ_NAME = Object.fromEntries(Object.entries(WRITE_NAME).map(([r, w]) => [w, r]));

// Tags a write may add or change besides the ones it names: the block
// headers ExifTool creates, the IPTC digests, and Composite tags, which
// ExifTool works out from others and which are not in the file.
const STRUCTURAL = new Set([
  'XMP-x:XMPToolkit', 'File:ExifByteOrder', 'File:CurrentIPTCDigest', 'Photoshop:IPTCDigest',
  'IPTC:EnvelopeRecordVersion', 'IPTC:ApplicationRecordVersion',
]);
// Where embedded data starts in the file. Adding a GPS block moves the
// thumbnail and an HDR gain map along, so ExifTool updates these pointers.
// The data itself is compared through its length tags, which must not change.
// The exception is MPImage1, the main image, whose length includes its metadata.
const POSITION = /^(IFD1:ThumbnailOffset|MPImage\d+:MPImageStart|MPImage1:MPImageLength)$/;
// A WebP without metadata gets the extended container with its first block.
const becameExtended = (key, before, after) => key === 'RIFF:WebP_Flags' || (key === 'File:FileType' && before === 'WEBP' && after === 'Extended WEBP');
const isDerived = key => key.startsWith('Composite:') || STRUCTURAL.has(key) || POSITION.test(key);

const has = (tags, readName) => tags[readName] !== undefined && tags[readName] !== null && tags[readName] !== '';
const exifDate = wall => `${wall.slice(0, 10).replace(/-/g, ':')} ${wall.slice(11, 19)}`;
const withSeconds = wall => (wall.length === 16 ? `${wall}:00` : wall.slice(0, 19));

export class PlanError extends Error {}

// --- Manual values -------------------------------------------------------------

// Turns what the user typed into the field's value. Returns { value } or
// { error }.
export function parseManual(id, text) {
  const t = String(text ?? '').trim();
  switch (id) {
    case 'date': {
      // <input type="datetime-local" step="1"> gives 2019-06-12T14:30 or 2019-06-12T14:30:05.
      const d = parseDate(t);
      if (!d || d.offset || d.fraction) return { error: 'Enter a date and time such as 2019-06-12 14:30:00.' };
      return { value: withSeconds(d.wall) };
    }
    case 'offset': {
      const o = parseOffset(t);
      if (!o) return { error: 'Enter an offset such as +01:00 or -04:00.' };
      const [h, m] = o.slice(1).split(':').map(Number);
      if (h > 14 || m > 59 || (h === 14 && m > 0)) return { error: 'Offsets run from -14:00 to +14:00.' };
      return { value: o };
    }
    case 'gps': {
      const parts = t.split(/[,\s]+/).filter(Boolean).map(Number);
      if (parts.length !== 2 || parts.some(n => !Number.isFinite(n))) return { error: 'Enter latitude and longitude in degrees, such as 43.6426, -79.3871.' };
      const [lat, lon] = parts.map(n => (Object.is(n, -0) ? 0 : n));
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return { error: 'Latitude runs from -90 to 90 and longitude from -180 to 180.' };
      return { value: [lat, lon] };
    }
    case 'description': {
      if (!t) return { error: 'Enter a description, or choose to remove it.' };
      if (t.length > 2000) return { error: 'A description can be at most 2,000 characters.' };
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(t)) return { error: 'The description holds a control character.' };
      return { value: t.normalize('NFC') };
    }
    default:
      return { error: 'This field cannot be changed.' };
  }
}

// --- Tags ------------------------------------------------------------------------

// before: the /api/metadata/read answer for the photo the tags go into.
// type: 'image/jpeg', 'image/png' or 'image/webp', which has no IPTC and is
// otherwise treated like a JPEG. Returns { tag: value or null }, null to
// delete. Throws PlanError when the plan cannot be written into this type.
export function buildTags(plan, before, type) {
  const tags = before.tags || {};
  const png = type === 'image/png';
  const out = {};
  const set = (readName, value) => { out[WRITE_NAME[readName]] = value; };
  const setIfPresent = (readName, value) => { if (has(tags, readName)) set(readName, value); };
  const deleteIfPresent = (...names) => names.forEach(n => setIfPresent(n, null));

  // Date and offset together, because XMP and IPTC dates carry the offset.
  if (plan.date || plan.offset) {
    const current = normalizeEmbedded(tags);
    const dateChanges = !!plan.date;
    const wall = dateChanges ? plan.date.value : null;
    const offset = plan.offset ? plan.offset.value : current.offset.value;
    // An XMP date gets the new offset; without a new date it keeps its own wall time.
    const xmpDate = (ownWall, off) => `${withSeconds(ownWall)}${off ?? ''}`;

    if (dateChanges && wall === null) {
      deleteIfPresent('ExifIFD:DateTimeOriginal', 'ExifIFD:SubSecTimeOriginal', 'XMP-exif:DateTimeOriginal', 'XMP-photoshop:DateCreated', 'IPTC:DateCreated', 'IPTC:TimeCreated');
    } else if (dateChanges) {
      // Main tag: EXIF in a JPEG, XMP in a PNG. Other copies only where present.
      if (png) setIfPresent('ExifIFD:DateTimeOriginal', exifDate(wall));
      else set('ExifIFD:DateTimeOriginal', exifDate(wall));
      // A fraction of a second belongs to the old time.
      deleteIfPresent('ExifIFD:SubSecTimeOriginal');
      if (png) set('XMP-exif:DateTimeOriginal', xmpDate(wall, offset));
      else setIfPresent('XMP-exif:DateTimeOriginal', xmpDate(wall, offset));
      setIfPresent('XMP-photoshop:DateCreated', xmpDate(wall, offset));
      if (!png && has(tags, 'IPTC:DateCreated')) {
        set('IPTC:DateCreated', exifDate(wall).slice(0, 10));
        set('IPTC:TimeCreated', `${wall.slice(11, 19)}${offset ?? ''}`);
      }
    }

    if (plan.offset) {
      const off = plan.offset.value;
      if (png) {
        // A PNG keeps the offset in its XMP date, so it needs one.
        const pngWall = dateChanges ? wall : parseDate(tags['XMP-exif:DateTimeOriginal'])?.wall ?? current.date.value;
        if (pngWall === null || (dateChanges && wall === null)) {
          if (off !== null) throw new PlanError('A PNG keeps its UTC offset in the XMP capture date, so it needs a capture date as well.');
        } else if (!dateChanges) {
          set('XMP-exif:DateTimeOriginal', xmpDate(pngWall, off));
        }
        setIfPresent('ExifIFD:OffsetTimeOriginal', off);
      } else if (off === null) {
        deleteIfPresent('ExifIFD:OffsetTimeOriginal');
      } else {
        set('ExifIFD:OffsetTimeOriginal', off);
      }
      if (!dateChanges) {
        // Copies that carry an offset take the new one and keep their own time.
        for (const name of ['XMP-exif:DateTimeOriginal', 'XMP-photoshop:DateCreated']) {
          if (png && name === 'XMP-exif:DateTimeOriginal') continue;
          const own = has(tags, name) ? parseDate(tags[name]) : null;
          if (own) set(name, xmpDate(own.wall, off));
        }
        if (!png && has(tags, 'IPTC:TimeCreated')) {
          set('IPTC:TimeCreated', `${String(tags['IPTC:TimeCreated']).slice(0, 8)}${off ?? ''}`);
        }
      }
    }
  }

  if (plan.gps) {
    const p = plan.gps.value;
    if (p === null) {
      // Removing a position removes its altitude too.
      deleteIfPresent('GPS:GPSLatitude', 'GPS:GPSLatitudeRef', 'GPS:GPSLongitude', 'GPS:GPSLongitudeRef', 'GPS:GPSAltitude', 'GPS:GPSAltitudeRef', 'XMP-exif:GPSLatitude', 'XMP-exif:GPSLongitude');
    } else {
      const [lat, lon] = p;
      const exif = () => {
        set('GPS:GPSLatitude', Math.abs(lat));
        set('GPS:GPSLatitudeRef', lat < 0 ? 'S' : 'N');
        set('GPS:GPSLongitude', Math.abs(lon));
        set('GPS:GPSLongitudeRef', lon < 0 ? 'W' : 'E');
      };
      const xmp = () => {
        set('XMP-exif:GPSLatitude', lat);
        set('XMP-exif:GPSLongitude', lon);
      };
      if (png) {
        xmp();
        if (has(tags, 'GPS:GPSLatitude') || has(tags, 'GPS:GPSLongitude')) exif();
      } else {
        exif();
        if (has(tags, 'XMP-exif:GPSLatitude') || has(tags, 'XMP-exif:GPSLongitude')) xmp();
      }
    }
  }

  if (plan.description) {
    const v = plan.description.value;
    if (v === null) {
      deleteIfPresent('IFD0:ImageDescription', 'XMP-dc:Description', 'IPTC:Caption-Abstract');
    } else {
      // Immich reads the EXIF description first, then XMP.
      const main = png ? 'XMP-dc:Description' : 'IFD0:ImageDescription';
      set(main, v);
      for (const n of ['IFD0:ImageDescription', 'XMP-dc:Description']) if (n !== main) setIfPresent(n, v);
      if (!png && has(tags, 'IPTC:Caption-Abstract')) {
        // IPTC text without a UTF-8 marker is read as Latin-1. Plain ASCII
        // is the same either way. Other text needs the marker, which may be
        // added only when the file's other IPTC text is ASCII, so it reads
        // the same afterwards.
        const utf8 = /%G/.test(String(tags['IPTC:CodedCharacterSet'] ?? ''));
        if (!utf8 && /[^\x00-\x7f]/.test(v)) {
          const otherText = Object.entries(tags).filter(([k, x]) => k.startsWith('IPTC:') && k !== 'IPTC:Caption-Abstract' && /[^\x00-\x7f]/.test(Array.isArray(x) ? x.join('') : String(x)));
          if (otherText.length) throw new PlanError('The file keeps other IPTC text in an older character set, so its IPTC caption cannot take these characters. Use plain ASCII, or remove the description and enter it again.');
          set('IPTC:CodedCharacterSet', 'UTF8');
        }
        if (new TextEncoder().encode(v).length > 2000) throw new PlanError('The file also keeps an IPTC caption, which can be at most 2,000 bytes.');
        set('IPTC:Caption-Abstract', v);
      }
    }
  }

  // Removing a value the file does not hold leaves this empty: nothing to write.
  return out;
}

// --- Read-back check --------------------------------------------------------------

const sameValue = (id, a, b) => {
  if (a === null || b === null) return a === b;
  if (id === 'date') return sameWall(a, b) && a.length === b.length;
  if (id === 'gps') return Math.abs(a[0] - b[0]) <= GPS_TOLERANCE && Math.abs(a[1] - b[1]) <= GPS_TOLERANCE;
  return a === b;
};

// before and after: /api/metadata/read answers for the photo before and
// after the write. tags: what buildTags asked for. Returns { ok, problems,
// fields, changed }: every planned field reads back with its value and no
// disagreeing copy, the image data is identical, and no tag changed that
// was not written.
export function checkWrite(plan, tags, before, after) {
  const problems = [];
  if (!before.imageDataSha256 || before.imageDataSha256 !== after.imageDataSha256) {
    problems.push('The image data changed, or ExifTool could not hash it.');
  }
  const read = normalizeEmbedded(after.tags);
  const fields = [];
  for (const { id, label } of EDITABLE) {
    if (!plan[id]) continue;
    const got = read[id];
    const want = plan[id].value;
    const ok = sameValue(id, want, got.value) && !got.conflict;
    fields.push({ id, label, ok, display: got.display });
    if (!ok) problems.push(got.conflict ? `${label}: the file still holds different values in ${got.sources.map(s => s.tag).join(' and ')}.` : `${label} did not read back as written.`);
  }
  const written = new Set(Object.keys(tags).map(w => READ_NAME[w] ?? w));
  const keys = new Set([...Object.keys(before.tags), ...Object.keys(after.tags)]);
  const changed = [];
  for (const key of keys) {
    const a = JSON.stringify(before.tags[key]);
    const b = JSON.stringify(after.tags[key]);
    if (a === b) continue;
    changed.push(key);
    if (!written.has(key) && !isDerived(key) && !becameExtended(key, before.tags[key], after.tags[key])) problems.push(`${key} changed, but it was not meant to.`);
  }
  // Only new warnings count: a compressed photo may already carry one, such
  // as an index pointing to an HDR gain map that compression dropped.
  const known = new Set(before.warnings || []);
  problems.push(...(after.warnings || []).filter(w => !known.has(w)).map(w => `ExifTool: ${w}`));
  return { ok: problems.length === 0, problems, fields, changed: changed.sort() };
}

// Same plan, same bytes: used to tell whether an approval still applies.
export function planKey(plan) {
  return JSON.stringify(EDITABLE.filter(f => plan?.[f.id]).map(f => [f.id, plan[f.id].value]));
}

export const isEmptyPlan = plan => !plan || !EDITABLE.some(f => plan[f.id]);
