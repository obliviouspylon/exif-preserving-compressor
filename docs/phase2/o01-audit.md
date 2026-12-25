# O01 audit: automatic acceptance, batch flow and the optimizer's building blocks

Date: 2026-12-19. Code audited: commit `dab849b` on `main`, the Phase 1 baseline (manual tests postponed, see `docs/phase1/v08-release.md`).

## Owner decisions this audit relies on

- 2026-12-19: the optimizer's minimum score is full-resolution SSIMULACRA 2. Presets: Conservative 90, Balanced 80, Space saving 70. The colour guard is mandatory (replaced by a colour shift limit on 2026-12-22, `docs/phase4/colour-shift.md`). SSIM is recorded but never qualifies a candidate.
- 2026-12-19: PNGs with 16-bit depth, a palette or transparency are skipped with a reason. No PNG decoder is added.
- 2026-12-18: a manual approval and Accept All Optimal wait for the full-resolution score.

## Existing automatic acceptance

`acceptAllRemainingOptimal` in `wizard.js` is the only automatic decision path.

- It runs on the pending files in queue order, one at a time, after a `confirm()` dialog.
- For each file it encodes at that file's current quality, `fileItem.quality`, which is 82 unless the user moved the slider. It never tries another quality.
- If the candidate is smaller than the original, it waits for the full-resolution score and accepts the candidate. Otherwise it accepts the original. The score is recorded as evidence and does not affect the choice.
- An image above the canvas limit keeps its original. Any other encode error stops the whole batch with an error toast.

The optimizer is a separate path. Accept All Optimal stays as it is, so the two remain distinguishable (spec 2.4). A recommendation is not a decision: the optimizer sets neither `fileItem.decision` nor `userSelected`.

## Building blocks the optimizer reuses

| Need | Existing code | Notes |
|---|---|---|
| Encode at a quality, metadata spliced back | `runWorkerTask('compress', { file, quality, originalSegments, type })` in `worker-client.js`, handled by `static/worker.js` | Returns the final Blob. Same path as manual encodes, so bytes match exactly. One shared worker; tasks can be cancelled by id |
| Original metadata | `fileItem.originalSegments`, `fileItem.pngInfo` from upload | `pngInfo` holds `bitDepth` and `colorType` only. Transparency is known only after decoding (`stats.hasAlpha`) |
| Score and statistics | `analysis-worker.js`, message `analyze` with `scope`, `previewEdge`, `stats` | `scope: 'preview'` scores on a downsample, `scope: 'full'` on the full arrays. `stats: true` always uses the full arrays and gives `meanAbsError`, `identical`, `hasAlpha` |
| Candidate identity | `ensureDigest(blob)` in `report.js` | SHA-256 of the final bytes, stored on the Blob |
| Canvas limit | `isTooLarge(fileItem)` in `canvas-limit.js` | The optimizer must refuse these files up front |

## Why the optimizer gets its own analysis worker

`analysis.js` schedules the comparison for the image on screen. Its queue keeps only the latest candidate per image and terminates a full pass when the user moves to another image. Optimizer trials would either be dropped by that rule or would delay the score the user is looking at.

O02 therefore starts a second instance of `analysis-worker.js` for the optimizer. The cost is a second decoded copy of the original while an optimization runs: 96 MB for a 24 MP photo. The worker caches one original and one candidate. Foreground priority beyond this separation, such as pausing the optimizer while the user drags the slider, is O05 work.

## Policy

`static/js/optimizer/policy.js` holds the versioned policy (`optimizer-policy-v1`, now `optimizer-policy-v2`):

- Presets, search modes with the spec 2.3 budgets, and the default policy.
- `validatePolicy`: finite values, score 0 to 100, savings share 0 to below 100%, non-negative bytes, whole-number quality range within 1 to 85, or 1 to 100 with "Allow quality > 85".
- `policyRevision`: a stable string of the decision fields. A threshold change gives a new revision, which invalidates recommendations made under the old one.
- `encoderIdentity`: the user-agent string, a cache key and audit field (spec 2.4).
- `pngSkipReason` and `qualifyTrial`: the rules each tested candidate must pass. Raw values, no rounding, no epsilon.

## Gaps found

- `pngInfo` does not record a `tRNS` chunk, so a PNG with transparency through `tRNS` is caught only after decoding. The O02 trial runner decodes every PNG once at setup, compares it with itself, and skips the file if `stats.hasAlpha` is set. No encode runs for it.
- The compression worker has no priority. An optimizer encode queued behind a manual encode waits for it, and the reverse. Encodes are short next to scoring (326 ms at 24 MP in Chromium), so O02 accepts this.
