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
//   scope 'preview' scores SSIMULACRA 2 and SSIM on an area downsample to
//   previewEdge px and
//   computes the statistics on the full arrays. If no downsample is needed,
//   the preview pass is already the full score and reports scope 'full'.
//   scope 'full' scores both on the full arrays.
//   diff: true adds the raw difference map D (one byte per pixel, full
//   resolution), transferred to the caller.
// Messages out:
//   { type: 'ready', canDecode }
//   { type: 'result', id, status, ... }
//     status: 'ready' | 'unsupported' | 'too-large' | 'not-comparable' | 'error'
import { checkAlignment, pixelStats, colourShift, downsampleArea, hasTransparency, flattenOnto } from './metrics.js';
import { ssimLuma, SSIM_ALGORITHM } from './ssim.js';
import { ssimulacra2, SSIMULACRA2_ALGORITHM } from './ssimulacra2.js';
import { differenceMap } from './difference.js';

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
// Some browsers (Firefox, seen 2026-12-18) ignore a file's colour profile
// when decoding into a canvas, even with colorSpaceConversion 'default'.
// This 8 × 8 PNG is tagged Display P3 and filled with P3 (0.3, 0.7, 0.4):
// stored red 77, sRGB red 0. A decode that returns red near 77 did not
// apply the profile (spec 1.6 and 1.9: detect and report it).
const PROBE_P3_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAABJ2lDQ1BfAAB4nJWQP0vDQBjGf5aCf6iD6OiQsYtSFbqoSxWLTlIrWJ3SNE2FJoYkpQhufgE/hODsKEJnBwVBcBQ/gji4xicJki4dfI/37nfPPdzd+0JhBkWxAq4XBY16zThpnRrTn0xppGFaoc/kkOvnPfO+rfD/mO3YoaX1S9kJ9LiubIqXnIx7Cbczvkp4GPmR+CbhoNnYEd+Ky84Yt8fY8oPE/yzecvsDK/83Jds7PtK6p1xml3NCfPqYXGJwyIbmunYuAyLxUI6IniikoZOaqEkghyeliy0m6V/2xPUHbI/iOH7MtYMR3Fdh7iHXypuwUIKnl1zLe+qbgZlKRWWh24XvO5hvweKr7jn7a+SE2oy0tjoXGo5qs6Xs678Wq6J1KqxR/QUglE37tILJPAAAACNJREFUeAHcyjENAAAMAsEGf7VRgxUIDmDnk98O+0c3JtQBBAAA///YbcNaAAAABklEQVQDAIlmEzlUg+zXAAAAAElFTkSuQmCC';

export const NO_COLOUR_MANAGEMENT_WARNING =
  'This browser does not apply colour profiles when decoding for comparison. ' +
  'The files were compared on their stored values, so a colour profile change would not show.';

let colourManaged = null;
function probeColourManagement() {
  if (!colourManaged) {
    colourManaged = (async () => {
      try {
        const bytes = Uint8Array.from(atob(PROBE_P3_PNG), c => c.charCodeAt(0));
        const px = await decode(new Blob([bytes], { type: 'image/png' }));
        return px.data[0] < 40;
      } catch {
        return false;
      }
    })();
  }
  return colourManaged;
}

// Does the file carry an ICC profile? JPEG APP2 "ICC_PROFILE", PNG iCCP or
// WebP ICCP.
// Both sit near the start of the file.
function hasIccProfile(buffer) {
  const head = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 262144));
  const find = text => {
    const codes = [...text].map(c => c.charCodeAt(0));
    outer: for (let i = 0; i <= head.length - codes.length; i++) {
      for (let j = 0; j < codes.length; j++) if (head[i + j] !== codes[j]) continue outer;
      return true;
    }
    return false;
  };
  return find('ICC_PROFILE') || find('iCCP') || find('ICCP');
}

const originals = makeCache(2);
const candidates = makeCache(1);

async function decode(blob) {
  // Firefox cannot decode the candidate Blob as received from the
  // compression worker ("The image could not be decoded"). A Blob rebuilt
  // from the same bytes decodes.
  const buffer = await blob.arrayBuffer();
  const icc = hasIccProfile(buffer);
  const bitmap = await createImageBitmap(new Blob([buffer]), {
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
    return { width, height, data: image.data, icc };
  } finally {
    bitmap.close();
  }
}

// flatten: [r, g, b] for an original whose candidate was flattened onto
// that colour (PL02). The cache key must name the colour.
async function cached(cache, key, blob, label, flatten = null) {
  let v = cache.get(key);
  if (!v) {
    try {
      v = await decode(blob);
    } catch (err) {
      throw new Error(`${label}: ${err.message || err}`);
    }
    if (flatten) v = { ...v, data: flattenOnto(v.data, flatten) };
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
  const a = await cached(originals, msg.originalKey, msg.original, 'Original', msg.flatten || null);
  const b = await cached(candidates, msg.candidateKey, msg.candidate, 'Candidate');
  const timings = { decode: performance.now() - t0 };

  const alignment = checkAlignment(a, b);
  if (!alignment.comparable) {
    return { ...base, status: 'not-comparable', reason: alignment.warning, width: a.width, height: a.height, timings };
  }

  const result = { ...base, status: 'ready', width: a.width, height: a.height, timings };
  result.colourManaged = await probeColourManagement();
  if (!result.colourManaged && (a.icc || b.icc)) result.warnings.push(NO_COLOUR_MANAGEMENT_WARNING);
  if (msg.stats) {
    const t1 = performance.now();
    result.stats = pixelStats(a.data, b.data, a.width, a.height);
    result.stats.colourShift = colourShift(a.data, b.data, a.width, a.height);
    timings.stats = performance.now() - t1;
  }
  const t2 = performance.now();
  const alpha = hasTransparency(a.data) || hasTransparency(b.data);
  let A = a;
  let B = b;
  if (msg.scope === 'preview') {
    A = downsampleArea(a.data, a.width, a.height, msg.previewEdge);
    B = downsampleArea(b.data, b.width, b.height, msg.previewEdge);
    if (A.factor === 1) result.scope = 'full';
  }
  // SSIMULACRA 2 is the primary score; SSIM is kept as a secondary value.
  result.score = {
    scope: result.scope,
    measuredWidth: A.width,
    measuredHeight: A.height,
    ssimulacra2: { algorithm: SSIMULACRA2_ALGORITHM, ...ssimulacra2(A.data, B.data, A.width, A.height, alpha) },
  };
  timings.ssimulacra2 = performance.now() - t2;
  const t2b = performance.now();
  result.score.ssim = { algorithm: SSIM_ALGORITHM, ...ssimLuma(A.data, B.data, A.width, A.height, alpha) };
  timings.ssim = performance.now() - t2b;

  if (msg.diff) {
    const t3 = performance.now();
    result.diff = differenceMap(a.data, b.data, a.width, a.height);
    timings.diff = performance.now() - t3;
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
    const transfer = result.diff ? [result.diff.buffer] : [];
    self.postMessage({ type: 'result', id: msg.id, ...result }, transfer);
  } catch (err) {
    self.postMessage({ type: 'result', id: msg.id, scope: msg.scope, status: 'error', reason: err.message || String(err), warnings: [] });
  }
};

self.postMessage({ type: 'ready', canDecode });
