// ---------------------------------
// DIFFERENCE MAP (spec 1.4 and 1.6)
// ---------------------------------
// Raw per-pixel difference D, 0..255: max channel error, using the larger of
// the black and white composite errors and the alpha difference for pixels
// that are not opaque in both images. Gain is applied only for display.
export function differenceMap(a, b, width, height) {
  const n = width * height;
  const out = new Uint8Array(n);
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    const aA = a[i + 3];
    const aB = b[i + 3];
    let d;
    if (aA === 255 && aB === 255) {
      const dr = Math.abs(a[i] - b[i]);
      const dg = Math.abs(a[i + 1] - b[i + 1]);
      const db = Math.abs(a[i + 2] - b[i + 2]);
      d = dr > dg ? dr : dg;
      if (db > d) d = db;
    } else {
      d = Math.abs(aA - aB);
      for (let c = 0; c < 3; c++) {
        const ka = (a[i + c] * aA) / 255;
        const kb = (b[i + c] * aB) / 255;
        const black = Math.abs(ka - kb);
        const white = Math.abs(ka + (255 - aA) - (kb + (255 - aB)));
        const m = black > white ? black : white;
        if (m > d) d = m;
      }
      d = Math.round(d);
    }
    out[p] = d;
  }
  return out;
}

export const GAINS = [1, 2, 4, 8, 16, 32];

export function gainLut(gain) {
  const lut = new Uint8Array(256);
  for (let d = 0; d < 256; d++) lut[d] = Math.min(255, Math.round(gain * d));
  return lut;
}
