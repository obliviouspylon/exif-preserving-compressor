// ---------------------------------
// TEXT STORED IN A PNG
// ---------------------------------
// JPEG and WebP have no place for PNG text chunks. A PNG converted to one of
// them keeps its text like this:
// - "Raw profile type ..." holds EXIF, XMP or IPTC as hex digits. ImageMagick
//   writes it. It is decoded back into the block it was.
// - Any other text goes into the XMP, whole, as a list of keywords and texts.
// - WebP has no place for IPTC, so its caption and keywords go into the XMP.
// The user may also add the readable text to the description (convert-ui.js).
//
// Pure functions on Uint8Arrays and strings, so Node tests run the same code.

export const TEXT_NAMESPACE = 'urn:exif-preserving-compressor:png-text:1';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
const IPTC_RESOURCE = 0x0404;

const latin1 = bytes => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
};

// tEXt is Latin-1 by the PNG specification, but many programs write UTF-8.
export function decodeText(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return latin1(bytes);
  }
}

// ---- raw profiles ----

export const isRawProfile = keyword => /^raw profile type /i.test(keyword);

// The block in a "Raw profile type" text: { kind: 'exif' | 'xmp' | 'iptc',
// bytes }, or null when it is damaged or another kind, such as a colour
// profile. Browsers ignore a colour profile stored this way.
export function decodeRawProfile(keyword, text) {
  const name = /^raw profile type (\S+)$/i.exec(keyword)?.[1].toLowerCase();
  const m = /^\s*\S+\s+(\d+)\s+([0-9a-f\s]*)$/i.exec(text ?? '');
  if (!name || !m) return null;
  const hex = m[2].replace(/\s+/g, '');
  const length = Number(m[1]);
  if (!length || hex.length !== length * 2) return null;
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);

  const head = latin1(bytes.subarray(0, XMP_HEADER.length));
  if (name === 'exif' || name === 'app1') {
    if (head === XMP_HEADER) return { kind: 'xmp', bytes: bytes.slice(XMP_HEADER.length) };
    const tiff = head.startsWith('Exif\0\0') ? bytes.slice(6) : bytes;
    return /^(II\*\0|MM\0\*)/.test(latin1(tiff.subarray(0, 4))) ? { kind: 'exif', bytes: tiff } : null;
  }
  if (name === 'xmp') return { kind: 'xmp', bytes: head === XMP_HEADER ? bytes.slice(XMP_HEADER.length) : bytes };
  if (name === 'iptc' || name === '8bim') {
    const block = bytes[0] === 0x1c ? wrapIptc(bytes) : bytes;
    return readResources(block) ? { kind: 'iptc', bytes: block } : null;
  }
  return null;
}

// ---- IPTC ----

// Bare IPTC records as the Photoshop resource a JPEG keeps them in.
function wrapIptc(records) {
  const out = new Uint8Array(12 + records.length + (records.length & 1));
  out.set([0x38, 0x42, 0x49, 0x4d, IPTC_RESOURCE >> 8, IPTC_RESOURCE & 0xff, 0, 0]);
  new DataView(out.buffer).setUint32(8, records.length);
  out.set(records, 12);
  return out;
}

// Photoshop resources as [{ id, data }], or null when they are damaged.
function readResources(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  let i = 0;
  while (i + 12 <= bytes.length) {
    if (latin1(bytes.subarray(i, i + 4)) !== '8BIM') return null;
    const id = view.getUint16(i + 4);
    const name = 1 + bytes[i + 6];
    const at = i + 6 + name + (name & 1);
    if (at + 4 > bytes.length) return null;
    const size = view.getUint32(at);
    if (at + 4 + size > bytes.length) return null;
    out.push({ id, data: bytes.subarray(at + 4, at + 4 + size) });
    i = at + 4 + size + (size & 1);
  }
  return out.length ? out : null;
}

// { caption, keywords, others }. others: whether there is anything else.
export function readIptc(block) {
  const found = { caption: null, keywords: [], others: false };
  for (const { id, data } of readResources(block) ?? []) {
    if (id !== IPTC_RESOURCE) { found.others = true; continue; }
    let i = 0;
    while (i + 5 <= data.length && data[i] === 0x1c) {
      const [record, set, size] = [data[i + 1], data[i + 2], (data[i + 3] << 8) | data[i + 4]];
      if (size > 0x7fff || i + 5 + size > data.length) { found.others = true; break; }
      const value = data.subarray(i + 5, i + 5 + size);
      if (record === 2 && set === 120 && found.caption === null) found.caption = decodeText(value);
      else if (record === 2 && set === 25) found.keywords.push(decodeText(value));
      // The character set and the version numbers say nothing about the photo.
      else if (!(record === 1 && (set === 90 || set === 0)) && !(record === 2 && set === 0)) found.others = true;
      i += 5 + size;
    }
  }
  return found;
}

// ---- XMP ----

const REFERENCES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#13;' };
// XML cannot hold the other control characters at all.
export const escapeXml = text => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '\ufffd').replace(/[&<>"\r]/g, c => REFERENCES[c]);

// The XMP packet with another description block, or a new packet. Null when
// the packet cannot be read.
function addBlock(xmp, block) {
  if (!xmp) {
    return new TextEncoder().encode(`<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}">${block}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(xmp);
  } catch {
    return null;
  }
  const end = text.lastIndexOf('</rdf:RDF>');
  if (end !== -1) return new TextEncoder().encode(text.slice(0, end) + block + text.slice(end));
  const empty = /<rdf:RDF\b([^>]*?)\s*\/>/.exec(text);
  if (!empty) return null;
  return new TextEncoder().encode(`${text.slice(0, empty.index)}<rdf:RDF${empty[1]}>${block}</rdf:RDF>${text.slice(empty.index + empty[0].length)}`);
}

const description = (namespaces, body) => `<rdf:Description xmlns:rdf="${RDF}" rdf:about="" ${namespaces}>${body}</rdf:Description>`;

// texts: [{ keyword, text }].
export function addTexts(xmp, texts) {
  const items = texts.map(t => `<rdf:li rdf:parseType="Resource"><pngtext:Keyword>${escapeXml(t.keyword)}</pngtext:Keyword><pngtext:Text>${escapeXml(t.text)}</pngtext:Text></rdf:li>`);
  return addBlock(xmp, description(`xmlns:pngtext="${TEXT_NAMESPACE}"`, `<pngtext:Entries><rdf:Seq>${items.join('')}</rdf:Seq></pngtext:Entries>`));
}

// The IPTC caption and keywords, where the XMP does not have such a field.
// Returns { xmp, lost }: lost names what the XMP does not hold afterwards.
export function addIptc(xmp, block) {
  const { caption, keywords, others } = readIptc(block);
  const present = xmp ? decodeText(xmp) : '';
  const lost = others ? ['IPTC fields other than the caption and keywords'] : [];
  const body = [];
  if (caption) {
    if (!/\bdc:description\b/.test(present)) body.push(`<dc:description><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(caption)}</rdf:li></rdf:Alt></dc:description>`);
    else if (!present.includes(escapeXml(caption))) lost.push('IPTC caption');
  }
  if (keywords.length) {
    if (!/\bdc:subject\b/.test(present)) body.push(`<dc:subject><rdf:Bag>${keywords.map(k => `<rdf:li>${escapeXml(k)}</rdf:li>`).join('')}</rdf:Bag></dc:subject>`);
    else if (keywords.some(k => !present.includes(`>${escapeXml(k)}<`))) lost.push('IPTC keywords');
  }
  if (!body.length) return { xmp, lost };
  const out = addBlock(xmp, description('xmlns:dc="http://purl.org/dc/elements/1.1/"', body.join('')));
  return out ? { xmp: out, lost } : { xmp, lost: [...lost, 'IPTC caption and keywords'] };
}

// ---- description ----

export const DESCRIPTION_LIMIT = 2000;

// The texts a person would read. Names such as "date:create" and "exif:Make"
// are notes of ImageMagick about the file.
export const readableTexts = texts => texts
  .filter(t => t.text && !isRawProfile(t.keyword) && !/^[a-z0-9]+:/.test(t.keyword))
  .map(({ keyword, text }) => ({ keyword, text: text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim() }))
  .filter(t => t.text);

// current: the descriptions the photo has now, from Immich and from the file.
// Returns the new description, or null when the text adds nothing to it.
export function describe(current, texts) {
  const parts = [];
  const add = (text, line = text) => {
    if (text && !parts.some(p => p.includes(text))) parts.push(line);
  };
  for (const d of current) add((d ?? '').normalize('NFC').trim());
  const before = parts.length;
  for (const t of texts) {
    const text = t.text.normalize('NFC');
    add(text, t.keyword === 'Description' ? text : `${t.keyword}: ${text}`);
  }
  if (parts.length === before) return null;
  // What was there stays whole, so only the added lines are cut.
  const start = parts.slice(0, before).join('\n');
  const room = DESCRIPTION_LIMIT - start.length;
  if (room < 20) return null;
  const whole = parts.join('\n');
  return whole.length <= DESCRIPTION_LIMIT ? whole : `${whole.slice(0, DESCRIPTION_LIMIT - 1).replace(/[\ud800-\udbff]$/, '')}…`;
}
