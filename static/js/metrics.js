// ---------------------------------
// COMPARISON METRICS
// ---------------------------------
// Pure functions over decoded 8-bit sRGB RGBA arrays (straight alpha, as
// getImageData returns them). No DOM access, so the analysis worker and the
// Node unit tests import the same code.
//
// Pixel policy (spec 1.6):
// - Both inputs are decoded with colour management into sRGB by the caller.
// - Transparent pixels are compared as composites over black and over white:
//   value = (c * a + bg * (255 - a)) / 255, kept as a float, no rounding.
// - RGB statistics use the black composite. Alpha is reported separately.
// - Exact canonical equality compares straight RGBA, except that two pixels
//   with alpha 0 in both images count as equal whatever their hidden RGB.

export const CHANGED_TOLERANCE = 2; // a pixel "changed" when its max visible channel error exceeds 2/255

// Do two decoded images cover the same displayed geometry? Different sizes
// are never scaled to match (spec 1.6).
export function checkAlignment(a, b) {
  if (a.width !== b.width || a.height !== b.height) {
    return {
      comparable: false,
      warning: `Not comparable: original is ${a.width}×${a.height}, candidate is ${b.width}×${b.height}`,
    };
  }
  return { comparable: true, warning: null };
}

export function hasTransparency(data) {
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return true;
  return false;
}

// PL02: a PNG converted to JPEG is flattened onto a background colour, so
// the reference for scoring is the original flattened onto the same colour.
// Returns a new opaque RGBA array.
export function flattenOnto(data, [r, g, b]) {
  const out = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    out[i] = (data[i] * a + r * (255 - a)) / 255;
    out[i + 1] = (data[i + 1] * a + g * (255 - a)) / 255;
    out[i + 2] = (data[i + 2] * a + b * (255 - a)) / 255;
    out[i + 3] = 255;
  }
  return out;
}

// Full pixel statistics over two aligned RGBA arrays.
export function pixelStats(a, b, width, height) {
  const n = width * height;
  let exact = 0;
  let sumAbs = 0;
  let sumSq = 0;
  let maxErr = 0;
  let changed = 0;
  let alphaChanged = 0;
  let alphaMax = 0;
  const alpha = hasTransparency(a) || hasTransparency(b);

  for (let p = 0; p < n; p++) {
    const i = p * 4;
    const aA = a[i + 3];
    const aB = b[i + 3];
    if ((aA === 0 && aB === 0) ||
        (a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2] && aA === aB)) {
      exact++;
    }
    const dAlpha = Math.abs(aA - aB);
    if (dAlpha > 0) {
      alphaChanged++;
      if (dAlpha > alphaMax) alphaMax = dAlpha;
    }

    let visibleMax = 0;
    for (let c = 0; c < 3; c++) {
      let d;
      if (aA === 255 && aB === 255) {
        d = Math.abs(a[i + c] - b[i + c]);
        if (d > visibleMax) visibleMax = d;
      } else {
        // Over black: c * a / 255. Over white: c * a / 255 + (255 - a).
        const blackA = (a[i + c] * aA) / 255;
        const blackB = (b[i + c] * aB) / 255;
        d = Math.abs(blackA - blackB);
        const dWhite = Math.abs(blackA + (255 - aA) - (blackB + (255 - aB)));
        const m = d > dWhite ? d : dWhite;
        if (m > visibleMax) visibleMax = m;
      }
      sumAbs += d;
      sumSq += d * d;
      if (d > maxErr) maxErr = d;
    }
    if (visibleMax > CHANGED_TOLERANCE) changed++;
  }

  const samples = n * 3;
  const mse = samples ? sumSq / samples : 0;
  return {
    pixels: n,
    hasAlpha: alpha,
    exactPixelPct: n ? (100 * exact) / n : null,
    identical: exact === n,
    meanAbsError: samples ? sumAbs / samples : null,
    maxError: maxErr,
    rmse: Math.sqrt(mse),
    // PSNR is infinite for identical RGB; JSON has no Infinity, so use null
    // and let psnrInfinite say why.
    psnr: mse === 0 ? null : 10 * Math.log10((255 * 255) / mse),
    psnrInfinite: mse === 0,
    changedPct: n ? (100 * changed) / n : null,
    changedTolerance: CHANGED_TOLERANCE,
    alphaChangedPixels: alphaChanged,
    alphaMaxDiff: alphaMax,
    rgbPolicy: alpha ? 'composite over black' : 'opaque RGB',
  };
}

// Colour shift: how far the colours themselves moved, 0 to 255. Each image is
// averaged over blocks of 32 x 32 pixels first and the block averages are
// compared, so grain and fine texture that compression smooths away cancel
// out, and a tint, a lost colour profile or faded colours do not. A mean over
// single pixels (meanAbsError) cannot tell the two apart
// (docs/phase4/colour-shift.md). Blocks cut off by the right or bottom edge
// count by their area. Transparent pixels follow the pixel policy above: the
// larger of the results over black and over white.
export const COLOUR_BLOCK = 32;

export function colourShift(a, b, width, height) {
  const n = width * height;
  if (!n) return null;
  let sumBlack = 0;
  let sumWhite = 0;
  for (let y0 = 0; y0 < height; y0 += COLOUR_BLOCK) {
    const y1 = Math.min(y0 + COLOUR_BLOCK, height);
    for (let x0 = 0; x0 < width; x0 += COLOUR_BLOCK) {
      const x1 = Math.min(x0 + COLOUR_BLOCK, width);
      let red = 0;
      let green = 0;
      let blue = 0;
      let alpha = 0;
      for (let y = y0; y < y1; y++) {
        let i = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++, i += 4) {
          const aA = a[i + 3];
          const aB = b[i + 3];
          if (aA === 255 && aB === 255) {
            red += a[i] - b[i];
            green += a[i + 1] - b[i + 1];
            blue += a[i + 2] - b[i + 2];
          } else {
            red += (a[i] * aA - b[i] * aB) / 255;
            green += (a[i + 1] * aA - b[i + 1] * aB) / 255;
            blue += (a[i + 2] * aA - b[i + 2] * aB) / 255;
            alpha += aA - aB;
          }
        }
      }
      sumBlack += Math.abs(red) + Math.abs(green) + Math.abs(blue);
      // Over white every channel gains 255 - alpha.
      sumWhite += Math.abs(red - alpha) + Math.abs(green - alpha) + Math.abs(blue - alpha);
    }
  }
  return Math.max(sumBlack, sumWhite) / (n * 3);
}

// Deterministic area downsample for preview scores (spec 1.7). The block
// size is the smallest whole factor that brings the longest edge to maxEdge
// or below. Colour is averaged premultiplied, so transparent pixels do not
// bleed their hidden RGB into visible ones.
export function downsampleArea(data, width, height, maxEdge) {
  const k = Math.ceil(Math.max(width, height) / maxEdge);
  if (k <= 1) return { data, width, height, factor: 1 };
  const w = Math.ceil(width / k);
  const h = Math.ceil(height / k);
  const out = new Uint8ClampedArray(w * h * 4);
  for (let oy = 0; oy < h; oy++) {
    const y0 = oy * k;
    const y1 = Math.min(y0 + k, height);
    for (let ox = 0; ox < w; ox++) {
      const x0 = ox * k;
      const x1 = Math.min(x0 + k, width);
      let r = 0, g = 0, b = 0, a = 0, count = 0;
      for (let y = y0; y < y1; y++) {
        let i = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++, i += 4) {
          const al = data[i + 3];
          r += data[i] * al;
          g += data[i + 1] * al;
          b += data[i + 2] * al;
          a += al;
          count++;
        }
      }
      const o = (oy * w + ox) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round(a / count);
    }
  }
  return { data: out, width: w, height: h, factor: k };
}
