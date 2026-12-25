// The parts of the quality search that need no program: where to take
// samples, which quality value to try next, and when a result is worth
// keeping (spec, Phase 5 section 5.5, step 5).

export const DEFAULTS = Object.freeze({
  // The lowest SSIMULACRA 2 score of any sampled frame. From the owner's
  // blind test in VC01, where every visible loss scored below 58.
  limit: 60,
  // SVT-AV1 CRF: higher is smaller. 42 is the highest value VC01 tried.
  best: 18,
  smallest: 42,
  start: 30,
  // An output must be at least this much smaller than the original.
  minSaving: 0.1,
  minSavedBytes: 100_000,
});

const SEGMENT_SECONDS = 2.5;
// A score this close above the limit ends the search. One more step of CRF
// costs about 1.3 points.
const NEAR = 1.3;

// Windows to test. `looks` has one entry per keyframe: { time, dark, detail,
// motion }. A long video is tested where it is darkest, where it moves most
// and where it has the most detail.
export function pickSegments(duration, looks = []) {
  if (duration <= 6) return [{ start: 0, length: duration }];
  const count = duration <= 12 ? 2 : 3;
  const starts = [];
  const add = time => {
    const start = Math.min(Math.max(0, time - SEGMENT_SECONDS / 2), duration - SEGMENT_SECONDS);
    if (starts.length < count && starts.every(s => Math.abs(s - start) >= SEGMENT_SECONDS)) starts.push(start);
  };
  if (looks.length >= 3) for (const key of ['motion', 'dark', 'detail']) {
    // The next best keyframe stands in when the best one is already covered.
    const before = starts.length;
    for (const look of [...looks].sort((a, b) => b[key] - a[key])) if (starts.length === before) add(look.time);
  }
  // Too few keyframes, or a sample in the middle that leaves no room.
  if (starts.length < count) starts.splice(0, starts.length, ...Array.from({ length: count }, (_, k) => k * (duration - SEGMENT_SECONDS) / (count - 1)));
  return starts.sort((a, b) => a - b).map(start => ({ start, length: SEGMENT_SECONDS }));
}

// Frame numbers to score, in pairs of neighbours. SVT-AV1 gives every second
// frame less quality, so samples at an even distance can miss all of those.
export function sampleIndexes(frames, count) {
  if (frames <= count) return Array.from({ length: frames }, (_, k) => k);
  const pairs = Math.floor(count / 2);
  return Array.from({ length: pairs }, (_, k) => Math.floor((k + 0.5) * frames / pairs)).flatMap(n => (n + 1 < frames ? [n, n + 1] : [n - 1, n]));
}

// Finds the highest quality value whose score reaches the limit. measure(q)
// returns { score, ... }. Scores fall almost evenly with q, so each try is
// placed by interpolation. Returns { q, result, tried } with q null when even
// the best quality fails.
export async function searchQuality(measure, { limit, best, smallest, start }, maxTries = 7) {
  const tried = new Map();
  let pass = null;
  let fail = null;
  let q = start;
  while (tried.size < maxTries) {
    const result = await measure(q);
    tried.set(q, result);
    if (result.score >= limit) pass = { q, ...result };
    else fail = { q, ...result };
    if (pass && (pass.q === smallest || pass.score < limit + NEAR)) break;
    if (fail && fail.q === best) break;
    if (pass && fail && fail.q - pass.q <= 1) break;
    const slope = pass && fail ? (pass.score - fail.score) / (fail.q - pass.q) : 1.3;
    const from = pass ?? fail;
    const next = Math.floor(from.q + (from.score - limit) / Math.max(0.3, slope));
    const low = pass ? pass.q + 1 : best;
    const high = fail ? fail.q - 1 : smallest;
    q = Math.min(high, Math.max(low, next));
  }
  return { q: pass?.q ?? null, result: pass ? tried.get(pass.q) : null, tried };
}

// The value for the one retry after the whole video scored too low.
export function retryQuality(q, score, { limit, best }) {
  const next = Math.max(best, q - Math.max(2, Math.ceil((limit - score) / 1.2) + 1));
  return next < q ? next : null;
}

export function worthIt(originalBytes, newBytes, { minSaving, minSavedBytes }) {
  const saved = originalBytes - newBytes;
  return saved >= minSavedBytes && saved / originalBytes >= minSaving;
}
