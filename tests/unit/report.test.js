// Candidate identity, decision evidence and the batch report (spec 1.8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sha256Hex, ensureDigest, decisionEvidence, reportRow, reportSummary, toCsv, REPORT_COLUMNS,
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
  assert.ok(line.startsWith('"a, ""b"".jpg",JPEG,40,30,accepted_original,1000,1000,0,0,'));
});
