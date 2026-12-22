// ---------------------------------
// CANDIDATE IDENTITY, DECISION EVIDENCE AND BATCH REPORT (spec 1.8)
// ---------------------------------
// Pure functions with no DOM access, so Node unit tests can import them.
//
// A candidate's identity is its generation number and the SHA-256 digest of
// its final, metadata-bearing bytes. When the user decides, the evidence
// for that decision is frozen on the file: which candidate, its bytes and
// the score it had. The batch report is built from that evidence.
import { ssimulacra2Display } from './ssimulacra2.js';
import { outputName, outputType, formatLabel } from './output-format.js';
import { encoderFor } from './jpeg/encoder.js';

export async function sha256Hex(blob) {
  if (!globalThis.crypto || !crypto.subtle) return null; // insecure context
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Computes the digest once per Blob and stores it on the Blob.
export async function ensureDigest(blob) {
  if (!blob) return null;
  if (blob.sha256 === undefined) blob.sha256 = await sha256Hex(blob);
  return blob.sha256;
}

// The analysis that belongs to the file's current candidate, or null.
export function currentAnalysis(fileItem) {
  const a = fileItem.analysis;
  const blob = fileItem.compressedBlob;
  if (!a || a.stale) return null;
  if (blob && a.key !== `${fileItem.id}:${blob.generation}`) return null;
  return a;
}

export function decisionEvidence(fileItem) {
  // M04: the original with metadata changes. Its picture data is identical,
  // so no similarity score applies.
  const only = fileItem.decision === 'accepted_metadata';
  const blob = only ? fileItem.metadataOnly?.blob : fileItem.compressedBlob;
  const a = only ? null : currentAnalysis(fileItem);
  const sc = a ? (a.full || a.preview) : null;
  const identical = !!(a && a.stats && a.stats.identical);
  let scoreStatus = 'none';
  if (only) scoreStatus = 'same-pixels';
  else if (fileItem.analysis && !a) scoreStatus = 'stale';
  else if (a) scoreStatus = a.status;
  return {
    decision: fileItem.decision,
    candidateGeneration: blob ? blob.generation ?? null : null,
    candidateSha256: blob ? blob.sha256 ?? null : null,
    candidateBytes: blob ? blob.size : null,
    scoreStatus,
    scoreReason: a ? a.reason : null,
    algorithm: sc ? sc.ssimulacra2.algorithm : null,
    scope: sc ? sc.scope : null,
    ssimulacra2: sc ? sc.ssimulacra2.score : null,
    ssimulacra2Display: sc ? ssimulacra2Display(sc.ssimulacra2.score, identical) : null,
    ssimRaw: sc ? sc.ssim.ssimRaw : null,
    exactPixelPct: a && a.stats ? a.stats.exactPixelPct : null,
    meanAbsError: a && a.stats ? a.stats.meanAbsError : null,
    maxError: a && a.stats ? a.stats.maxError : null,
    width: a ? a.width ?? null : null,
    height: a ? a.height ?? null : null,
    warnings: a ? [...(a.warnings || [])] : [],
    // Phase 2 O06: set when the candidate is the optimizer's verified file.
    // The optimizer puts this on the Blob it loads, so it describes these
    // exact bytes and no other candidate.
    optimizer: blob && blob.optimizer ? { ...blob.optimizer } : null,
    // The metadata fields written into these bytes and read back (M03, M04).
    metadataFields: blob && blob.metadata ? blob.metadata.fields.map(f => f.id) : [],
  };
}

// Phase 2 O06: the latest optimizer run for a file, whatever was decided.
function optimizerColumns(fileItem, e) {
  const opt = fileItem.optimizer;
  const r = opt && opt.result;
  const fromOptimizer = e.optimizer || null;
  return {
    optimizerStatus: r ? r.status : (opt ? opt.status : null),
    optimizerQuality: r && r.best ? r.best.quality : null,
    optimizerFullScore: r && r.best && r.best.full ? r.best.full.ssimulacra2 : null,
    optimizerComplete: r ? r.complete : null,
    optimizerTested: r ? r.testedSettings.join(' ') : null,
    optimizerFullyChecked: r ? r.fullyCheckedSettings.join(' ') : null,
    optimizerPolicy: r ? r.policyRevision : null,
    optimizerEncoder: r ? r.encoder : null,
    candidateFromOptimizer: !!fromOptimizer,
    candidateOptimizerRun: fromOptimizer ? fromOptimizer.runId : null,
  };
}

export const REPORT_COLUMNS = [
  'name', 'format', 'outputFormat', 'width', 'height', 'decision', 'originalBytes', 'finalBytes',
  'savedBytes', 'savedPct', 'candidateBytes', 'candidateGeneration', 'candidateSha256',
  'scoreStatus', 'algorithm', 'scope', 'ssimulacra2', 'ssimulacra2Display', 'ssimRaw', 'exactPixelPct',
  'meanAbsError', 'maxError', 'warnings',
  'optimizerStatus', 'optimizerQuality', 'optimizerFullScore', 'optimizerComplete',
  'optimizerTested', 'optimizerFullyChecked', 'optimizerPolicy', 'optimizerEncoder',
  'candidateFromOptimizer', 'candidateOptimizerRun',
  // Phase 3 A04: where the original came from. An Immich library often
  // holds several files with one name, so zipName says which entry is which.
  'zipName', 'source', 'immichAssetId', 'immichChecksum', 'originalSha1Verified', 'immichProtection',
  // Phase 4 M04: the metadata fields changed in the file kept.
  'metadataChanged',
  // The encoder of an accepted JPEG: 'browser' or 'mozjpeg'.
  'jpegEncoder',
];

// The names the ZIP uses: a repeated name gets _1, _2 and so on before the
// extension, in queue order. The worker receives these names unchanged.
// Callers pass outputName(file), so an accepted conversion has its new
// extension.
export function zipNames(names) {
  const seen = new Set();
  return names.map(original => {
    let name = original;
    const ext = name.split('.').pop().toLowerCase();
    const base = name.substring(0, name.lastIndexOf('.')) || name;
    for (let counter = 1; seen.has(name); counter++) name = `${base}_${counter}.${ext}`;
    seen.add(name);
    return name;
  });
}

// One row per file, with the ZIP entry name for each.
export function reportRows(files) {
  const names = zipNames(files.map(outputName));
  return files.map((f, i) => reportRow(f, names[i]));
}

export function reportRow(fileItem, zipName = null) {
  const e = fileItem.evidence || decisionEvidence(fileItem);
  const accepted = fileItem.decision === 'accepted_compressed';
  const only = fileItem.decision === 'accepted_metadata';
  const finalBytes = accepted ? (e.candidateBytes ?? fileItem.compressedSize)
    : only ? (e.candidateBytes ?? fileItem.size) : fileItem.size;
  const savedBytes = fileItem.size - finalBytes;
  return {
    name: fileItem.name,
    format: fileItem.type === 'image/png' ? 'PNG' : 'JPEG',
    // PL02: the format of the file kept. A conversion counts only when the
    // converted file was accepted.
    outputFormat: formatLabel(accepted ? outputType(fileItem) : fileItem.type),
    width: e.width ?? (fileItem.dimensions ? fileItem.dimensions.width : null),
    height: e.height ?? (fileItem.dimensions ? fileItem.dimensions.height : null),
    decision: fileItem.decision,
    originalBytes: fileItem.size,
    finalBytes,
    savedBytes,
    savedPct: fileItem.size > 0 ? (100 * savedBytes) / fileItem.size : null,
    candidateBytes: e.candidateBytes,
    candidateGeneration: e.candidateGeneration,
    candidateSha256: e.candidateSha256,
    scoreStatus: e.scoreStatus,
    algorithm: e.algorithm,
    scope: e.scope,
    ssimulacra2: e.ssimulacra2 ?? null,
    ssimulacra2Display: e.ssimulacra2Display ?? null,
    ssimRaw: e.ssimRaw,
    exactPixelPct: e.exactPixelPct,
    meanAbsError: e.meanAbsError,
    maxError: e.maxError,
    warnings: [e.scoreReason, ...e.warnings].filter(Boolean).join('; '),
    ...optimizerColumns(fileItem, e),
    ...sourceColumns(fileItem, zipName),
    metadataChanged: accepted || only ? (e.metadataFields || []).join(' ') : '',
    jpegEncoder: accepted && outputType(fileItem) === 'image/jpeg' ? encoderFor(fileItem) : '',
  };
}

function sourceColumns(fileItem, zipName) {
  const src = fileItem.source || { kind: 'local' };
  const immich = src.kind === 'immich';
  return {
    zipName,
    source: src.kind,
    immichAssetId: immich ? src.assetId : null,
    immichChecksum: immich ? src.checksum : null,
    originalSha1Verified: immich ? !!src.sha1Verified : null,
    immichProtection: immich ? (src.protection || []).join(' ') : null,
  };
}

// Totals come from sums of bytes, never from a mean of percentages. The
// SSIMULACRA 2 mean is a per-image mean over accepted candidates with a
// full-resolution score, and says so.
export function reportSummary(rows) {
  const totalOriginal = rows.reduce((s, r) => s + r.originalBytes, 0);
  const totalFinal = rows.reduce((s, r) => s + r.finalBytes, 0);
  const full = rows.filter(r => r.scope === 'full' && r.ssimulacra2 !== null);
  const accepted = rows.filter(r => r.decision === 'accepted_compressed');
  const acceptedFull = accepted.filter(r => r.scope === 'full' && r.ssimulacra2 !== null);
  return {
    files: rows.length,
    totalOriginal,
    totalFinal,
    savedBytes: totalOriginal - totalFinal,
    savedPct: totalOriginal > 0 ? (100 * (totalOriginal - totalFinal)) / totalOriginal : null,
    scoredFull: full.length,
    unscored: rows.length - full.length,
    acceptedCompressed: accepted.length,
    acceptedMetadata: rows.filter(r => r.decision === 'accepted_metadata').length,
    acceptedWithoutFullScore: accepted.length - acceptedFull.length,
    optimized: rows.filter(r => r.optimizerStatus && r.optimizerStatus !== 'optimizing').length,
    optimizerRecommended: rows.filter(r => r.optimizerStatus === 'recommended').length,
    acceptedFromOptimizer: accepted.filter(r => r.candidateFromOptimizer).length,
    meanScoreAccepted: acceptedFull.length
      ? acceptedFull.reduce((s, r) => s + r.ssimulacra2, 0) / acceptedFull.length
      : null,
  };
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? String(Math.round(v * 1e6) / 1e6) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows) {
  const lines = [REPORT_COLUMNS.join(',')];
  for (const r of rows) lines.push(REPORT_COLUMNS.map(c => csvCell(r[c])).join(','));
  return lines.join('\r\n') + '\r\n';
}
