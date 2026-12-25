# Phase 2 release notes: the per-image optimizer

Phase 2 adds an optimizer that finds the smallest JPEG quality whose full-resolution SSIMULACRA 2 score, colour error and savings meet a policy. It recommends; it never accepts. Everything runs in the browser, as in Phase 1.

## What shipped

| Ticket | Commit | What |
|---|---|---|
| O01 | `89e8521` | Versioned policy, presets and the audit of the existing automatic acceptance (`docs/phase2/o01-audit.md`) |
| O02 | `3845f12` | Trial runner on real encodes with metadata, format check, mandatory colour guard, PNG skip rules, bounded cache |
| O03 | `49657ab` | Calibrated binary search (Fast, Balanced), Thorough, budgets, outcomes and the running-time estimate (`docs/phase2/o03-search.md`) |
| O04 | `2db259b`, `9264978` | "Optimize this image" panel: settings, progress, cancel, result, tested-candidates table |
| O05 | `fd366ee` | "Optimize all pending": one image at a time, pause, skip, stop, foreground priority, queue states and summary |
| O06 | `abea7cf` | Measurements, the remaining spec 2.6 tests, optimizer evidence in the report, these notes |

## Rules the optimizer keeps

- A candidate qualifies only on its full-resolution SSIMULACRA 2 score, at full precision. The 1024 px preview only steers the search.
- The colour shift must be at most the policy's limit. Until 2026-12-22 this was a limit on the mean RGB error (`docs/phase4/colour-shift.md`). SSIM is recorded and never qualifies a candidate.
- Savings are counted on the final bytes after metadata is put back. Both floors, percent and bytes, apply, and the saving must be positive.
- The format check compares metadata segments (JPEG APP1 to APP15 and COM; PNG text, ICC, eXIf and pHYs chunks) between original and candidate.
- PNGs with partial transparency, 16-bit samples or a palette are skipped with the reason. Other PNGs get one lossless trial and need exact pixels.
- Fast and Balanced report "Best verified among tested candidates". Only Thorough can report a complete search.
- A recommendation loads the verified bytes into the viewer and moves the slider without a new encode. It never changes a decision. An image with an accepted compressed file keeps it until the user clicks "Load recommended candidate".
- Moving the slider cancels a running optimization of that image.

## Report

The CSV report has ten new columns: `optimizerStatus`, `optimizerQuality`, `optimizerFullScore`, `optimizerComplete`, `optimizerTested`, `optimizerFullyChecked`, `optimizerPolicy`, `optimizerEncoder`, `candidateFromOptimizer` and `candidateOptimizerRun`.

`candidateFromOptimizer` is true only when the accepted file is the exact file the optimizer verified. The optimizer labels the file it loads, and the decision evidence freezes that label. A file encoded again at the same quality, for example after "View", does not carry the label. The summary page shows "Accepted from optimizer recommendations" as a count of accepted compressed photos.

`optimizerEncoder` names the browser. Results from two browsers are not comparable: their JPEG encoders differ.

## Spec 2.6 test matrix

| Spec 2.6 test | Where |
|---|---|
| Synthetic deterministic encoder and metric fixtures | `tests/unit/optimizer-search.test.js`: threshold quality, exact previews, ties |
| Nonmonotonic quality, size and score | Same file: Thorough on a nonmonotonic encoder finds the true minimum and reports complete |
| Preview passes and full fails, and the converse | Same file: no preview-only acceptance; calibration and the last-chance check |
| Exact threshold and rounded display | `optimizer-policy.test.js` and `optimizer-search.test.js`: a score just below the minimum fails |
| No savings, larger outputs, already optimized JPEG | `optimizer-search.test.js`: original kept; no relaxation |
| Metadata changes final byte size | `tests/browser/optimizer.spec.js`: trial bytes equal a manual encode with metadata; a different metadata plan gives a new cache key and different bytes |
| PNG with alpha, unusual bit depth, invalid metadata | `optimizer.spec.js` and `optimizer-policy.test.js`: skipped with a reason before any encode |
| Hidden-sample PNG change | Covered by skipping: PNGs with partial transparency are never optimized, because a Canvas check cannot see the change |
| Colour shift that passes SSIM | `optimizer-policy.test.js`; `optimizer.spec.js` applies the guard to real trials |
| Same image in two browsers | `optimizer-policy.test.js`: the encoder identity carries the user agent and is part of the cache key |
| Cancel, slider change, navigation, late worker response | `optimizer.spec.js`: cancel, slider cancels, a run finishes into its own image after navigation |
| Batch queue, manual overrides, reviewed assets | `tests/unit/optimizer-batch.test.js` and `optimizer.spec.js`: decided images never queued, nothing accepted |
| Budget expiration, error, unavailable full metric | `optimizer-search.test.js`: budget exhausted, scoring failure makes Thorough incomplete |
| Large image, cache eviction, low-memory fallback | `optimizer.spec.js`: Thorough re-encodes an evicted winner and checks the bytes; the runner refuses images over the canvas limit |
| Static, offline, Docker | `tests/browser/release.spec.js` (static, offline). Docker is in the postponed manual checklist |
| Phase 3 mock adapter | Phase 3 work (ticket A01) |

## Measurements

`scripts/bench-optimizer.mjs` runs the optimizer itself (`controller.js`) with the default Balanced policy (SSIMULACRA 2 at least 80, saves at least 10%, quality 40 to 85, colour guard 2.0), starting at quality 82. It ran on an i7-1165G7 (8 threads, 31 GB, Windows 11) on 2026-12-19, in Chromium 161 and Firefox 162. Raw results: `.cache/bench/optimizer.json`, not committed.

| Image | MP | Mode | Chromium | Firefox | Outcome (both) | Encodes, full checks |
|---|---:|---|---:|---:|---|---|
| Sample photo | 2.5 | Fast | 3.6 s | 4.1 s | quality 76, score 82.6 | 5, 2 |
| Sample photo | 2.5 | Balanced | 4.3 s | 4.3 s | quality 74, score 81.2 | 7, 2 |
| Sample photo | 2.5 | Thorough | 35 s | 37 s | quality 75 (same bytes size as 74), complete | 46, 36 |
| Sample scaled up | 22.1 | Fast | 21 s | 22 s | quality 76 | 5, 2 |
| Sample scaled up | 22.1 | Balanced | 23 s | 33 s | quality 74 (Chromium), 76 (Firefox) | 7, 2 and 8, 3 |
| Test scene | 0.6 | Balanced | 1.1 s | 1.1 s | no qualifying result | 2, 2 |
| Test scene | 0.6 | Thorough | 12 s | 11 s | no qualifying result, complete | 46, 46 |
| Synthetic, noisy | 2.1 | Balanced | 2.6 s | 2.4 s | no qualifying result | 2, 2 |
| Synthetic, noisy | 2.1 | Thorough | 38 s | 39 s | no qualifying result, complete | 46, 46 |
| Synthetic, noisy | 12.2 | Balanced | 13 s | 11 s | no qualifying result | 2, 2 |
| Synthetic, noisy | 24 | Balanced | 21 s | 21 s | no qualifying result | 2, 2 |

What the numbers show:

- **Balanced on a 22 MP photo takes 23 to 33 s**, close to the spec's earlier estimate of 10 to 25 s. A 500-photo batch of that size would take about 3 to 5 hours.
- **Firefox 162 is as fast as Chromium.** The V08 rates had Firefox 3 to 4 times slower, so the UI overstated Firefox times by that factor. The estimate now uses Firefox rates within 10% of Chromium's. Chromium's measured times were within 20% of its shown range: Fast on the sample photo took 3.6 s against an estimate of 2 to 3 s.
- **The two browsers give the same pixels and different file sizes.** At each quality the scores match to two decimals, but Firefox files are about 50% larger: 60 KB against 40 KB for the sample at quality 74. The decoded pixels are the same and only the entropy coding differs. Firefox may not optimise its Huffman tables, but the benchmark cannot confirm that. Results from the two browsers must not be mixed, and they are not: the encoder identity is in every cache key and report row.
- **When nothing qualifies at the highest quality, Balanced stops after 2 full checks.** The noisy synthetic images score about 75 at quality 85, so their large runs are short. The scaled sample is the large-image case that takes the full search path.
- **Memory.** The main thread's peak JS heap in Chromium was 10 MB for the sample photo and 111 MB for the 24 MP synthetic image, mostly the original file and its decoded pixels. Worker memory is not visible to the page.

### Colour guard

The mean RGB error at each fully checked quality (from the same runs):

| Image | Quality 74 | Quality 82 | Quality 85 |
|---|---:|---:|---:|
| Sample photo | 0.97 | 0.92 | n/a |
| Sample scaled up, 22 MP | 0.63 | 0.54 | n/a |
| Test scene (fine checkerboard, stripes, grass noise) | 3.35 | 2.83 | 2.58 |
| Synthetic, noisy (per-pixel noise of ±12) | 5.77 | 5.38 | 4.80 |

On these images the 2.0 limit never rejected a candidate that the score accepted. Every image over 2.0 also failed the SSIMULACRA 2 minimum. The mean RGB error is a per-pixel average, though, so fine grain and texture raise it even without a colour shift. Real camera photos with sensor noise may fail the guard while scoring above 80. It was checked on the owner's photos on 2026-12-22, refused a good one, and was replaced by a limit on the colour shift (`docs/phase4/colour-shift.md`).

## Not done, and why

- **Docker, Safari, iOS and Edge: postponed.** On 2026-12-19 the owner postponed the Phase 2 manual tests with the Phase 1 ones and asked to continue. Until they run, Safari, iOS, Edge and Docker count as untested for the optimizer too. The Phase 2 additions to the Phase 1 checklist in `docs/phase1/v08-release.md`:
  - In Safari and on iOS, run "Optimize this image" on a phone photo. The panel reports a recommendation, no qualifying result, or a clear skip reason.
  - In Edge, run "Optimize all pending" on three photos, pause, resume and stop it.
  - In Docker, open the app and run one optimization.
  - Done 2026-12-22: the colour guard was checked on the owner's photos and replaced (`docs/phase4/colour-shift.md`).
- **Raw-sample PNG decoder.** Not added (owner decision 2026-12-19). Transparent, 16-bit and palette PNGs are skipped.
- **Memory of the workers.** Browsers do not report worker memory to the page. The benchmark records the main thread's peak JS heap in Chromium only. The trial cache holds at most 4 candidate files and 200 diagnostic rows per run, and the batch runs one image at a time.
- **No release tag yet.** As with Phase 1, a tag such as `phase2-baseline` waits until the owner has run the manual checks.
