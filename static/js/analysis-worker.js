// ---------------------------------
// ANALYSIS WORKER (module worker)
// ---------------------------------
// Decodes the original and the final candidate file for comparison and
// computes metrics on them. It is separate from the compression worker, so
// scoring never delays an encode (spec 1.7.1).
//
// Decode policy (spec 1.6): the compressor decodes without colour management
// to keep raw values. This adapter does the opposite. Both files are decoded
// with colour management on, EXIF orientation applied once by the browser,
// into an sRGB canvas, so a profile or orientation mismatch between original
// and candidate shows up as pixel error.
//
// Message in:
//   { type: 'analyze', id, originalKey, candidateKey, original, candidate,
//     area, areaLimit, scope: 'preview' | 'full', previewEdge, stats }
// Messages out:
//   { type: 'ready', canDecode }
//   { type: 'result', id, status, ... }
//     status: 'ready' | 'unsupported' | 'too-large' | 'not-comparable' | 'error'
import { checkAlignment, pixelStats } from './metrics.js';

const canDecode = typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function';

// Small LRU caches of decoded pixels. The original stays decoded while the
// quality changes; the candidate stays decoded between the preview pass and
// the full pass for the same generation.
function makeCache(size) {
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return null;
      const v = map.get(key);
      map.delete(key);
      map.set(key, v);
      return v;
    },
    set(key, v) {
      map.set(key, v);
      while (map.size > size) map.delete(map.keys().next().value);
    },
  };
}
const originals = makeCache(2);
const candidates = makeCache(1);

async function decode(blob) {
  const bitmap = await createImageBitmap(blob, {
    colorSpaceConversion: 'default',
    imageOrientation: 'from-image',
    premultiplyAlpha: 'none',
  });
  try {
    const { width, height } = bitmap;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    const image = ctx.getImageData(0, 0, width, height, { colorSpace: 'srgb' });
    return { width, height, data: image.data };
  } finally {
    bitmap.close();
  }
}

async function cached(cache, key, blob) {
  let v = cache.get(key);
  if (!v) {
    v = await decode(blob);
    cache.set(key, v);
  }
  return v;
}

async function analyze(msg) {
  const base = { scope: msg.scope, colorSpace: 'srgb', warnings: [] };
  if (!canDecode) {
    return { ...base, status: 'unsupported', reason: 'This browser cannot decode images for comparison' };
  }
  // The area comes from the file header, so an image above the canvas limit
  // is refused before any decode is attempted.
  if (msg.area > msg.areaLimit) {
    return { ...base, status: 'too-large', reason: 'Too large for this browser' };
  }

  const t0 = performance.now();
  const a = await cached(originals, msg.originalKey, msg.original);
  const b = await cached(candidates, msg.candidateKey, msg.candidate);
  const timings = { decode: performance.now() - t0 };

  const alignment = checkAlignment(a, b);
  if (!alignment.comparable) {
    return { ...base, status: 'not-comparable', reason: alignment.warning, width: a.width, height: a.height, timings };
  }

  const result = { ...base, status: 'ready', width: a.width, height: a.height, timings };
  if (msg.stats) {
    const t1 = performance.now();
    result.stats = pixelStats(a.data, b.data, a.width, a.height);
    timings.stats = performance.now() - t1;
  }
  if (msg.samplePoints) {
    // Test hook: decoded sRGB values at given points, for the colour tests.
    result.samples = msg.samplePoints.map(([x, y]) => {
      const i = (y * a.width + x) * 4;
      return { original: [...a.data.slice(i, i + 4)], candidate: [...b.data.slice(i, i + 4)] };
    });
  }
  return result;
}

self.onmessage = async e => {
  const msg = e.data;
  if (msg.type !== 'analyze') return;
  try {
    const result = await analyze(msg);
    self.postMessage({ type: 'result', id: msg.id, ...result });
  } catch (err) {
    self.postMessage({ type: 'result', id: msg.id, scope: msg.scope, status: 'error', reason: err.message || String(err), warnings: [] });
  }
};

self.postMessage({ type: 'ready', canDecode });
