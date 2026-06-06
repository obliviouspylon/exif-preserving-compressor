/**
 * EXIF-preserving Compressor Web Worker
 * Runs CPU-heavy tasks: Metadata parsing, image recompression, and ZIP compilation.
 */

let isDisplayP3Supported = false;
try {
  const testCanvas = new OffscreenCanvas(1, 1);
  const testCtx = testCanvas.getContext('2d', { colorSpace: 'display-p3' });
  if (testCtx && testCtx.getContextAttributes().colorSpace === 'display-p3') {
    isDisplayP3Supported = true;
  }
} catch (_) {}

const cancelledTaskIds = new Set();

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

// -----------------------------------------------------------------------------
// TASK HANDLERS
// -----------------------------------------------------------------------------

async function extractMetadata({ file, name, type }, id) {
  const originalBuffer = await file.arrayBuffer();
  let originalSegments = [];
  let pngInfo = null;
  const ext = name.split('.').pop().toLowerCase();

  if (type === 'image/jpeg' || type === 'image/jpg' || ext === 'jpg' || ext === 'jpeg') {
    originalSegments = extractJpegMetadata(originalBuffer);
    for (const seg of originalSegments) {
      if (seg.marker === 0xE1) {
        resetOrientationInSegment(seg.data);
      }
    }
  } else if (type === 'image/png' || ext === 'png') {
    originalSegments = extractPngMetadataChunks(originalBuffer);
    pngInfo = extractPngInfo(originalBuffer);
  }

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

    const thumbType = (type === 'image/png' || ext === 'png') ? 'image/png' : 'image/jpeg';
    const blob = await canvas.convertToBlob({
      type: thumbType,
      ...(thumbType === 'image/jpeg' ? { quality: 0.7 } : {})
    });
    const reader = new FileReaderSync();
    thumbnail = reader.readAsDataURL(blob);
  } catch (err) {
    console.error("Failed to generate thumbnail in worker:", err);
  }

  return { originalSegments, pngInfo, thumbnail };
}

async function compressImage({ file, quality, originalSegments, type }, id) {
  if (cancelledTaskIds.has(id)) {
    cancelledTaskIds.delete(id);
    throw new Error("Task cancelled");
  }

  // Decode file to an ImageBitmap inside worker
  const imgBitmap = await createImageBitmap(file);

  if (cancelledTaskIds.has(id)) {
    imgBitmap.close();
    cancelledTaskIds.delete(id);
    throw new Error("Task cancelled");
  }

  let finalBlob;
  try {
    const canvas = new OffscreenCanvas(imgBitmap.width, imgBitmap.height);

    // Detect Display P3 wide-gamut compatibility
    const options = {};
    const hasIccProfile = originalSegments.some(seg => seg.marker === 0xE2 || seg.type === 'iCCP');
    if (hasIccProfile && isDisplayP3Supported) {
      options.colorSpace = 'display-p3';
    }

    const ctx = canvas.getContext('2d', options);
    ctx.drawImage(imgBitmap, 0, 0);
    imgBitmap.close();

    const isPng = type === 'image/png';
    let blob;

    if (isPng) {
      blob = await canvas.convertToBlob({ type: 'image/png' });
      if (cancelledTaskIds.has(id)) {
        cancelledTaskIds.delete(id);
        throw new Error("Task cancelled");
      }
      const arrBuffer = await blob.arrayBuffer();
      if (cancelledTaskIds.has(id)) {
        cancelledTaskIds.delete(id);
        throw new Error("Task cancelled");
      }
      finalBlob = injectPngMetadataChunks(arrBuffer, originalSegments);
    } else {
      blob = await canvas.convertToBlob({
        type: 'image/jpeg',
        quality: quality / 100
      });
      if (cancelledTaskIds.has(id)) {
        cancelledTaskIds.delete(id);
        throw new Error("Task cancelled");
      }
      const arrBuffer = await blob.arrayBuffer();
      if (cancelledTaskIds.has(id)) {
        cancelledTaskIds.delete(id);
        throw new Error("Task cancelled");
      }
      finalBlob = injectJpegMetadata(arrBuffer, originalSegments);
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

function resetOrientationInSegment(segmentBuffer) {
  const view = new DataView(segmentBuffer);
  if (segmentBuffer.byteLength < 14) return;

  // Look for "Exif\0\0" header
  if (view.getUint8(4) !== 0x45 || view.getUint8(5) !== 0x78 ||
    view.getUint8(6) !== 0x69 || view.getUint8(7) !== 0x66 ||
    view.getUint8(8) !== 0x00 || view.getUint8(9) !== 0x00) {
    return; // Not EXIF APP1
  }

  const tiffOffset = 10;
  let isLittleEndian = true;
  const endianWord = view.getUint16(tiffOffset);

  if (endianWord === 0x4949) {
    isLittleEndian = true;
  } else if (endianWord === 0x4D4D) {
    isLittleEndian = false;
  } else {
    return; // Invalid TIFF header
  }

  if (view.getUint16(tiffOffset + 2, isLittleEndian) !== 0x002A) {
    return; // Invalid TIFF magic
  }

  const ifd0Offset = view.getUint32(tiffOffset + 4, isLittleEndian);
  let offset = tiffOffset + ifd0Offset;

  if (offset + 2 > segmentBuffer.byteLength) return;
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
      break;
    }
    offset += 12;
  }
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
  const targetChunkTypes = ['iCCP', 'pHYs', 'tEXt', 'zTXt', 'iTXt', 'eXIf'];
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

function injectPngMetadataChunks(compressedBuffer, originalChunks) {
  const view = new DataView(compressedBuffer);
  if (compressedBuffer.byteLength < 8 || view.getUint32(0) !== 0x89504E47 || view.getUint32(4) !== 0x0D0A1A0A) {
    throw new Error("Compressed image is not a PNG");
  }

  // IHDR chunk is always immediately after signature, i.e., at offset 8
  const ihdrLength = view.getUint32(8);
  const ihdrTypeBytes = new Uint8Array(compressedBuffer, 12, 4);
  const ihdrType = String.fromCharCode(...ihdrTypeBytes);

  if (ihdrType !== 'IHDR') {
    throw new Error("Compressed PNG does not contain valid IHDR chunk first");
  }

  // IHDR end: 8 (signature) + 12 (length + type + crc) + ihdrLength
  const ihdrEnd = 8 + 12 + ihdrLength;

  // Reconstruct: Signature + IHDR + Original Chunks + Remainder of Compressed PNG chunks
  const parts = [];
  parts.push(new Uint8Array(compressedBuffer, 0, ihdrEnd));

  for (const chunk of originalChunks) {
    parts.push(new Uint8Array(chunk.data));
  }

  parts.push(new Uint8Array(compressedBuffer, ihdrEnd));
  return new Blob(parts, { type: 'image/png' });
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

  return {
    bitDepth,
    colorType
  };
}
