// ---------------------------------
// OPTIMIZER POLICY (Phase 2, O01 and O02)
// ---------------------------------
// What the optimizer must achieve, as a versioned, validated object, and the
// pure rules that decide whether one tested candidate qualifies. No DOM, no
// workers: the unit tests import this file in Node.
//
// Owner decision 2026-12-19: the minimum score is full-resolution SSIMULACRA 2,
// not raw SSIM. SSIM is still recorded with each trial but never qualifies a
// candidate. The colour guard is mandatory.

export const POLICY_VERSION = 'optimizer-policy-v1';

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
  // Fast has 2 full checks, not the spec's 1: the first one calibrates the
  // preview score (search.js), the second checks the search's pick.
  fast: { label: 'Fast', maxEncodes: 5, maxFullChecks: 2 },
  balanced: { label: 'Balanced', maxEncodes: 8, maxFullChecks: 3 },
  thorough: { label: 'Thorough', maxEncodes: Infinity, maxFullChecks: Infinity },
};

export const QUALITY_LIMIT = 85;      // the app's default encoder cap
export const QUALITY_LIMIT_HIGH = 100; // with "Allow quality > 85"
export const PREVIEW_EDGE = 1024;      // spec 2.3: preview scores while searching

export const DEFAULT_POLICY = Object.freeze({
  preset: 'balanced',
  minScore: PRESETS.balanced.minScore,
  minSavedPct: PRESETS.balanced.minSavedPct,
  minSavedBytes: 0,
  minQuality: 40,
  maxQuality: 85,
  mode: 'balanced',
  maxMeanRgbError: 2.0, // colour guard, out of 255, on full-resolution pixels
  maxElapsedMs: 5 * 60 * 1000,
});

// A policy from a preset, with optional overrides.
export function policyFromPreset(preset, overrides = {}) {
  const p = PRESETS[preset];
  if (!p) throw new Error(`Unknown preset: ${preset}`);
  return { ...DEFAULT_POLICY, preset, minScore: p.minScore, minSavedPct: p.minSavedPct, ...overrides };
}

// Returns a list of problems; empty means valid. allowAbove85 mirrors the
// app's "Allow quality > 85" checkbox.
export function validatePolicy(policy, { allowAbove85 = false } = {}) {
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
  const cap = allowAbove85 ? QUALITY_LIMIT_HIGH : QUALITY_LIMIT;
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
  if (finite(policy.maxMeanRgbError, 'Colour guard') && policy.maxMeanRgbError < 0) {
    errors.push('Colour guard cannot be negative');
  }
  if (finite(policy.maxElapsedMs, 'Time limit') && policy.maxElapsedMs <= 0) {
    errors.push('Time limit must be positive');
  }
  return errors;
}

// A stable string for the policy's decision-relevant fields. Two policies
// with the same revision make the same decisions on the same trials.
export function policyRevision(policy) {
  const fields = ['minScore', 'minSavedPct', 'minSavedBytes', 'minQuality', 'maxQuality', 'mode', 'maxMeanRgbError'];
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

// Spec 2.2 and owner decision 2026-12-19: PNGs that Canvas cannot verify
// sample by sample are skipped. Header checks run before any encode; the
// transparency check needs the decoded pixels (stats.hasAlpha).
export function pngSkipReason(pngInfo, stats = null) {
  if (!pngInfo) return null;
  if (pngInfo.bitDepth === 16) return 'PNG with 16 bits per channel: Canvas reduces it to 8 bits, so a lossless result cannot be verified';
  if (pngInfo.colorType === 3) return 'Palette PNG: Canvas cannot verify a lossless result for it';
  if (stats && stats.hasAlpha) return 'PNG with transparency: Canvas changes colours under transparent pixels, so a lossless result cannot be verified';
  return null;
}

// Savings rule of spec 2.3, measured on the final, metadata-bearing bytes.
export function savings(originalBytes, finalBytes) {
  const savedBytes = originalBytes - finalBytes;
  return { savedBytes, savedPct: originalBytes > 0 ? (100 * savedBytes) / originalBytes : 0 };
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
//   ssimulacra2, meanRgbError, identical } }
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
    if (typeof full.meanRgbError !== 'number' || !Number.isFinite(full.meanRgbError)) {
      reasons.push('Colour guard could not be measured');
    } else if (full.meanRgbError > policy.maxMeanRgbError) {
      reasons.push(`Mean RGB error ${full.meanRgbError.toFixed(2)} exceeds the colour guard ${policy.maxMeanRgbError}`);
    }
  }
  return { qualified: reasons.length === 0, reasons };
}
