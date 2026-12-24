/**
 * EXIF-preserving Compressor Web Worker
 * Runs CPU-heavy tasks: Metadata parsing, image recompression, and ZIP compilation.
 */

const cancelledTaskIds = new Set();

// Only these formats are processed. Output keeps the input format, except a
// PNG the user chose to convert to JPEG or WebP (PL02).
const SUPPORTED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const CONVERT_TARGETS = ['image/jpeg', 'image/webp'];

// Identify the real format from the file signature, not the name or MIME type.
function sniffImageType(arrayBuffer) {
  const b = new Uint8Array(arrayBuffer, 0, Math.min(12, arrayBuffer.byteLength));
  if (b.length >= 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) {
    return 'image/jpeg';
  }
  const pngSig = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
  if (b.length >= 8 && pngSig.every((v, i) => b[i] === v)) {
    return 'image/png';
  }
  const text = String.fromCharCode(...b);
  if (text.startsWith('RIFF') && text.slice(8) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

// Decode without colour management. The output keeps the source's raw pixel
// values and the source's own colour profile, so any profile (sRGB, Display P3,
// Adobe RGB and others) is labelled correctly. EXIF orientation is still applied.
function decodeRaw(file) {
  return createImageBitmap(file, { colorSpaceConversion: 'none', imageOrientation: 'from-image' });
}

// Worker Request Dispatcher
self.onmessage = async function (e) {
  const { id, action, payload } = e.data;
  if (action === 'cancel') {
    cancelledTaskIds.add(payload.id);
    return;
  }
  try {
    let result;
    if (action === 'extract_metadata') {
      result = await extractMetadata(payload, id);
    } else if (action === 'compress') {
      result = await compressImage(payload, id);
    } else if (action === 'conversion_plan') {
      result = await conversionPlan(payload);
    } else if (action === 'generate_zip') {
      result = await generateZip(payload, id);
    } else {
      throw new Error(`Unknown action: ${action}`);
    }
    cancelledTaskIds.delete(id);
    self.postMessage({ id, success: true, result });
  } catch (err) {
    cancelledTaskIds.delete(id);
    self.postMessage({ id, success: false, error: err.message });
  }
};

// Width and height from the file header, before any decode, so an image above
// the browser's canvas limit can be refused up front. Stored dimensions:
// EXIF orientation 5 to 8 swaps them on display, which keeps the same area.
function readImageDimensions(arrayBuffer, type) {
  const view = new DataView(arrayBuffer);
  if (type === 'image/png') {
    if (arrayBuffer.byteLength < 24) return null;
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  let pos = 2;
  while (pos + 9 < arrayBuffer.byteLength) {
    if (view.getUint8(pos) !== 0xFF) { pos++; continue; }
    const marker = view.getUint8(pos + 1);
    if (marker === 0xFF) { pos++; continue; }
    if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { pos += 2; continue; }
    const len = view.getUint16(pos + 2);
    // SOF0 to SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      return { height: view.getUint16(pos + 5), width: view.getUint16(pos + 7) };
    }
    if (marker === 0xDA || marker === 0xD9) return null;
    pos += 2 + len;
  }
  return null;
}

// -----------------------------------------------------------------------------
// TASK HANDLERS
// -----------------------------------------------------------------------------

async function extractMetadata({ file, name, type }, id) {
  const originalBuffer = await file.arrayBuffer();
  let originalSegments = [];
  let pngInfo = null;
  let webpInfo = null;

  const detectedType = sniffImageType(originalBuffer);
  if (!detectedType) {
    throw new Error(`Unsupported format for "${name}": only JPEG, PNG and WebP files are processed`);
  }

  if (detectedType === 'image/jpeg') {
    originalSegments = extractJpegMetadata(originalBuffer);
    // The browser applies EXIF orientation when decoding, so the output pixels
    // are already upright. Reset every orientation tag to 1 to avoid a second
    // rotation. XMP is only reset when an EXIF tag existed, because the browser
    // ignores XMP orientation and did not rotate for it.
    let exifOrientationFound = false;
    for (const seg of originalSegments) {
      if (seg.marker === 0xE1 && resetOrientationInSegment(seg.data)) {
        exifOrientationFound = true;
      }
    }
    if (exifOrientationFound) {
      for (const seg of originalSegments) {
        if (seg.marker === 0xE1) {
          resetXmpOrientationInSegment(seg.data);
        }
      }
      await turnTagsUpright(originalBuffer, originalSegments);
    }
  } else if (detectedType === 'image/webp') {
    webpInfo = (await loadWebpTools()).readInfo(new Uint8Array(originalBuffer));
  } else {
    originalSegments = extractPngMetadataChunks(originalBuffer);
    pngInfo = extractPngInfo(originalBuffer);
  }

  const dimensions = webpInfo ? { width: webpInfo.width, height: webpInfo.height } : readImageDimensions(originalBuffer, detectedType);

  // Generate a small thumbnail data URL
  let thumbnail = null;
  try {
    const imgBitmap = await createImageBitmap(file);
    const maxThumbSize = 150;
    let thumbW = imgBitmap.width;
    let thumbH = imgBitmap.height;
    if (thumbW > maxThumbSize || thumbH > maxThumbSize) {
      if (thumbW > thumbH) {
        thumbH = Math.round((thumbH / thumbW) * maxThumbSize);
        thumbW = maxThumbSize;
      } else {
        thumbW = Math.round((thumbW / thumbH) * maxThumbSize);
        thumbH = maxThumbSize;
      }
    }
    const canvas = new OffscreenCanvas(thumbW, thumbH);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(imgBitmap, 0, 0, thumbW, thumbH);
    imgBitmap.close();

    const thumbType = detectedType;
    const blob = await canvas.convertToBlob({
      type: thumbType,
      ...(thumbType !== 'image/png' ? { quality: 0.7 } : {})
    });
    const reader = new FileReaderSync();
    thumbnail = reader.readAsDataURL(blob);
  } catch (err) {
    console.error("Failed to generate thumbnail in worker:", err);
  }

  return { originalSegments, pngInfo, webpInfo, thumbnail, detectedType, dimensions };
}

// oxipng and the PNG checks load on the first PNG, from this folder. Dynamic
// import works in a classic worker.
let pngToolsPromise = null;
function loadPngTools() {
  if (!pngToolsPromise) {
    pngToolsPromise = Promise.all([
      import('./vendor/oxipng/squoosh_oxipng.js').then(async m => { await m.default(); return m; }),
      import('./js/png/lossless.js'),
    ]).then(([oxipng, lossless]) => ({ oxipng, lossless }));
    pngToolsPromise.catch(() => { pngToolsPromise = null; });
  }
  return pngToolsPromise;
}

// PNG: oxipng on the original bytes, then the checks in js/png/lossless.js.
// No canvas, so 16-bit samples, palettes and transparency survive.
async function compressPng(file, pngLevel, id) {
  const throwIfCancelled = () => {
    if (cancelledTaskIds.has(id)) {
      cancelledTaskIds.delete(id);
      throw new Error("Task cancelled");
    }
  };
  const original = new Uint8Array(await file.arrayBuffer());
  throwIfCancelled();
  let tools;
  try {
    tools = await loadPngTools();
  } catch (err) {
    throw new Error(`The PNG optimizer could not load (${err.message})`);
  }
  throwIfCancelled();
  const { oxipng, lossless } = tools;
  const out = await lossless.optimisePngLossless(original, {
    level: pngLevel || lossless.DEFAULT_LEVEL,
    encode: (bytes, level) => oxipng.optimise(bytes, level, false, false),
  });
  throwIfCancelled();
  return new Blob([out], { type: 'image/png' });
}

// MozJPEG loads on the first photo that uses it, from this folder.
let mozjpegPromise = null;
function loadMozjpeg() {
  if (!mozjpegPromise) {
    mozjpegPromise = import('./vendor/mozjpeg/mozjpeg_enc.js').then(m => m.default({ noInitialRun: true }));
    mozjpegPromise.catch(() => { mozjpegPromise = null; });
  }
  return mozjpegPromise;
}

// Mozilla's own defaults, except that colour detail is always halved (4:2:0).
// By default the encoder decides that by quality, which makes the size jump at
// quality 80 and 90.
const MOZJPEG_OPTIONS = {
  baseline: false, arithmetic: false, progressive: true, optimize_coding: true, smoothing: 0,
  color_space: 3, quant_table: 3, trellis_multipass: false, trellis_opt_zero: false,
  trellis_opt_table: false, trellis_loops: 1, auto_subsample: false, chroma_subsample: 2,
  separate_chroma_quality: false, chroma_quality: 75,
};

// The canvas as JPEG bytes (an ArrayBuffer). quality: 1 to 100.
async function encodeJpeg(canvas, ctx, quality, encoder) {
  if (encoder !== 'mozjpeg') {
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality / 100 });
    return blob.arrayBuffer();
  }
  let mozjpeg;
  try {
    mozjpeg = await loadMozjpeg();
  } catch (err) {
    throw new Error(`MozJPEG could not load (${err.message})`);
  }
  try {
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const out = mozjpeg.encode(data, width, height, { ...MOZJPEG_OPTIONS, quality });
    if (!out || !out.byteLength) throw new Error('no output');
    return out.buffer;
  } catch (err) {
    // A failed run, such as one out of memory, leaves the module unusable.
    mozjpegPromise = null;
    throw new Error(`MozJPEG could not encode this photo (${err.message || err}). Switch MozJPEG off for it`);
  }
}

// PL02: the metadata mapping for a PNG converted to JPEG or WebP.
let convertToolsPromise = null;
function loadConvertTools() {
  if (!convertToolsPromise) {
    convertToolsPromise = Promise.all([import('./js/png/convert.js'), import('./js/png/text.js')]).then(([convert, text]) => ({ ...convert, ...text }));
    convertToolsPromise.catch(() => { convertToolsPromise = null; });
  }
  return convertToolsPromise;
}

// What converting this PNG keeps and loses, for both targets.
async function conversionPlan({ file }) {
  const tools = await loadConvertTools();
  const meta = await tools.readPngMetadata(new Uint8Array(await file.arrayBuffer()));
  return {
    texts: tools.readableTexts(meta.texts),
    'image/jpeg': tools.planConversion(meta, 'image/jpeg'),
    'image/webp': tools.planConversion(meta, 'image/webp'),
  };
}

// PL02: a PNG drawn on a canvas, flattened onto the background colour when
// one is given, encoded as JPEG or WebP, then the PNG's metadata mapped in
// and read back.
async function compressConverted(file, quality, type, convert, encoder, id) {
  const throwIfCancelled = () => {
    if (cancelledTaskIds.has(id)) {
      cancelledTaskIds.delete(id);
      throw new Error("Task cancelled");
    }
  };
  const tools = await loadConvertTools();
  const original = new Uint8Array(await file.arrayBuffer());
  const meta = await tools.readPngMetadata(original);
  const plan = tools.planConversion(meta, type);
  if (plan.refused) throw new Error(plan.refused);
  const background = convert && convert.background;
  if (plan.needsBackground && !background) {
    throw new Error('This PNG has transparent pixels. Pick a background colour to convert it to JPEG');
  }
  throwIfCancelled();
  const imgBitmap = await decodeRaw(file);
  let encoded;
  try {
    throwIfCancelled();
    const canvas = new OffscreenCanvas(imgBitmap.width, imgBitmap.height);
    const ctx = canvas.getContext('2d', { colorSpace: 'srgb' });
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(imgBitmap, 0, 0);
    if (type === 'image/jpeg') {
      encoded = new Uint8Array(await encodeJpeg(canvas, ctx, quality, encoder));
    } else {
      encoded = await encodeWebp(canvas, quality);
    }
  } finally {
    imgBitmap.close();
  }
  throwIfCancelled();
  const out = type === 'image/jpeg' ? tools.buildJpeg(encoded, meta) : tools.buildWebp(encoded, meta);
  const fail = tools.convertedFailure(meta, out, type);
  if (fail) throw new Error(fail);
  return new Blob([out], { type });
}

let webpToolsPromise = null;
function loadWebpTools() {
  if (!webpToolsPromise) {
    webpToolsPromise = import('./js/webp/container.js');
    webpToolsPromise.catch(() => { webpToolsPromise = null; });
  }
  return webpToolsPromise;
}

async function encodeWebp(canvas, quality) {
  const type = 'image/webp';
  const blob = await canvas.convertToBlob({ type, quality: quality / 100 });
  if (blob.type !== type) throw new Error('This browser cannot encode WebP');
  return new Uint8Array(await blob.arrayBuffer());
}

// A WebP encoded again, with everything but the picture copied over. See
// js/webp/container.js for the orientation.
async function compressWebp(file, quality, id) {
  const throwIfCancelled = () => {
    if (cancelledTaskIds.has(id)) {
      cancelledTaskIds.delete(id);
      throw new Error("Task cancelled");
    }
  };
  const tools = await loadWebpTools();
  const original = new Uint8Array(await file.arrayBuffer());
  if (tools.readInfo(original).animated) throw new Error(tools.ANIMATED_REASON);
  throwIfCancelled();
  const imgBitmap = await decodeRaw(new Blob([tools.pictureOnly(original)], { type: 'image/webp' }));
  let encoded;
  try {
    throwIfCancelled();
    const canvas = new OffscreenCanvas(imgBitmap.width, imgBitmap.height);
    canvas.getContext('2d', { colorSpace: 'srgb' }).drawImage(imgBitmap, 0, 0);
    encoded = await encodeWebp(canvas, quality);
  } finally {
    imgBitmap.close();
  }
  throwIfCancelled();
  const out = tools.recompressed(encoded, original);
  const fail = tools.webpDifference(original, out);
  if (fail) throw new Error(fail);
  return new Blob([out], { type: 'image/webp' });
}

// Whatever a JPEG holds after its main image: an HDR gain map, previews, a
// motion photo's video, a phone maker's own data.
let extraDataToolsPromise = null;
function loadExtraDataTools() {
  if (!extraDataToolsPromise) {
    extraDataToolsPromise = Promise.all([import('./js/jpeg/extra-data.js'), import('./js/jpeg/upright-tags.js')])
      .then(([extra, tags]) => ({ ...extra, ...tags }));
    extraDataToolsPromise.catch(() => { extraDataToolsPromise = null; });
  }
  return extraDataToolsPromise;
}

// The main image is encoded upright, so the extra images of a rotated photo
// have to be turned the same way. That is the only case where they are encoded
// again. Their own segments, such as a gain map's settings, are kept.
const TURNED_IMAGE_QUALITY = 0.95;
async function drawUpright(tools, bytes, orientation, draw) {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }), { colorSpaceConversion: 'none' });
  try {
    const { matrix, width, height } = tools.uprightTransform(orientation, bitmap.width, bitmap.height);
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { colorSpace: 'srgb' });
    ctx.setTransform(...matrix);
    ctx.drawImage(bitmap, 0, 0);
    return await draw(canvas, bitmap);
  } finally {
    bitmap.close();
  }
}

function turnUpright(tools, bytes, orientation) {
  return drawUpright(tools, bytes, orientation, async canvas => {
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: TURNED_IMAGE_QUALITY });
    // An Adobe APP14 segment describes the old encoding's colour transform.
    const segments = extractJpegMetadata(bytes.buffer).filter(seg => seg.marker !== 0xEE);
    const turned = injectJpegMetadata(await blob.arrayBuffer(), segments);
    return new Uint8Array(await turned.arrayBuffer());
  });
}

// M06: the size tags and the EXIF thumbnail of a rotated photo, which the
// compressed photo stores upright. Edits the segments in place.
async function turnTagsUpright(originalBuffer, segments) {
  const tools = await loadExtraDataTools();
  const orientation = tools.exifOrientation(new Uint8Array(originalBuffer));
  if (orientation === 1) return;
  const stored = readImageDimensions(originalBuffer, 'image/jpeg');
  tools.swapSizeTags(segments, orientation, stored);
  const thumbnail = tools.readThumbnail(segments, orientation);
  if (!thumbnail) return;
  try {
    await drawUpright(tools, thumbnail.bytes, orientation, async (canvas, bitmap) => {
      // A thumbnail with the other shape than the photo is already upright.
      if (orientation >= 5 && stored && (bitmap.width - bitmap.height) * (stored.width - stored.height) < 0) return;
      // It has to fit in the old one's place, so the quality drops until it does.
      for (const quality of [0.92, 0.85, 0.75, 0.6, 0.45, 0.3]) {
        const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
        const bare = injectJpegMetadata(await blob.arrayBuffer(), []);
        if (tools.writeThumbnail(thumbnail, new Uint8Array(await bare.arrayBuffer()), canvas)) return;
      }
    });
  } catch (_) {
    // A thumbnail this browser cannot decode or draw stays as it is.
  }
}

// Adds the original's extra data to the finished JPEG, when it has any.
async function keepExtraData(file, compressed) {
  const tools = await loadExtraDataTools();
  const extra = tools.readExtraData(new Uint8Array(await file.arrayBuffer()));
  if (!extra) return compressed;
  const turned = new Map();
  if (extra.orientation !== 1) {
    for (const image of extra.images) {
      try {
        turned.set(image, await turnUpright(tools, image.bytes, extra.orientation));
      } catch (_) {
        // A damaged extra image cannot be decoded here, so it is copied as it is.
      }
    }
  }
  const main = new Uint8Array(await compressed.arrayBuffer());
  return new Blob([tools.attachExtraData(main, extra, turned)], { type: 'image/jpeg' });
}

async function compressImage({ file, quality, originalSegments, type, sourceType, convert, pngLevel, encoder }, id) {
  if (cancelledTaskIds.has(id)) {
    cancelledTaskIds.delete(id);
    throw new Error("Task cancelled");
  }

  if (sourceType === 'image/png' && CONVERT_TARGETS.includes(type)) {
    return compressConverted(file, quality, type, convert, encoder, id);
  }

  if (!SUPPORTED_TYPES.includes(type)) {
    throw new Error(`Unsupported output format: ${type}`);
  }

  if (type === 'image/png') return compressPng(file, pngLevel, id);
  if (type === 'image/webp') return compressWebp(file, quality, id);

  // Decode file to an ImageBitmap inside worker, keeping raw colour values
  const imgBitmap = await decodeRaw(file);

  if (cancelledTaskIds.has(id)) {
    imgBitmap.close();
    cancelledTaskIds.delete(id);
    throw new Error("Task cancelled");
  }

  let finalBlob;
  try {
    const canvas = new OffscreenCanvas(imgBitmap.width, imgBitmap.height);

    // Use an sRGB canvas so the untagged raw values pass through unchanged.
    // The original colour profile is spliced back in afterwards.
    const ctx = canvas.getContext('2d', { colorSpace: 'srgb' });
    ctx.drawImage(imgBitmap, 0, 0);
    imgBitmap.close();

    const arrBuffer = await encodeJpeg(canvas, ctx, quality, encoder);
    if (cancelledTaskIds.has(id)) {
      cancelledTaskIds.delete(id);
      throw new Error("Task cancelled");
    }
    finalBlob = await keepExtraData(file, injectJpegMetadata(arrBuffer, originalSegments));
    if (cancelledTaskIds.has(id)) {
      cancelledTaskIds.delete(id);
      throw new Error("Task cancelled");
    }
  } finally {
    try {
      imgBitmap.close();
    } catch (_) {}
  }

  return finalBlob;
}

async function generateZip({ files }) {
  // Load JSZip locally inside Web Worker context
  importScripts('jszip.min.js');
  
  const zip = new JSZip();
  const seenNames = new Set();

  for (const f of files) {
    let name = f.name;
    const ext = name.split('.').pop().toLowerCase();
    const baseName = name.substring(0, name.lastIndexOf('.')) || name;

    // Handle deduplication
    let counter = 1;
    while (seenNames.has(name)) {
      name = `${baseName}_${counter}.${ext}`;
      counter++;
    }
    seenNames.add(name);

    zip.file(name, f.blob);
  }

  const zipBlob = await zip.generateAsync({ type: 'blob' });
  return zipBlob;
}

// -----------------------------------------------------------------------------
// METADATA PARSING & SPLICING UTILITIES
// -----------------------------------------------------------------------------

function extractJpegMetadata(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  if (arrayBuffer.byteLength < 4 || view.getUint16(0) !== 0xFFD8) {
    return []; // Not JPEG
  }

  const segments = [];
  let offset = 2;

  while (offset < arrayBuffer.byteLength) {
    if (view.getUint8(offset) !== 0xFF) {
      break; // Invalid structure
    }

    const marker = view.getUint8(offset + 1);
    if (marker === 0xDA || marker === 0xD9) {
      break; // End of metadata headers (SOS or EOI)
    }

    // Markers with no size
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7) || marker === 0xD8) {
      offset += 2;
      continue;
    }

    if (offset + 4 > arrayBuffer.byteLength) break;
    const length = view.getUint16(offset + 2);

    // Save APP0-APP15 (0xE0-0xEF) and COM (0xFE)
    if ((marker >= 0xE0 && marker <= 0xEF) || marker === 0xFE) {
      segments.push({
        marker: marker,
        data: arrayBuffer.slice(offset, offset + 2 + length)
      });
    }
    offset += 2 + length;
  }
  return segments;
}

// Returns true when an EXIF Orientation tag was found (and set to 1).
function resetOrientationInSegment(segmentBuffer) {
  const view = new DataView(segmentBuffer);
  if (segmentBuffer.byteLength < 18) return false;

  // Look for "Exif\0\0" header
  if (view.getUint8(4) !== 0x45 || view.getUint8(5) !== 0x78 ||
    view.getUint8(6) !== 0x69 || view.getUint8(7) !== 0x66 ||
    view.getUint8(8) !== 0x00 || view.getUint8(9) !== 0x00) {
    return false; // Not EXIF APP1
  }

  const tiffOffset = 10;
  let isLittleEndian = true;
  const endianWord = view.getUint16(tiffOffset);

  if (endianWord === 0x4949) {
    isLittleEndian = true;
  } else if (endianWord === 0x4D4D) {
    isLittleEndian = false;
  } else {
    return false; // Invalid TIFF header
  }

  if (view.getUint16(tiffOffset + 2, isLittleEndian) !== 0x002A) {
    return false; // Invalid TIFF magic
  }

  const ifd0Offset = view.getUint32(tiffOffset + 4, isLittleEndian);
  let offset = tiffOffset + ifd0Offset;

  if (offset + 2 > segmentBuffer.byteLength) return false;
  const numEntries = view.getUint16(offset, isLittleEndian);
  offset += 2;

  for (let i = 0; i < numEntries; i++) {
    if (offset + 12 > segmentBuffer.byteLength) break;
    const tag = view.getUint16(offset, isLittleEndian);

    if (tag === 0x0112) { // Orientation tag
      // Overwrite value to 1 (normal orientation)
      // Entry structure: Tag (2B), Type (2B), Count (4B), Value/Offset (4B)
      // Type 3 is SHORT (2 bytes). Its value fits inside the Value Offset field.
      view.setUint16(offset + 8, 1, isLittleEndian);
      view.setUint16(offset + 10, 0, isLittleEndian);
      return true;
    }
    offset += 12;
  }
  return false;
}

// Sets XMP tiff:Orientation to 1 inside a JPEG APP1 XMP segment, in place.
// Covers both the attribute form (tiff:Orientation="6") and the element form
// (<tiff:Orientation>6</tiff:Orientation>). The value is one ASCII digit, so
// the segment length does not change.
function resetXmpOrientationInSegment(segmentBuffer) {
  const header = 'http://ns.adobe.com/xap/1.0/\0';
  const bytes = new Uint8Array(segmentBuffer);
  if (bytes.byteLength < 4 + header.length) return false;
  for (let i = 0; i < header.length; i++) {
    if (bytes[4 + i] !== header.charCodeAt(i)) return false; // Not an XMP APP1
  }

  // Single-byte decoding keeps string indices equal to byte offsets.
  let text = '';
  for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);

  const patterns = [
    /tiff:Orientation\s*=\s*["']\s*([1-8])\s*["']/g,
    /<tiff:Orientation>\s*([1-8])\s*<\/tiff:Orientation>/g
  ];
  let changed = false;
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const digitIndex = m.index + m[0].indexOf(m[1], m[0].search(/[>"']/));
      if (bytes[digitIndex] !== 0x31) {
        bytes[digitIndex] = 0x31; // '1'
        changed = true;
      }
    }
  }
  return changed;
}

function injectJpegMetadata(compressedBuffer, originalSegments) {
  const view = new DataView(compressedBuffer);
  if (compressedBuffer.byteLength < 4 || view.getUint16(0) !== 0xFFD8) {
    throw new Error("Compressed image is not a JPEG");
  }

  // Find where tables/scan data start (skip compressed image's own APP segments)
  let offset = 2;
  while (offset < compressedBuffer.byteLength) {
    if (view.getUint8(offset) !== 0xFF) {
      break;
    }

    const marker = view.getUint8(offset + 1);
    if (marker === 0xDA || marker === 0xD9) {
      break;
    }

    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7) || marker === 0xD8) {
      offset += 2;
      continue;
    }

    const length = view.getUint16(offset + 2);
    if ((marker >= 0xE0 && marker <= 0xEF) || marker === 0xFE) {
      offset += 2 + length;
    } else {
      break; // Found DQT, SOF0, etc.
    }
  }

  // Reconstruct: SOI (0xFFD8) + Original Metadata Segments + Compressed Frame Data
  const parts = [];
  parts.push(new Uint8Array([0xFF, 0xD8]));

  for (const seg of originalSegments) {
    parts.push(new Uint8Array(seg.data));
  }

  parts.push(new Uint8Array(compressedBuffer, offset));
  return new Blob(parts, { type: 'image/jpeg' });
}

function extractPngMetadataChunks(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  if (arrayBuffer.byteLength < 8 || view.getUint32(0) !== 0x89504E47 || view.getUint32(4) !== 0x0D0A1A0A) {
    return []; // Not PNG
  }

  const metadataChunks = [];
  // Colour chunks (iCCP, sRGB, gAMA, cHRM, cICP) must travel with the raw
  // pixel values, because decoding skips colour management.
  const targetChunkTypes = ['iCCP', 'sRGB', 'gAMA', 'cHRM', 'cICP', 'pHYs', 'tEXt', 'zTXt', 'iTXt', 'eXIf'];
  let offset = 8; // skip signature

  while (offset + 8 <= arrayBuffer.byteLength) {
    const length = view.getUint32(offset);
    const typeBytes = new Uint8Array(arrayBuffer, offset + 4, 4);
    const type = String.fromCharCode(...typeBytes);

    if (offset + 12 + length > arrayBuffer.byteLength) {
      break; // Corrupted structure
    }

    if (targetChunkTypes.includes(type)) {
      metadataChunks.push({
        type: type,
        data: arrayBuffer.slice(offset, offset + 12 + length)
      });
    }
    offset += 12 + length;
  }
  return metadataChunks;
}

function extractPngInfo(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  if (arrayBuffer.byteLength < 29 || view.getUint32(0) !== 0x89504E47 || view.getUint32(4) !== 0x0D0A1A0A) {
    return null; // Not PNG
  }

  // The chunk starting at offset 8 is IHDR
  const ihdrLength = view.getUint32(8);
  const ihdrType = view.getUint32(12);

  if (ihdrType !== 0x49484452) { // 'IHDR' in hexadecimal ASCII representation
    return null;
  }

  // PNG IHDR Structure:
  // Offset 16: Width (4 bytes)
  // Offset 20: Height (4 bytes)
  // Offset 24: Bit depth (1 byte)
  // Offset 25: Color type (1 byte)
  const bitDepth = view.getUint8(24);
  const colorType = view.getUint8(25);

  // An acTL chunk before the image data marks an animated PNG (APNG).
  let animated = false;
  let offset = 8;
  while (offset + 8 <= arrayBuffer.byteLength) {
    const type = view.getUint32(offset + 4);
    if (type === 0x6163544C) { animated = true; break; } // 'acTL'
    if (type === 0x49444154) break; // 'IDAT'
    offset += 12 + view.getUint32(offset);
  }

  return {
    bitDepth,
    colorType,
    animated
  };
}
