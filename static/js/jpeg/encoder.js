// ---------------------------------
// JPEG ENCODER CHOICE (docs/phase4/mozjpeg.md)
// ---------------------------------
// 'browser' is the canvas encoder, the default. 'mozjpeg' gives smaller files
// and takes longer. Each photo keeps its own choice, fileItem.jpegEncoder,
// because an accepted file must not change when the setting does.
import { outputType } from '../output-format.js';

export const MOZJPEG_IDENTITY = 'mozjpeg|jsquash-jpeg-1.6.0|4:2:0';

// The highest quality without the "Allow quality above" checkbox. MozJPEG's
// numbers run about 3 higher than the browsers' for the same score, and some
// photos need 86 to 89 to reach 80.
export const QUALITY_CAPS = { browser: 85, mozjpeg: 90 };

export const qualityCap = fileItem => QUALITY_CAPS[encoderFor(fileItem)];

const STORAGE_KEY = 'compressor-jpeg-encoder';

export function savedEncoder(storage = globalThis.localStorage) {
  try {
    return storage.getItem(STORAGE_KEY) === 'mozjpeg' ? 'mozjpeg' : 'browser';
  } catch {
    return 'browser';
  }
}

export function saveEncoder(encoder, storage = globalThis.localStorage) {
  try {
    storage.setItem(STORAGE_KEY, encoder);
  } catch { /* the choice lasts until the page closes */ }
}

// The encoder that makes this photo's output. MozJPEG writes JPEG only.
export function encoderFor(fileItem) {
  return outputType(fileItem) === 'image/jpeg' && fileItem.jpegEncoder === 'mozjpeg' ? 'mozjpeg' : 'browser';
}
