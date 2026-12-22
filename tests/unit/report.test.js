// Candidate identity, decision evidence and the batch report (spec 1.8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sha256Hex, ensureDigest, decisionEvidence, reportRow, reportRows, reportSummary, toCsv, zipNames, REPORT_COLUMNS,
} from '../../static/js/report.js';

function blob(bytes, generation) {
  const b = new Blob([new Uint8Array(bytes)]);
  b.generation = generation;
  return b;
}

function file({ id = 1, size = 1000, decision = 'pending', candidate = null, analysis = null, type = 'image/jpeg' } = {}) {
  return {
    id, name: `f${id}.jpg`, type, size, decision, compressedBlob: candidate,
    compressedSize: candidate ? candidate.size : 0, analysis, dimensions: { width: 40, height: 30 },
  };
}

function analysis(key, { scope = 'full', score = 98, status = 'ready', stale = false } = {}) {
  const ssim = {
    scope, measuredWidth: 40, measuredHeight: 30,
    ssimulacra2: { algorithm: 'ssimulacra2-0.5.1', score, scoreBlack: null, scoreWhite: null },
    ssim: { algorithm: 'ssim-luma-v1', ssimRaw: 0.99, ssimBlack: null, ssimWhite: null },
  };
  return {
    key, stale, status, reason: null, width: 40, height: 30, warnings: [],
    stats: { exactPixelPct: 12.5, meanAbsError: 1.5, maxError: 20, identical: false },
    full: scope === 'full' ? ssim : null, preview: scope === 'preview' ? ssim : null,
  };
}

test('SHA-256 of the final bytes, computed once per Blob', async () => {
  const b = blob([97, 98, 99], 1); // "abc"
  assert.equal(await sha256Hex(b), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  b.sha256 = 'cached';
  assert.equal(await ensureDigest(b), 'cached');
});

test('evidence records the candidate and the score it had', () => {
  const c = blob(new Array(600).fill(1), 3);
  c.sha256 = 'abc123';
  const f = file({ decision: 'accepted_compressed', candidate: c, analysis: analysis('1:3') });
  const e = decisionEvidence(f);
  assert.equal(e.candidateGeneration, 3);
  assert.equal(e.candidateSha256, 'abc123');
  assert.equal(e.candidateBytes, 600);
  assert.equal(e.scoreStatus, 'ready');
  assert.equal(e.scope, 'full');
  assert.equal(e.algorithm, 'ssimulacra2-0.5.1');
  assert.equal(e.ssimulacra2Display, '98.0');
  assert.equal(e.ssimRaw, 0.99);
});

test('an original with metadata changes reports its own bytes, its fields and no score', () => {
  const f = file({ decision: 'accepted_metadata', candidate: blob(new Array(600).fill(1), 3), analysis: analysis('1:3') });
  const only = blob(new Array(1040).fill(2));
  only.sha256 = 'meta';
  only.metadata = { fields: [{ id: 'date' }, { id: 'gps' }] };
  f.metadataOnly = { blob: only };
  const row = reportRow(f);
  assert.equal(row.finalBytes, 1040);
  assert.equal(row.savedBytes, -40);
  assert.equal(row.candidateSha256, 'meta');
  assert.equal(row.scoreStatus, 'same-pixels');
  assert.equal(row.ssimulacra2, null);
  assert.equal(row.metadataChanged, 'date gps');
  const summary = reportSummary([row]);
  assert.deepEqual([summary.acceptedCompressed, summary.acceptedMetadata], [0, 1]);
});

test('an analysis of an older candidate is not used as evidence', () => {
  const c = blob([1, 2, 3], 4);
  const f = file({ decision: 'accepted_compressed', candidate: c, analysis: analysis('1:3') });
  const e = decisionEvidence(f);
  assert.equal(e.scoreStatus, 'stale');
  assert.equal(e.ssimulacra2, null);
  const stale = file({ candidate: c, analysis: analysis('1:4', { stale: true }) });
  assert.equal(decisionEvidence(stale).ssimulacra2, null);
});

test('summary: bytes from sums, per-image SSIMULACRA 2 mean over full scores only, unscored counted', () => {
  const rows = [
    reportRow({ ...file({ id: 1, size: 1000, decision: 'accepted_compressed', candidate: blob(new Array(500).fill(0), 1), analysis: analysis('1:1', { score: 80 }) }) }),
    reportRow({ ...file({ id: 2, size: 3000, decision: 'accepted_compressed', candidate: blob(new Array(2700).fill(0), 1), analysis: analysis('2:1', { score: 91 }) }) }),
    reportRow({ ...file({ id: 3, size: 100, decision: 'accepted_compressed', candidate: blob(new Array(50).fill(0), 1), analysis: analysis('3:1', { scope: 'preview', status: 'scoring' }) }) }),
    reportRow(file({ id: 4, size: 400, decision: 'accepted_original' })),
  ];
  const s = reportSummary(rows);
  assert.equal(s.totalOriginal, 4500);
  assert.equal(s.totalFinal, 500 + 2700 + 50 + 400);
  // 850 / 4500, not the mean of 50%, 10%, 50% and 0%.
  assert.ok(Math.abs(s.savedPct - (100 * 850) / 4500) < 1e-9);
  assert.equal(s.scoredFull, 2);
  assert.equal(s.unscored, 2);
  assert.equal(s.acceptedWithoutFullScore, 1);
  assert.ok(Math.abs(s.meanScoreAccepted - 85.5) < 1e-12);
});

test('CSV has every column and quotes cells that need it', () => {
  const f = file({ decision: 'accepted_original' });
  f.name = 'a, "b".jpg';
  const csv = toCsv([reportRow(f)]);
  const [header, line] = csv.trim().split('\r\n');
  assert.equal(header, REPORT_COLUMNS.join(','));
  assert.ok(line.startsWith('"a, ""b"".jpg",JPEG,JPEG,40,30,accepted_original,1000,1000,0,0,'));
});

// Phase 2 O06: optimizer evidence in the report.
test('the report says whether the accepted bytes are the optimizer recommendation', () => {
  const rec = blob([1, 2, 3], 4);
  rec.optimizer = { runId: 7, quality: 74, candidateIdentity: 'abc', fullScore: 81.2, policyRevision: 'p1', encoder: 'enc', complete: false };
  const result = {
    status: 'recommended', complete: false, policyRevision: 'p1', encoder: 'enc',
    testedSettings: [82, 85, 74], fullyCheckedSettings: [82, 74],
    best: { quality: 74, full: { ssimulacra2: 81.2 } },
  };
  const f = file({ decision: 'accepted_compressed', candidate: rec, analysis: analysis('1:4') });
  f.optimizer = { status: 'recommended', result };
  f.evidence = decisionEvidence(f);
  const row = reportRow(f);
  assert.equal(row.optimizerStatus, 'recommended');
  assert.equal(row.optimizerQuality, 74);
  assert.equal(row.optimizerFullScore, 81.2);
  assert.equal(row.optimizerTested, '82 85 74');
  assert.equal(row.optimizerFullyChecked, '82 74');
  assert.equal(row.optimizerComplete, false);
  assert.equal(row.candidateFromOptimizer, true);
  assert.equal(row.candidateOptimizerRun, 7);

  // Same image, but the user then moved the slider and accepted other bytes.
  const manual = blob([9, 9], 5);
  const g = file({ decision: 'accepted_compressed', candidate: manual, analysis: analysis('1:5') });
  g.optimizer = { status: 'recommended', result };
  g.evidence = decisionEvidence(g);
  assert.equal(reportRow(g).candidateFromOptimizer, false);
  assert.equal(reportRow(g).optimizerQuality, 74);

  // Never optimized: empty optimizer columns.
  const h = file({ id: 2 });
  const plain = reportRow(h);
  assert.equal(plain.optimizerStatus, null);
  assert.equal(plain.candidateFromOptimizer, false);

  const s = reportSummary([row, reportRow(g), plain]);
  assert.equal(s.optimized, 2);
  assert.equal(s.optimizerRecommended, 2);
  assert.equal(s.acceptedFromOptimizer, 1);
  const csv = toCsv([row]);
  assert.match(csv.split('\r\n')[0], /optimizerStatus,.*candidateOptimizerRun,zipName,/);
});

test('the frozen evidence keeps the optimizer label even if the Blob changes later', () => {
  const rec = blob([1, 2], 3);
  rec.optimizer = { runId: 1, quality: 70 };
  const f = file({ decision: 'accepted_compressed', candidate: rec });
  f.evidence = decisionEvidence(f);
  rec.optimizer.quality = 99;
  assert.equal(f.evidence.optimizer.quality, 70);
});

test('Immich source columns, and ZIP names for repeated file names (A04)', () => {
  assert.deepEqual(zipNames(['a.jpg', 'a.jpg', 'b.PNG', 'a.jpg', 'b.PNG']), ['a.jpg', 'a_1.jpg', 'b.PNG', 'a_2.jpg', 'b_1.png']);
  const local = file({ id: 1 });
  const fromImmich = {
    ...file({ id: 2 }), name: 'f1.jpg',
    source: { kind: 'immich', assetId: 'a0000000-0000-4000-8000-000000000001', checksum: 'abc=', sha1Verified: true, protection: ['edited', 'stack'] },
  };
  const [r1, r2] = reportRows([local, fromImmich]);
  assert.equal(r1.source, 'local');
  assert.equal(r1.immichAssetId, null);
  assert.equal(r1.originalSha1Verified, null);
  assert.equal(r1.zipName, 'f1.jpg');
  assert.equal(r2.source, 'immich');
  assert.equal(r2.zipName, 'f1_1.jpg');
  assert.equal(r2.immichAssetId, 'a0000000-0000-4000-8000-000000000001');
  assert.equal(r2.immichChecksum, 'abc=');
  assert.equal(r2.originalSha1Verified, true);
  assert.equal(r2.immichProtection, 'edited stack');
  assert.equal(reportRow(local).zipName, null);
  const csv = toCsv([r2]).split('\r\n')[1];
  assert.match(csv, /,f1_1\.jpg,immich,a0000000-0000-4000-8000-000000000001,abc=,true,edited stack,,$/);
});

test('PL02: an accepted conversion has the new extension and output format; a kept original does not', () => {
  const converted = {
    ...file({ id: 1, type: 'image/png', decision: 'accepted_compressed', candidate: blob([1, 2, 3], 1) }),
    name: 'shot.png', convert: { target: 'image/jpeg', background: null },
  };
  const kept = { ...file({ id: 2, type: 'image/png', decision: 'accepted_original' }), name: 'other.png', convert: { target: 'image/webp', background: null } };
  const plain = { ...file({ id: 3, type: 'image/png', decision: 'accepted_original' }), name: 'shot.png' };
  const rows = reportRows([converted, kept, plain]);
  assert.deepEqual(rows.map(r => [r.zipName, r.format, r.outputFormat]), [
    ['shot.jpg', 'PNG', 'JPEG'],
    ['other.png', 'PNG', 'PNG'],
    ['shot.png', 'PNG', 'PNG'],
  ]);
});
