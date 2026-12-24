// Turns a photo's embedded metadata and Immich's values into the same plain
// fields, and compares them (spec, Phase 4 section 4.4, ticket M02). Pure, so
// Node unit tests import it. Nothing here writes anything.
//
// Embedded tags come from the photo server's /api/metadata/read: ExifTool's
// `-json -a -G1 -s -n` output, so keys carry their group ("ExifIFD:...") and
// numbers are numbers. Immich values come from GET /assets/{id}.
//
// Each field is { value, display, sources, conflict }:
// - value: a comparable form, or null when the field is absent;
// - display: text for the page;
// - sources: [{ tag, display }] for every tag that held the field;
// - conflict: true when two tags in the file disagree, such as an EXIF date
//   and an XMP date.

export const FIELDS = [
  { id: 'date', label: 'Capture date and time' },
  { id: 'offset', label: 'UTC offset' },
  { id: 'gps', label: 'Latitude and longitude' },
  { id: 'altitude', label: 'GPS altitude' },
  { id: 'description', label: 'Description' },
  { id: 'rating', label: 'Rating' },
  { id: 'keywords', label: 'Keywords' },
  { id: 'camera', label: 'Camera' },
  { id: 'lens', label: 'Lens' },
  { id: 'exposure', label: 'Exposure' },
  { id: 'orientation', label: 'Orientation' },
  { id: 'dimensions', label: 'Pixel dimensions' },
  { id: 'colour', label: 'Colour profile' },
];

// Coordinates closer than this, in degrees, count as the same place (about
// 1 m). Zero is a real coordinate, never "missing".
export const GPS_TOLERANCE = 1e-5;

const ORIENTATIONS = {
  1: 'Normal', 2: 'Mirrored horizontally', 3: 'Rotated 180°', 4: 'Mirrored vertically',
  5: 'Mirrored horizontally, rotated 270° clockwise', 6: 'Rotated 90° clockwise',
  7: 'Mirrored horizontally, rotated 90° clockwise', 8: 'Rotated 270° clockwise',
};

const absent = () => ({ value: null, display: null, sources: [], conflict: false });

// --- Values -------------------------------------------------------------------

// EXIF and XMP dates as ExifTool prints them: "2019:06:12 14:30:00", with
// optional seconds, fraction and offset. Also ISO form with dashes and T.
const DATE = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/;

export function parseDate(text) {
  const m = DATE.exec(String(text ?? '').trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s, frac, zone] = m;
  // Cameras with no clock write zeros.
  if (y === '0000' || mo === '00' || d === '00') return null;
  const offset = zone === undefined ? null : zone === 'Z' ? '+00:00' : zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone;
  return { wall: `${y}-${mo}-${d}T${h}:${mi}${s === undefined ? '' : `:${s}`}`, seconds: s !== undefined, fraction: frac ?? null, offset };
}

// The same wall-clock time at the precision both have. A date without
// seconds matches any second of its minute.
export function sameWall(a, b) {
  const n = Math.min(a.length, b.length);
  return a.slice(0, n) === b.slice(0, n);
}

const OFFSET = /^([+-])(\d{2}):(\d{2})$/;
export function parseOffset(text) {
  const m = OFFSET.exec(String(text ?? '').trim());
  return m ? `${m[1]}${m[2]}:${m[3]}` : null;
}

// Immich's time zone is an IANA name such as "Europe/Lisbon", or "UTC+2" when
// the file had only an offset. Returns "+01:00" for the given instant.
export function offsetForZone(zone, instantIso) {
  if (!zone) return null;
  const utc = /^UTC([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(zone);
  if (utc) return `${utc[1]}${utc[2].padStart(2, '0')}:${utc[3] ?? '00'}`;
  if (zone === 'UTC' || zone === 'Etc/UTC') return '+00:00';
  try {
    const when = instantIso ? new Date(instantIso) : new Date();
    const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
      .formatToParts(when).find(p => p.type === 'timeZoneName')?.value;
    if (part === 'GMT') return '+00:00';
    const m = /^GMT([+-])(\d{2}):(\d{2})$/.exec(part || '');
    return m ? `${m[1]}${m[2]}:${m[3]}` : null;
  } catch {
    return null;
  }
}

const cleanText = v => (typeof v === 'string' ? v.normalize('NFC').trim() : typeof v === 'number' ? String(v) : '');
const asList = v => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]).map(cleanText).filter(Boolean);
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

function exposureTimeText(seconds) {
  if (seconds === null) return null;
  if (seconds >= 1) return `${Number(seconds.toFixed(1))} s`;
  return `1/${Math.round(1 / seconds)} s`;
}

// Immich stores exposure time as text such as "1/125".
function exposureSeconds(v) {
  if (typeof v === 'number') return v;
  const m = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(String(v ?? '').trim());
  if (m) return Number(m[1]) / Number(m[2]);
  return num(v);
}

function exposureDisplay({ time, f, iso, focal }) {
  const parts = [exposureTimeText(time), f === null ? null : `f/${Number(f.toFixed(1))}`, iso === null ? null : `ISO ${iso}`, focal === null ? null : `${Number(focal.toFixed(1))} mm`].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

const formatCoord = v => (Object.is(v, -0) ? 0 : v).toFixed(5);

// --- Building a field from several tags -----------------------------------------

// candidates: [{ tag, value, display }] with value already comparable. The
// first present one is the field's value; any other that differs marks a
// conflict.
function fromCandidates(candidates, equal = (a, b) => a === b) {
  const present = candidates.filter(c => c.value !== null && c.value !== undefined);
  if (!present.length) return absent();
  const first = present[0];
  return {
    value: first.value,
    display: first.display,
    sources: present.map(c => ({ tag: c.tag, display: c.display })),
    conflict: present.some(c => !equal(c.value, first.value)),
  };
}

function pick(tags, ...names) {
  for (const n of names) if (tags[n] !== undefined && tags[n] !== null && tags[n] !== '') return { tag: n, raw: tags[n] };
  return null;
}

// --- Embedded --------------------------------------------------------------------

export function normalizeEmbedded(tags = {}) {
  const out = {};

  // Date, and the offset that the dates carry.
  const dateTags = ['ExifIFD:DateTimeOriginal', 'XMP-exif:DateTimeOriginal', 'XMP-photoshop:DateCreated'];
  const dates = dateTags.map(tag => {
    const d = tags[tag] === undefined ? null : parseDate(tags[tag]);
    return { tag, value: d?.wall ?? null, parsed: d, display: d ? d.wall.replace('T', ' ') : null };
  });
  const iptcDate = tags['IPTC:DateCreated'];
  if (iptcDate !== undefined) {
    const d = parseDate(`${iptcDate} ${tags['IPTC:TimeCreated'] ?? '00:00:00'}`.replace(/^(\d{4}):?(\d{2}):?(\d{2})/, '$1:$2:$3'));
    dates.push({ tag: 'IPTC:DateCreated', value: d?.wall ?? null, parsed: d, display: d ? d.wall.replace('T', ' ') : null });
  }
  out.date = fromCandidates(dates, sameWall);
  const sub = tags['ExifIFD:SubSecTimeOriginal'];
  if (out.date.value && dates[0].parsed && sub !== undefined && sub !== '') out.date.display += `.${String(sub).trim()}`;

  const offsets = [{ tag: 'ExifIFD:OffsetTimeOriginal', value: parseOffset(tags['ExifIFD:OffsetTimeOriginal']) }]
    .concat(dates.filter(d => d.parsed?.offset).map(d => ({ tag: d.tag, value: d.parsed.offset })))
    .map(o => ({ ...o, display: o.value }));
  out.offset = fromCandidates(offsets);

  // GPS: EXIF keeps size and hemisphere apart; XMP and Composite are signed.
  const signed = (v, ref, neg) => {
    const n = num(v);
    if (n === null) return null;
    return ref === neg || ref === neg.toLowerCase() ? -Math.abs(n) : Math.abs(n);
  };
  const exifLat = signed(tags['GPS:GPSLatitude'], tags['GPS:GPSLatitudeRef'], 'S');
  const exifLon = signed(tags['GPS:GPSLongitude'], tags['GPS:GPSLongitudeRef'], 'W');
  const xmpLat = num(tags['XMP-exif:GPSLatitude']);
  const xmpLon = num(tags['XMP-exif:GPSLongitude']);
  const pair = (lat, lon) => (lat === null || lon === null ? null : [lat, lon]);
  const gpsDisplay = p => (p ? `${formatCoord(p[0])}, ${formatCoord(p[1])}` : null);
  out.gps = fromCandidates([
    { tag: 'GPS:GPSLatitude', value: pair(exifLat, exifLon) },
    { tag: 'XMP-exif:GPSLatitude', value: pair(xmpLat, xmpLon) },
  ].map(c => ({ ...c, display: gpsDisplay(c.value) })), sameCoords);

  const alt = num(tags['GPS:GPSAltitude']);
  const altValue = alt === null ? null : tags['GPS:GPSAltitudeRef'] === 1 ? -alt : alt;
  out.altitude = fromCandidates([{ tag: 'GPS:GPSAltitude', value: altValue, display: altValue === null ? null : `${Number(altValue.toFixed(1))} m` }],
    (a, b) => Math.abs(a - b) < 0.05);

  out.description = fromCandidates(['XMP-dc:Description', 'IFD0:ImageDescription', 'IPTC:Caption-Abstract'].map(tag => {
    const t = cleanText(tags[tag]);
    return { tag, value: t || null, display: t || null };
  }));

  out.rating = fromCandidates(['XMP-xmp:Rating', 'IFD0:Rating'].map(tag => {
    const r = num(tags[tag]);
    return { tag, value: r, display: ratingText(r) };
  }));

  out.keywords = fromCandidates(['XMP-dc:Subject', 'IPTC:Keywords'].map(tag => {
    const list = asList(tags[tag]);
    return { tag, value: list.length ? [...new Set(list)].sort() : null, display: list.length ? list.join(', ') : null };
  }), sameList);

  const make = cleanText(tags['IFD0:Make']);
  const model = cleanText(tags['IFD0:Model']);
  const camera = cameraText(make, model);
  out.camera = fromCandidates([{ tag: 'IFD0:Model', value: camera ? camera.toLowerCase() : null, display: camera }]);

  const lens = pick(tags, 'ExifIFD:LensModel', 'XMP-aux:Lens', 'ExifIFD:LensMake');
  const lensText = lens ? cleanText(lens.raw) : '';
  out.lens = fromCandidates([{ tag: lens?.tag ?? 'ExifIFD:LensModel', value: lensText ? lensText.toLowerCase() : null, display: lensText || null }]);

  const exposure = { time: num(tags['ExifIFD:ExposureTime']), f: num(tags['ExifIFD:FNumber']), iso: num(tags['ExifIFD:ISO']), focal: num(tags['ExifIFD:FocalLength']) };
  const expText = exposureDisplay(exposure);
  out.exposure = fromCandidates([{ tag: 'ExifIFD:ExposureTime', value: expText ? exposure : null, display: expText }], sameExposure);

  out.orientation = fromCandidates(['IFD0:Orientation', 'XMP-tiff:Orientation'].map(tag => {
    const o = num(tags[tag]);
    return { tag, value: o, display: o === null ? null : ORIENTATIONS[o] ? `${o}, ${ORIENTATIONS[o]}` : String(o) };
  }));

  // The real size, and what the EXIF block claims. They differ after a crop
  // or rotation that left the EXIF block alone.
  const group = ['File', 'PNG', 'RIFF'].find(g => tags[`${g}:ImageWidth`] !== undefined) ?? 'File';
  const w = num(tags[`${group}:ImageWidth`]);
  const h = num(tags[`${group}:ImageHeight`]);
  const ew = num(tags['ExifIFD:ExifImageWidth']);
  const eh = num(tags['ExifIFD:ExifImageHeight']);
  out.dimensions = fromCandidates([
    { tag: `${group}:ImageWidth`, value: w && h ? [w, h] : null, display: w && h ? `${w} × ${h}` : null },
    { tag: 'ExifIFD:ExifImageWidth', value: ew && eh ? [ew, eh] : null, display: ew && eh ? `${ew} × ${eh}` : null },
  ], sameList);

  const icc = Object.keys(tags).find(k => k.endsWith(':ProfileDescription'));
  const gamma = num(tags['PNG:Gamma']);
  const colour = icc ? cleanText(tags[icc])
    : tags['PNG:SRGBRendering'] !== undefined ? 'sRGB chunk'
      : gamma !== null ? `Gamma ${gamma}`
        : null;
  out.colour = fromCandidates([{ tag: icc ?? (tags['PNG:SRGBRendering'] !== undefined ? 'PNG:SRGBRendering' : 'PNG:Gamma'), value: colour, display: colour }]);
  if (!out.colour.value) out.colour.display = 'None, shown as sRGB';

  return out;
}

function ratingText(r) {
  if (r === null) return null;
  if (r < 0) return 'Rejected';
  if (r === 0) return 'Unrated';
  return `${r} of 5`;
}

function cameraText(make, model) {
  if (!make && !model) return null;
  // Many models already start with the make: "Canon EOS R5".
  if (make && model && model.toLowerCase().startsWith(make.toLowerCase().split(' ')[0])) return model;
  return [make, model].filter(Boolean).join(' ');
}

export function sameCoords(a, b) {
  return Math.abs(a[0] - b[0]) <= GPS_TOLERANCE && Math.abs(a[1] - b[1]) <= GPS_TOLERANCE;
}

function sameList(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function sameExposure(a, b) {
  const close = (x, y, rel) => (x === null || y === null ? x === y : Math.abs(x - y) <= Math.abs(x) * rel);
  return close(a.time, b.time, 0.02) && close(a.f, b.f, 0.02) && close(a.iso, b.iso, 0) && close(a.focal, b.focal, 0.02);
}

// --- Immich -------------------------------------------------------------------------

// asset: the GET /assets/{id} answer. Values Immich does not report are
// { unknown: true }, so they are never shown as "missing".
export function normalizeImmich(asset = {}) {
  const exif = asset.exifInfo || {};
  const out = {};
  const unknown = why => ({ ...absent(), unknown: true, display: why });
  const one = (value, display, tag) => (value === null || value === undefined || value === ''
    ? absent() : { value, display, sources: [{ tag, display }], conflict: false });

  // localDateTime is the wall-clock time written as if it were UTC.
  const local = typeof asset.localDateTime === 'string' ? asset.localDateTime.replace(/(\.\d+)?Z$/, '') : null;
  const wall = local ? local.slice(0, 19) : null;
  out.date = one(wall, wall ? wall.replace('T', ' ') : null, 'localDateTime');
  const offset = offsetForZone(exif.timeZone, exif.dateTimeOriginal);
  out.offset = one(offset, offset ? `${offset}${exif.timeZone && !exif.timeZone.startsWith('UTC') ? ` (${exif.timeZone})` : ''}` : null, 'exifInfo.timeZone');

  const lat = num(exif.latitude);
  const lon = num(exif.longitude);
  out.gps = one(lat === null || lon === null ? null : [lat, lon], lat === null || lon === null ? null : `${formatCoord(lat)}, ${formatCoord(lon)}`, 'exifInfo.latitude');
  out.altitude = unknown('Not reported by Immich');

  const desc = cleanText(exif.description);
  out.description = one(desc || null, desc || null, 'exifInfo.description');
  const rating = num(exif.rating);
  out.rating = one(rating, ratingText(rating), 'exifInfo.rating');

  if (Array.isArray(asset.tags)) {
    // Immich tags can be nested ("Places/Lisbon"); files usually hold the
    // last part, so that is compared.
    const names = [...new Set(asset.tags.map(t => cleanText(String(t.value ?? t.name ?? '').split('/').pop())).filter(Boolean))].sort();
    out.keywords = one(names.length ? names : null, names.length ? asset.tags.map(t => t.value ?? t.name).join(', ') : null, 'tags');
  } else {
    out.keywords = unknown('Not included; the key may lack tag.read');
  }

  const camera = cameraText(cleanText(exif.make), cleanText(exif.model));
  out.camera = one(camera ? camera.toLowerCase() : null, camera, 'exifInfo.model');
  const lens = cleanText(exif.lensModel);
  out.lens = one(lens ? lens.toLowerCase() : null, lens || null, 'exifInfo.lensModel');
  const exposure = { time: exposureSeconds(exif.exposureTime), f: num(exif.fNumber), iso: num(exif.iso), focal: num(exif.focalLength) };
  const expText = exposureDisplay(exposure);
  out.exposure = one(expText ? exposure : null, expText, 'exifInfo.exposureTime');

  const o = num(exif.orientation);
  out.orientation = one(o, o === null ? null : ORIENTATIONS[o] ? `${o}, ${ORIENTATIONS[o]}` : String(o), 'exifInfo.orientation');
  const w = num(asset.width ?? exif.exifImageWidth);
  const h = num(asset.height ?? exif.exifImageHeight);
  out.dimensions = one(w && h ? [w, h] : null, w && h ? `${w} × ${h}` : null, 'width');
  out.colour = unknown('Not reported by Immich');
  return out;
}

// --- Comparison --------------------------------------------------------------------

const EQUAL = {
  date: sameWall,
  gps: sameCoords,
  keywords: sameList,
  exposure: sameExposure,
  dimensions: sameList,
  altitude: (a, b) => Math.abs(a - b) < 0.05,
};

// Returns one row per field: { id, label, file, immich, status, notes }.
// status is 'match', 'missing-file', 'missing-immich', 'conflict',
// 'unknown', 'not-set' (in neither) or null without Immich.
export function compareMetadata(embedded, immich = null) {
  return FIELDS.map(({ id, label }) => {
    const file = embedded[id] ?? absent();
    const notes = [];
    if (file.conflict) notes.push(`The file holds different values in ${file.sources.map(s => s.tag).join(' and ')}.`);
    if (!immich) return { id, label, file, immich: null, status: null, notes };
    const im = immich[id] ?? absent();
    let status;
    if (im.unknown) status = 'unknown';
    else if (file.value === null && im.value === null) status = 'not-set';
    else if (file.value === null) status = 'missing-file';
    else if (im.value === null) status = 'missing-immich';
    else status = (EQUAL[id] || ((a, b) => a === b))(file.value, im.value) ? 'match' : 'conflict';
    if (id === 'date' && file.value === null && im.value !== null) {
      notes.push('The file has no capture date, so Immich may have taken this one from the file\'s timestamps.');
    }
    if (id === 'offset' && file.value === null && im.value !== null) {
      notes.push('The file gives no offset; Immich\'s comes from its own time zone setting or a guess.');
    }
    return { id, label, file, immich: im, status, notes };
  });
}

export const STATUS_TEXT = {
  match: 'Match',
  'missing-file': 'Missing in file',
  'missing-immich': 'Missing in Immich',
  conflict: 'Conflict',
  unknown: 'Unknown',
  'not-set': 'Not set',
};
