// ---------------------------------
// OPTIMIZER POLICY (Phase 2, O01 and O02)
// ---------------------------------
// What the optimizer must achieve, as a versioned, validated object, and the
// pure rules that decide whether one tested candidate qualifies. No DOM, no
// workers: the unit tests import this file in Node.
//
// Owner decision 2026-12-19: the minimum score is full-resolution SSIMULACRA 2,
// not raw SSIM. SSIM is still recorded with each trial but never qualifies a
// candidate. The colour shift limit is mandatory.
//
// Owner decision 2026-12-22 (v2): the limit applies to the colour shift over
// 32 x 32 pixel blocks, not to the mean RGB error of single pixels, which
// refused good photos for lost grain (docs/phase4/colour-shift.md).

export const POLICY_VERSION = 'optimizer-policy-v2';

// The error message every optimizer step throws after a cancel.
export const CANCELLED = 'Optimization cancelled';

// Thresholds, not encoder qualities. They match the SSIMULACRA 2 bands.
export const PRESETS = {
  conservative: { label: 'Conservative', minScore: 90, minSavedPct: 5 },
  balanced: { label: 'Balanced', minScore: 80, minSavedPct: 10 },
  spaceSaving: { label: 'Space saving', minScore: 70, minSavedPct: 15 },
};

// Spec 2.3 budgets. Thorough covers every legal quality.
export const MODES = {
  // Fast has 2 full checks, not the spec's 1: the first one places
  // this image on the typical curve (search.js), the second checks the pick.
  fast: { label: 'Fast', maxEncodes: 5, maxFullChecks: 2 },
  balanced: { label: 'Balanced', maxEncodes: 8, maxFullChecks: 3 },
  thorough: { label: 'Thorough', maxEncodes: Infinity, maxFullChecks: Infinity },
};

export const QUALITY_LIMIT = 85;      // the browser encoder's cap; the others are in jpeg/encoder.js
export const QUALITY_LIMIT_HIGH = 100; // with "Allow quality above"

export const DEFAULT_POLICY = Object.freeze({
  preset: 'balanced',
  minScore: PRESETS.balanced.minScore,
  minSavedPct: PRESETS.balanced.minSavedPct,
  minSavedBytes: 0,
  minQuality: 40,
  maxQuality: 85,
  maxQualityMozjpeg: 90, // MozJPEG's own limit; policyForEncoder puts it in maxQuality
  maxQualityWebp: 95, // the same for WebP
  mode: 'balanced',
  maxColourShift: 0.5, // out of 255, metrics.js colourShift on full-resolution pixels
  maxElapsedMs: 5 * 60 * 1000,
});

// A policy from a preset, with optional overrides.
export function policyFromPreset(preset, overrides = {}) {
  const p = PRESETS[preset];
  if (!p) throw new Error(`Unknown preset: ${preset}`);
  return { ...DEFAULT_POLICY, preset, minScore: p.minScore, minSavedPct: p.minSavedPct, ...overrides };
}

// Where the settings keep each encoder's highest quality.
export const MAX_QUALITY_FIELD = { browser: 'maxQuality', mozjpeg: 'maxQualityMozjpeg', webp: 'maxQualityWebp' };

// The policy a photo is judged by: maxQuality is the limit of its encoder.
export function policyForEncoder(policy, encoder) {
  return encoder === 'browser' ? policy : { ...policy, maxQuality: policy[MAX_QUALITY_FIELD[encoder]] };
}

// Returns a list of problems; empty means valid. limit is the encoder's cap,
// and allowAbove85 mirrors the checkbox that lifts it.
export function validatePolicy(policy, { allowAbove85 = false, limit = QUALITY_LIMIT } = {}) {
  const errors = [];
  const finite = (v, name) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      errors.push(`${name} must be a number`);
      return false;
    }
    return true;
  };
  if (finite(policy.minScore, 'Minimum SSIMULACRA 2 score') && (policy.minScore < 0 || policy.minScore > 100)) {
    errors.push('Minimum SSIMULACRA 2 score must be between 0 and 100');
  }
  if (finite(policy.minSavedPct, 'Minimum storage reduction') && (policy.minSavedPct < 0 || policy.minSavedPct >= 100)) {
    errors.push('Minimum storage reduction must be at least 0% and below 100%');
  }
  if (finite(policy.minSavedBytes, 'Minimum bytes saved') && policy.minSavedBytes < 0) {
    errors.push('Minimum bytes saved cannot be negative');
  }
  const cap = allowAbove85 ? QUALITY_LIMIT_HIGH : limit;
  const minOk = finite(policy.minQuality, 'Lowest quality');
  const maxOk = finite(policy.maxQuality, 'Highest quality');
  if (minOk && maxOk) {
    if (!Number.isInteger(policy.minQuality) || !Number.isInteger(policy.maxQuality)) {
      errors.push('Quality limits must be whole numbers');
    } else if (policy.minQuality < 1 || policy.maxQuality > cap || policy.minQuality > policy.maxQuality) {
      errors.push(`Quality range must lie within 1 to ${cap}, lowest first`);
    }
  }
  if (!MODES[policy.mode]) errors.push(`Unknown search mode: ${policy.mode}`);
  if (finite(policy.maxColourShift, 'Colour shift limit') && policy.maxColourShift < 0) {
    errors.push('Colour shift limit cannot be negative');
  }
  if (finite(policy.maxElapsedMs, 'Time limit') && policy.maxElapsedMs <= 0) {
    errors.push('Time limit must be positive');
  }
  return errors;
}

// A stable string for the policy's decision-relevant fields. Two policies
// with the same revision make the same decisions on the same trials.
export function policyRevision(policy) {
  const fields = ['minScore', 'minSavedPct', 'minSavedBytes', 'minQuality', 'maxQuality', 'mode', 'maxColourShift'];
  return `${POLICY_VERSION}:${fields.map(f => `${f}=${policy[f]}`).join(';')}`;
}

// Spec 2.4: JavaScript cannot read which JPEG encoder the browser uses, so
// the user-agent string stands in for it. A cache key and an audit field,
// not proof of the encoder.
export function encoderIdentity(nav = globalThis.navigator) {
  const ua = nav && nav.userAgent ? nav.userAgent : 'unknown';
  const brands = nav && nav.userAgentData && nav.userAgentData.brands
    ? nav.userAgentData.brands.map(b => `${b.brand}/${b.version}`).join(',')
    : '';
  return `canvas-convertToBlob|${ua}${brands ? `|${brands}` : ''}`;
}

// PNGs go through oxipng on their original bytes, which keeps 16-bit
// samples, palettes and transparency, and the worker checks every sample.
// Only an animated PNG is skipped before any encode: re-encoding keeps one
// frame. The worker refuses a few more cases with its own reason
// (js/png/lossless.js).
export function pngSkipReason(pngInfo) {
  if (pngInfo && pngInfo.animated) return 'Animated PNG: re-encoding would keep only the first frame, so the file is left as it is';
  return null;
}

// Savings rule of spec 2.3, measured on the final, metadata-bearing bytes.
export function savings(originalBytes, finalBytes) {
  const savedBytes = originalBytes - finalBytes;
  return { savedBytes, savedPct: originalBytes > 0 ? (100 * savedBytes) / originalBytes : 0 };
}

// The largest file that saves enough.
export function savingsLimit(originalBytes, policy) {
  return Math.min(originalBytes - 1, originalBytes - policy.minSavedBytes, originalBytes * (1 - policy.minSavedPct / 100));
}

export function savingsFailure(originalBytes, finalBytes, policy) {
  const { savedBytes, savedPct } = savings(originalBytes, finalBytes);
  if (savedBytes <= 0) return 'Not smaller than the original';
  if (savedBytes < policy.minSavedBytes) return `Saves ${savedBytes} bytes, below the ${policy.minSavedBytes}-byte minimum`;
  if (savedPct < policy.minSavedPct) return `Saves ${savedPct.toFixed(1)}%, below the ${policy.minSavedPct}% minimum`;
  return null;
}

// Does one fully checked trial qualify? Uses raw values, never rounded
// display values, and no epsilon: a score just below the minimum fails.
// trial: { type, originalBytes, finalBytes, formatOk, full: { scope,
//   ssimulacra2, colourShift, identical } }
export function qualifyTrial(trial, policy) {
  const reasons = [];
  if (!trial.formatOk) reasons.push('Output format, size or metadata check failed');
  const saving = savingsFailure(trial.originalBytes, trial.finalBytes, policy);
  if (saving) reasons.push(saving);
  const full = trial.full;
  if (!full || full.scope !== 'full') {
    reasons.push('No full-resolution score');
  } else if (trial.type === 'image/png') {
    // PNG output is lossless: it qualifies only if every decoded pixel matches.
    if (!full.identical) reasons.push('PNG output does not match the original pixel for pixel');
  } else {
    if (typeof full.ssimulacra2 !== 'number' || !Number.isFinite(full.ssimulacra2)) {
      reasons.push('SSIMULACRA 2 score unavailable');
    } else if (full.ssimulacra2 < policy.minScore) {
      reasons.push(`SSIMULACRA 2 ${full.ssimulacra2.toFixed(2)} is below the minimum ${policy.minScore}`);
    }
    if (typeof full.colourShift !== 'number' || !Number.isFinite(full.colourShift)) {
      reasons.push('Colour shift could not be measured');
    } else if (full.colourShift > policy.maxColourShift) {
      reasons.push(`Colour shift ${full.colourShift.toFixed(2)} is above the limit ${policy.maxColourShift}`);
    }
  }
  return { qualified: reasons.length === 0, reasons };
}
