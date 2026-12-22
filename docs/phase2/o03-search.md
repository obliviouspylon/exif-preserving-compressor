# O03 search: design notes and changes from spec 2.3

Date: 2026-12-19. Code: `static/js/optimizer/search.js` and `controller.js`.

Update 2026-12-22: Fast and Balanced no longer use preview scores. The search is described in `docs/phase4/search-by-curve.md`. The sections on preview calibration and the preview rates below are history.

## Preview calibration

Spec 2.3 steers the Balanced binary search on the preview score plus a fixed margin. On the app's sample photo (2000 × 1225), the 1024 px preview overestimates the full-resolution SSIMULACRA 2 score by about 7 points. Downsampling averages out JPEG blocking.

| Quality | Preview | Full |
|---|---|---|
| 63 | 82.1 | 74.75 |
| 65 | 83.1 | 76.06 |
| 74 | 87.2 | 81.23 |
| 82 | 89.0 | 83.71 |

With a fixed margin, the first version of the search spent its whole budget on qualities that previewed above 82 and failed in full. It reported "Budget exhausted, none verified" for a photo that qualifies at quality 74.

The search now calibrates per image:

1. It fully checks the user's current quality first. Its preview minus its full score is the offset. If it qualifies, it is also the fallback recommendation.
2. The binary search steers on the minimum plus the offset plus a 1-point margin.
3. Every later full check can raise the offset, never lower it.

On the sample photo, Balanced now recommends quality 74 with 7 encodes and 2 full checks. That is the same size as Thorough's smallest qualifying result.

## Fast budget

Fast has 2 full checks instead of the spec's 1. The first one calibrates and the second one checks the search's pick. With 1 full check, Fast could only ever recommend the current quality.

## Completeness and outcomes

- `recommended` with `complete: true` happens only in Thorough, when every legal quality was encoded and each was fully checked, rejected for size or saving, or size-pruned, with no scoring failure and no budget stop.
- `budget-exhausted` means a budget stopped the search before anything qualified. Untested qualities might have qualified.
- `no-qualifying-result` means the search ran to its end. In Balanced, the highest tested quality is always fully checked before this is reported.
- `cancelled` never carries a recommendation.

## Running-time estimate

`estimateSeconds` uses the V08 benchmark at 24 MP on an i7-1165G7: encode 0.014 s/MP, preview 0.055 s/MP, full check 0.44 s/MP in Chromium; 0.042, 0.24 and 1.7 s/MP in Firefox. Balanced on a 24 MP photo in Chromium comes to about 24 to 45 s, above the spec's earlier guess of 10 to 25 s. O06 measured whole optimizer runs: Firefox 162 is within 10% of Chromium, so the Firefox rates are now 0.016, 0.06 and 0.46 s/MP. See `docs/phase2/o06-release.md`.
