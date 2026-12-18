// ---------------------------------
// SSIMULACRA 2
// ---------------------------------
// A port of the ssimulacra2 Rust crate, version 0.5.1 (BSD-2-Clause, the
// metric fast-ssim2 also uses), which follows libjxl's tools/ssimulacra2.cc.
// Scores run from 100 (identical) down, and can go below 0. See
// ssimulacra2Band for what the values mean. Unlike luma SSIM it works in the XYB colour
// space, scores colour as well as brightness, and has separate terms for
// edges the distorted image adds (banding, blocking, ringing) and edges it
// loses (blur). Checked against the crate in tests/unit/ssimulacra2.test.js.
//
// The crate computes in 32-bit floats. This port rounds its constants and
// the sRGB table to 32 bits and stores every intermediate row in
// Float32Array, but computes in 64-bit between stores: rounding every
// operation doubles the time. Scores match the crate within 0.35 points;
// the metric itself moves that much with rounding (a 64-bit build moves up
// to 0.37), and the crate's own test allows 0.25 between machines.
//
// Memory: the image is processed one row at a time. Each blurred quantity
// keeps 11 rows; the vertical recursive filter keeps its state per column.
// The only image-sized buffers are the linear RGB planes of the next scale,
// a quarter of the input area.

import { hasTransparency } from './metrics.js';

export const SSIMULACRA2_ALGORITHM = 'ssimulacra2-0.5.1';
export const SSIMULACRA2_MIN_SIZE = 8;

const f = Math.fround;
const NUM_SCALES = 6;

// sRGB transfer, with the crate's constants.
const SRGB_ALPHA = f(1.0550107);
const SRGB_BETA = f(0.0030412825);
const SRGB_KNEE = f(12.92 * SRGB_BETA);
function srgbToLinear(x) {
  x = Math.max(0, x);
  return x < SRGB_KNEE ? f(x / 12.92) : f(Math.pow(f(f(x + f(SRGB_ALPHA - 1)) / SRGB_ALPHA), 2.4));
}
const LINEAR = new Float32Array(256);
for (let v = 0; v < 256; v++) LINEAR[v] = srgbToLinear(f(v / 255));

// Opsin absorbance, linear RGB to XYB.
const M02 = f(0.078);
const M00 = f(0.30);
const M01 = f(f(1 - M02) - M00);
const M12 = f(0.078);
const M10 = f(0.23);
const M11 = f(f(1 - M12) - M10);
const M20 = f(0.24342269);
const M21 = f(0.20476745);
const M22 = f(f(1 - M20) - M21);
const BIAS = f(0.0037930734);
const NEG_CBRT_BIAS = f(-Math.cbrt(BIAS));

// Recursive Gaussian, sigma 1.5: "Recursive Implementation of the Gaussian
// Filter Using Truncated Cosine Functions", Charalampidis 2016. The same
// derivation as the crate's build.rs.
const G = (() => {
  const SIGMA = 1.5;
  const radius = Math.round(3.2795 * SIGMA + 0.2546);
  const pi2r = Math.PI / (2 * radius);
  const omega = [pi2r, 3 * pi2r, 5 * pi2r];
  const p1 = 1 / Math.tan(0.5 * omega[0]);
  const p3 = -1 / Math.tan(0.5 * omega[1]);
  const p5 = 1 / Math.tan(0.5 * omega[2]);
  const r1 = (p1 * p1) / Math.sin(omega[0]);
  const r3 = (-p3 * p3) / Math.sin(omega[1]);
  const r5 = (p5 * p5) / Math.sin(omega[2]);
  const rho = omega.map(w => Math.exp(-0.5 * SIGMA * SIGMA * w * w) / radius);
  const d13 = p1 * r3 - r1 * p3;
  const d35 = p3 * r5 - r3 * p5;
  const d51 = p5 * r1 - r5 * p1;
  const zeta15 = d35 / d13;
  const zeta35 = d51 / d13;
  // beta = A^-1 gamma, A = [[p1 p3 p5] [r1 r3 r5] [zeta15 zeta35 1]].
  const A = [[p1, p3, p5], [r1, r3, r5], [zeta15, zeta35, 1]];
  const gamma = [1, radius * radius - SIGMA * SIGMA, zeta15 * rho[0] + zeta35 * rho[1] + rho[2]];
  const det =
    A[0][0] * (A[1][1] * A[2][2] - A[1][2] * A[2][1]) -
    A[0][1] * (A[1][0] * A[2][2] - A[1][2] * A[2][0]) +
    A[0][2] * (A[1][0] * A[2][1] - A[1][1] * A[2][0]);
  const inv = [
    [A[1][1] * A[2][2] - A[1][2] * A[2][1], A[0][2] * A[2][1] - A[0][1] * A[2][2], A[0][1] * A[1][2] - A[0][2] * A[1][1]],
    [A[1][2] * A[2][0] - A[1][0] * A[2][2], A[0][0] * A[2][2] - A[0][2] * A[2][0], A[0][2] * A[1][0] - A[0][0] * A[1][2]],
    [A[1][0] * A[2][1] - A[1][1] * A[2][0], A[0][1] * A[2][0] - A[0][0] * A[2][1], A[0][0] * A[1][1] - A[0][1] * A[1][0]],
  ].map(row => row.map(v => v / det));
  const beta = inv.map(row => row[0] * gamma[0] + row[1] * gamma[1] + row[2] * gamma[2]);
  const n2 = omega.map((w, i) => -beta[i] * Math.cos(w * (radius + 1)));
  const d1 = omega.map(w => -2 * Math.cos(w));
  return {
    radius,
    // Vertical pass: out = in * n2 - (prev * d1 + prev2).
    vIn: n2.map(f),
    vPrev: d1.map(f),
    // Horizontal pass: out = in * n2 + prev2 * -1 + prev * -d1.
    hIn: n2.map(f),
    hPrev: d1.map(v => f(-v)),
  };
})();
const N = G.radius;
const RING = 2 * N + 1;

// Horizontal recursive Gaussian of one row, zero outside the row.
function blurRow(input, inOff, output, outOff, width) {
  const [in1, in3, in5] = G.hIn;
  const [pv1, pv3, pv5] = G.hPrev;
  let p1 = 0, p3 = 0, p5 = 0, q1 = 0, q3 = 0, q5 = 0;
  for (let n = -N + 1; n < width; n++) {
    const left = n - N - 1;
    const right = n + N - 1;
    const sum = ((left >= 0 ? input[inOff + left] : 0) + (right < width ? input[inOff + right] : 0));
    const o1 = (pv1 * p1 + ((sum * in1) - q1));
    const o3 = (pv3 * p3 + ((sum * in3) - q3));
    const o5 = (pv5 * p5 + ((sum * in5) - q5));
    q1 = p1; q3 = p3; q5 = p5;
    p1 = o1; p3 = o3; p5 = o5;
    if (n >= 0) output[outOff + n] = ((o1 + o3) + o5);
  }
}

// One input to XYB, made positive as SSIMULACRA 2 does.
function toXyb(r, g, b, out, i) {
  let m0 = (M00 * r + (M01 * g + (M02 * b + BIAS)));
  let m1 = (M10 * r + (M11 * g + (M12 * b + BIAS)));
  let m2 = (M20 * r + (M21 * g + (M22 * b + BIAS)));
  m0 = ((Math.cbrt(Math.max(0, m0))) + NEG_CBRT_BIAS);
  m1 = ((Math.cbrt(Math.max(0, m1))) + NEG_CBRT_BIAS);
  m2 = ((Math.cbrt(Math.max(0, m2))) + NEG_CBRT_BIAS);
  const x = (0.5 * (m0 - m1));
  const y = (0.5 * (m0 + m1));
  out[0][i] = (x * 14 + 0.42);
  out[1][i] = (y + 0.01);
  out[2][i] = ((m2 - y) + 0.55);
}

// Linear RGB rows of the first scale, from 8-bit RGBA. A transparent pixel
// is composited over bg (0 black, 255 white) in sRGB values first.
function byteRowReader(data, width, bg) {
  return (y, r, g, b) => {
    let i = y * width * 4;
    for (let x = 0; x < width; x++, i += 4) {
      const a = data[i + 3];
      if (bg === null || a === 255) {
        r[x] = LINEAR[data[i]]; g[x] = LINEAR[data[i + 1]]; b[x] = LINEAR[data[i + 2]];
      } else {
        const k = a / 255;
        r[x] = srgbToLinear(f((data[i] * k + bg * (1 - k)) / 255));
        g[x] = srgbToLinear(f((data[i + 1] * k + bg * (1 - k)) / 255));
        b[x] = srgbToLinear(f((data[i + 2] * k + bg * (1 - k)) / 255));
      }
    }
  };
}

function planeRowReader(planes, width) {
  return (y, r, g, b) => {
    const o = y * width;
    r.set(planes[0].subarray(o, o + width));
    g.set(planes[1].subarray(o, o + width));
    b.set(planes[2].subarray(o, o + width));
  };
}

// Adds two rows of the 2 x 2 box downscale, as the crate's sequential f32 sum.
function downscaleRow(rowA, rowB, out, outOff, width) {
  const ow = (width + 1) >> 1;
  for (let ox = 0; ox < ow; ox++) {
    const x0 = ox * 2;
    const x1 = Math.min(x0 + 1, width - 1);
    out[outOff + ox] = ((((rowA[x0] + rowA[x1]) + rowB[x0]) + rowB[x1]) * 0.25);
  }
}

// One scale. Returns the six SSIM averages and twelve edge averages, and
// fills next (if given) with the linear RGB planes of the next scale.
function scoreScale(readA, readB, width, height, next) {
  const W = width;
  const lin = () => [new Float32Array(W), new Float32Array(W), new Float32Array(W)];
  const linA = lin(), linB = lin(), prevA = lin(), prevB = lin();
  const ow = (W + 1) >> 1;

  // Raw XYB rows of both images, kept until their blurred row is ready.
  const xA = [0, 1, 2].map(() => new Float32Array(N * W));
  const xB = [0, 1, 2].map(() => new Float32Array(N * W));
  const rowA = lin(), rowB = lin();
  const prod = new Float32Array(W);

  // 15 blurred quantities: per channel x1, x2, x1 x1, x2 x2, x1 x2.
  const Q = 15;
  const hb = new Float32Array(Q * RING * W);
  const vp = new Float32Array(Q * 3 * W);
  const vq = new Float32Array(Q * 3 * W);
  const out = new Float32Array(Q * W);
  const [vi1, vi3, vi5] = G.vIn;
  const [vd1, vd3, vd5] = G.vPrev;

  const ssimSum = new Float64Array(6);
  const edgeSum = new Float64Array(12);

  for (let r = 0; r < height + N - 1; r++) {
    const slot = r % RING;
    if (r < height) {
      readA(r, linA[0], linA[1], linA[2]);
      readB(r, linB[0], linB[1], linB[2]);
      if (next) {
        if (r & 1) {
          for (let c = 0; c < 3; c++) {
            downscaleRow(prevA[c], linA[c], next.a[c], (r >> 1) * ow, W);
            downscaleRow(prevB[c], linB[c], next.b[c], (r >> 1) * ow, W);
          }
        } else if (r === height - 1) {
          for (let c = 0; c < 3; c++) {
            downscaleRow(linA[c], linA[c], next.a[c], (r >> 1) * ow, W);
            downscaleRow(linB[c], linB[c], next.b[c], (r >> 1) * ow, W);
          }
        } else {
          for (let c = 0; c < 3; c++) { prevA[c].set(linA[c]); prevB[c].set(linB[c]); }
        }
      }
      for (let x = 0; x < W; x++) {
        toXyb(linA[0][x], linA[1][x], linA[2][x], rowA, x);
        toXyb(linB[0][x], linB[1][x], linB[2][x], rowB, x);
      }
      const xs = (r % N) * W;
      for (let c = 0; c < 3; c++) {
        xA[c].set(rowA[c], xs);
        xB[c].set(rowB[c], xs);
        const a = rowA[c], b = rowB[c];
        const base = c * 5;
        blurRow(a, 0, hb, ((base) * RING + slot) * W, W);
        blurRow(b, 0, hb, ((base + 1) * RING + slot) * W, W);
        for (let x = 0; x < W; x++) prod[x] = a[x] * a[x];
        blurRow(prod, 0, hb, ((base + 2) * RING + slot) * W, W);
        for (let x = 0; x < W; x++) prod[x] = b[x] * b[x];
        blurRow(prod, 0, hb, ((base + 3) * RING + slot) * W, W);
        for (let x = 0; x < W; x++) prod[x] = a[x] * b[x];
        blurRow(prod, 0, hb, ((base + 4) * RING + slot) * W, W);
      }
    }

    // Vertical step n = r - N + 1: input rows top = n - N - 1 and bottom = r.
    const n = r - N + 1;
    const top = r - 2 * N;
    const topSlot = top >= 0 ? top % RING : -1;
    for (let q = 0; q < Q; q++) {
      const hq = q * RING * W;
      const bOff = r < height ? hq + slot * W : -1;
      const tOff = topSlot >= 0 ? hq + topSlot * W : -1;
      const s = q * 3 * W;
      const oOff = q * W;
      for (let x = 0; x < W; x++) {
        const sum = ((tOff >= 0 ? hb[tOff + x] : 0) + (bOff >= 0 ? hb[bOff + x] : 0));
        const i1 = s + x, i3 = i1 + W, i5 = i3 + W;
        const o1 = (sum * vi1 - (vp[i1] * vd1 + vq[i1]));
        const o3 = (sum * vi3 - (vp[i3] * vd3 + vq[i3]));
        const o5 = (sum * vi5 - (vp[i5] * vd5 + vq[i5]));
        vq[i1] = vp[i1]; vq[i3] = vp[i3]; vq[i5] = vp[i5];
        vp[i1] = o1; vp[i3] = o3; vp[i5] = o5;
        if (n >= 0) out[oOff + x] = ((o1 + o3) + o5);
      }
    }
    if (n < 0) continue;

    // Error maps of row n.
    const xs = (n % N) * W;
    for (let c = 0; c < 3; c++) {
      const o = c * 5 * W;
      const x1 = xA[c], x2 = xB[c];
      let s1 = 0, s4 = 0, a1 = 0, a4 = 0, d1 = 0, d4 = 0;
      for (let x = 0; x < W; x++) {
        const mu1 = out[o + x];
        const mu2 = out[o + W + x];
        const mu11 = (mu1 * mu1);
        const mu22 = (mu2 * mu2);
        const mu12 = (mu1 * mu2);
        const diff = (mu1 - mu2);
        const numM = (1 - diff * diff);
        const numS = (2 * (out[o + 4 * W + x] - mu12) + 0.0009);
        const denS = (((out[o + 2 * W + x] - mu11) + (out[o + 3 * W + x] - mu22)) + 0.0009);
        let d = 1 - ((numM * numS) / denS);
        if (d < 0) d = 0;
        s1 += d;
        const d2 = d * d;
        s4 += d2 * d2;

        const e = (1 + Math.abs((x2[xs + x] - mu2))) / (1 + Math.abs((x1[xs + x] - mu1))) - 1;
        if (e > 0) {
          a1 += e;
          const e2 = e * e;
          a4 += e2 * e2;
        } else if (e < 0) {
          d1 -= e;
          const e2 = e * e;
          d4 += e2 * e2;
        }
      }
      ssimSum[c * 2] += s1; ssimSum[c * 2 + 1] += s4;
      edgeSum[c * 4] += a1; edgeSum[c * 4 + 1] += a4;
      edgeSum[c * 4 + 2] += d1; edgeSum[c * 4 + 3] += d4;
    }
  }

  const k = 1 / (W * height);
  const ssim = new Float64Array(6);
  const edge = new Float64Array(12);
  for (let c = 0; c < 3; c++) {
    ssim[c * 2] = k * ssimSum[c * 2];
    ssim[c * 2 + 1] = Math.sqrt(Math.sqrt(k * ssimSum[c * 2 + 1]));
    edge[c * 4] = k * edgeSum[c * 4];
    edge[c * 4 + 1] = Math.sqrt(Math.sqrt(k * edgeSum[c * 4 + 1]));
    edge[c * 4 + 2] = k * edgeSum[c * 4 + 2];
    edge[c * 4 + 3] = Math.sqrt(Math.sqrt(k * edgeSum[c * 4 + 3]));
  }
  return { ssim, edge };
}

const WEIGHT = [
  0.0, 0.0007376606707406586, 0.0, 0.0, 0.0007793481682867309, 0.0, 0.0,
  0.0004371155730107379, 0.0, 1.1041726426657346, 0.00066284834129271,
  0.00015231632783718752, 0.0, 0.0016406437456599754, 0.0, 1.8422455520539298,
  11.441172603757666, 0.0, 0.0007989109436015163, 0.000176816438078653, 0.0,
  1.8787594979546387, 10.94906990605142, 0.0, 0.0007289346991508072,
  0.9677937080626833, 0.0, 0.00014003424285435884, 0.9981766977854967,
  0.00031949755934435053, 0.0004550992113792063, 0.0, 0.0, 0.0013648766163243398,
  0.0, 0.0, 0.0, 0.0, 0.0, 7.466890328078848, 0.0, 17.445833984131262,
  0.0006235601634041466, 0.0, 0.0, 6.683678146179332, 0.00037724407979611296,
  1.027889937768264, 225.20515300849274, 0.0, 0.0, 19.213238186143016,
  0.0011401524586618361, 0.001237755635509985, 176.39317598450694, 0.0, 0.0,
  24.43300999870476, 0.28520802612117757, 0.0004485436923833408, 0.0, 0.0, 0.0,
  34.77906344483772, 44.835625328877896, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
  0.0008680556573291698, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0005313191874358747, 0.0,
  0.00016533814161379112, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0004179171803251336,
  0.0017290828234722833, 0.0, 0.0020827005846636437, 0.0, 0.0, 8.826982764996862,
  23.19243343998926, 0.0, 95.1080498811086, 0.9863978034400682,
  0.9834382792465353, 0.0012286405048278493, 171.2667255897307,
  0.9807858872435379, 0.0, 0.0, 0.0, 0.0005130064588990679, 0.0,
  0.00010854057858411537,
];

// Weighted sum and the crate's final mapping. As in the crate, the weight
// index advances only over the scales that were scored, so a small image
// uses the first weights for every channel.
function finalScore(scales) {
  let s = 0;
  let i = 0;
  for (let c = 0; c < 3; c++) {
    for (const sc of scales) {
      for (let n = 0; n < 2; n++) {
        s += WEIGHT[i++] * Math.abs(sc.ssim[c * 2 + n]);
        s += WEIGHT[i++] * Math.abs(sc.edge[c * 4 + n]);
        s += WEIGHT[i++] * Math.abs(sc.edge[c * 4 + n + 2]);
      }
    }
  }
  s *= 0.9562382616834844;
  s = 6.248496625763138e-5 * s * s * s + 2.326765642916932 * s - 0.020884521182843837 * s * s;
  return s > 0 ? 100 - 10 * Math.pow(s, 0.6276336467831387) : 100;
}

function scoreOneBackground(a, b, width, height, bg) {
  let readA = byteRowReader(a, width, bg);
  let readB = byteRowReader(b, width, bg);
  let w = width;
  let h = height;
  const scales = [];
  for (let scale = 0; scale < NUM_SCALES; scale++) {
    // The crate checks the size of the previous scale, then halves it, so the
    // last scale scored can be smaller than 8 px.
    if (w < SSIMULACRA2_MIN_SIZE || h < SSIMULACRA2_MIN_SIZE) break;
    if (scale > 0) {
      const ow = (w + 1) >> 1;
      const oh = (h + 1) >> 1;
      readA = planeRowReader(scales.next.a, ow);
      readB = planeRowReader(scales.next.b, ow);
      w = ow;
      h = oh;
    }
    const more = scale + 1 < NUM_SCALES && w >= SSIMULACRA2_MIN_SIZE && h >= SSIMULACRA2_MIN_SIZE;
    const size = ((w + 1) >> 1) * ((h + 1) >> 1);
    const next = more ? {
      a: [0, 1, 2].map(() => new Float32Array(size)),
      b: [0, 1, 2].map(() => new Float32Array(size)),
    } : null;
    scales.push(scoreScale(readA, readB, w, h, next));
    scales.next = next;
  }
  return finalScore(scales);
}

// SSIMULACRA 2 for two aligned 8-bit sRGB RGBA arrays. Opaque images are
// scored once. Images with transparency are scored over black and over
// white, and the lower score is the result, as for SSIM (spec 1.6).
export function ssimulacra2(a, b, width, height, alpha = hasTransparency(a) || hasTransparency(b)) {
  if (width < SSIMULACRA2_MIN_SIZE || height < SSIMULACRA2_MIN_SIZE) {
    return { score: null, scoreBlack: null, scoreWhite: null, unavailable: 'Smaller than 8 px' };
  }
  if (!alpha) return { score: scoreOneBackground(a, b, width, height, null), scoreBlack: null, scoreWhite: null };
  const black = scoreOneBackground(a, b, width, height, 0);
  const white = scoreOneBackground(a, b, width, height, 255);
  return { score: Math.min(black, white), scoreBlack: black, scoreWhite: white };
}

// What a score means, from libjxl's description of SSIMULACRA 2: 90
// visually lossless, 80 very high quality, 70 high quality (artifacts hard
// to notice without the original), 50 medium, 30 low.
export function ssimulacra2Band(score) {
  if (score === null || score === undefined) return null;
  if (score >= 90) return 'visually lossless';
  if (score >= 80) return 'very high quality';
  if (score >= 70) return 'high quality';
  if (score >= 50) return 'medium quality';
  if (score >= 30) return 'low quality';
  return 'very low quality';
}

// The score as shown: one decimal, 0 to 100. Scores below 0 (an inverted
// image scores about -680) show as 0.0; the raw value is in Advanced
// statistics. 100.0 only for identical pixels.
export function ssimulacra2Display(score, identical) {
  if (score === null || score === undefined) return null;
  if (!identical && score >= 99.95) return '>99.9';
  return Math.max(0, score).toFixed(1);
}
