// ---------------------------------
// SSIM, ssim-luma-v1 (spec 1.5)
// ---------------------------------
// Pure function over decoded 8-bit sRGB RGBA arrays. Checked against
// scikit-image in tests/unit/ssim.test.js.
import { hasTransparency } from './metrics.js';

export const SSIM_ALGORITHM = 'ssim-luma-v1';
const WINDOW = 11;
const RADIUS = 5;
const C1 = (0.01 * 255) ** 2; // 6.5025
const C2 = (0.03 * 255) ** 2; // 58.5225

// 11 taps, sigma 1.5, normalized. The same weights scikit-image derives from
// sigma 1.5 with truncate 3.5.
const KERNEL = (() => {
  const k = new Float64Array(WINDOW);
  let sum = 0;
  for (let i = 0; i < WINDOW; i++) {
    k[i] = Math.exp(-((i - RADIUS) ** 2) / (2 * 1.5 * 1.5));
    sum += k[i];
  }
  for (let i = 0; i < WINDOW; i++) k[i] /= sum;
  return k;
})();

// Luma of one row, composited over a background (0 black, 255 white) when the
// pixel is not opaque. Float values, no rounding.
function lumaRow(data, width, y, bg, out) {
  let i = y * width * 4;
  for (let x = 0; x < width; x++, i += 4) {
    const a = data[i + 3];
    let r = data[i], g = data[i + 1], b = data[i + 2];
    if (a !== 255) {
      const f = a / 255;
      const rest = bg * (1 - f);
      r = r * f + rest;
      g = g * f + rest;
      b = b * f + rest;
    }
    out[x] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
}

// Mean SSIM over valid interior window centres, for one background.
// Separable Gaussian with an 11-row ring buffer, so memory stays at a few
// rows of float64 per quantity whatever the image height.
function ssimOneBackground(a, b, width, height, bg) {
  const vw = width - 2 * RADIUS; // valid centres per row
  const la = new Float64Array(width);
  const lb = new Float64Array(width);
  // Five horizontally filtered quantities per ring row: a, b, aa, bb, ab.
  const ring = Array.from({ length: WINDOW }, () => new Float64Array(vw * 5));
  let sum = 0;

  for (let y = 0; y < height; y++) {
    lumaRow(a, width, y, bg, la);
    lumaRow(b, width, y, bg, lb);
    const row = ring[y % WINDOW];
    for (let x = 0; x < vw; x++) {
      let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for (let k = 0; k < WINDOW; k++) {
        const w = KERNEL[k];
        const va = la[x + k];
        const vb = lb[x + k];
        sa += w * va;
        sb += w * vb;
        saa += w * va * va;
        sbb += w * vb * vb;
        sab += w * va * vb;
      }
      const o = x * 5;
      row[o] = sa; row[o + 1] = sb; row[o + 2] = saa; row[o + 3] = sbb; row[o + 4] = sab;
    }
    if (y < WINDOW - 1) continue;

    // Vertical pass for centre row y - RADIUS. Ring row (y - 10 + k) % 11
    // holds image row y - 10 + k.
    for (let x = 0; x < vw; x++) {
      let ma = 0, mb = 0, maa = 0, mbb = 0, mab = 0;
      const o = x * 5;
      for (let k = 0; k < WINDOW; k++) {
        const r = ring[(y - (WINDOW - 1) + k) % WINDOW];
        const w = KERNEL[k];
        ma += w * r[o];
        mb += w * r[o + 1];
        maa += w * r[o + 2];
        mbb += w * r[o + 3];
        mab += w * r[o + 4];
      }
      let va = maa - ma * ma;
      let vb = mbb - mb * mb;
      if (va < 0) va = 0; // floating-point roundoff only
      if (vb < 0) vb = 0;
      const cov = mab - ma * mb;
      sum += ((2 * ma * mb + C1) * (2 * cov + C2)) /
             ((ma * ma + mb * mb + C1) * (va + vb + C2));
    }
  }
  return sum / (vw * (height - 2 * RADIUS));
}

// SSIM for two aligned RGBA arrays. Opaque images are scored once. Images
// with transparency are scored over black and over white, and the lower
// value is the result (spec 1.6). Returns null values below the window size.
export function ssimLuma(a, b, width, height, alpha = hasTransparency(a) || hasTransparency(b)) {
  if (width < WINDOW || height < WINDOW) {
    return { ssimRaw: null, ssimBlack: null, ssimWhite: null, unavailable: 'Smaller than 11 px' };
  }
  if (!alpha) {
    const v = ssimOneBackground(a, b, width, height, 0);
    return { ssimRaw: v, ssimBlack: null, ssimWhite: null };
  }
  const black = ssimOneBackground(a, b, width, height, 0);
  const white = ssimOneBackground(a, b, width, height, 255);
  return { ssimRaw: Math.min(black, white), ssimBlack: black, ssimWhite: white };
}

export function ssimDisplay(raw, identical) {
  if (raw === null || raw === undefined) return null;
  const v = 100 * Math.max(0, Math.min(1, raw));
  // Never let rounding show 100.0 for pixels that are not identical.
  if (!identical && v >= 99.95) return '>99.9';
  return v.toFixed(1);
}
