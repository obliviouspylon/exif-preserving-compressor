# Optimizer search on the typical score curve

Date: 2026-12-22. Code: `static/js/optimizer/search.js`. It replaces the preview search described in `docs/phase2/o03-search.md` for the Fast and Balanced modes. Thorough is unchanged.

## The problem

The old search steered on the SSIMULACRA 2 score of a 1024 px copy. That score is too high, and how much too high depends on the quality. On the full-size photos it read 9 to 14 points above the full score at quality 85 and 24 to 30 points above it at quality 40. The search measured the difference once at quality 82 and used it everywhere. For "Space saving" it therefore spent its encodes on qualities near 45, which failed the full check, and fell back to quality 82.

## The method

The full score falls along nearly the same curve on every photo. `TYPICAL` holds that curve: averages over nine pictures at 15 sizes, for the score and for the colour shift.

1. Encode and fully check the current quality.
2. Move the curve to pass through the full checks made so far. Pick the lowest quality that should meet both limits.
3. Encode and fully check it, then repeat within the same budgets: 3 full checks in Balanced, 2 in Fast.

The last allowed check aims 0.5 points above the minimum, 1 point when the result in hand is more than 5 qualities higher, and 1.5 points when there is no result yet. The curve only decides what to test. Every recommendation still passes the full check, so a photo that does not follow the curve costs file size and nothing else.

## Simulation on measured curves

Size, full score and colour shift were measured at 16 qualities on seven of the owner's photos, seven small copies, the sample photo and the test scene. Values between them are interpolated. The table shows how much larger the recommended file is than the smallest one that qualifies.

| Mode and minimum score | Old search, average | New search, average | Old, worst | New, worst |
|---|---:|---:|---:|---:|
| Balanced mode, 80 | 5.5% | 0.5% | 22.6% | 4.0% |
| Balanced mode, 75 | 20.7% | 3.1% | 49.1% | 15.8% |
| Balanced mode, 70 | 35.1% | 3.1% | 70.6% | 15.8% |
| Fast mode, 80 | 5.9% | 6.5% | 14.1% | 14.4% |
| Fast mode, 75 | 18.8% | 7.2% | 49.1% | 22.2% |
| Fast mode, 70 | 48.7% | 14.2% | 113.2% | 69.3% |

The new search was simulated with a curve that includes these pictures. A prototype whose curve left out the tested picture averaged 0.3% to 3.7% in Balanced mode. The estimated time per photo falls by 21% to 31%, because there are no preview scores.

## Results on the photos

"Space saving" preset, storage saved in Chromium:

| Photo | Old search | New search |
|---|---:|---:|
| 2024-05-19 | 57% | 70% |
| 2025-11-17 | 59% | 64% |
| 2025-11-24, 15:59 | 62% | 77% |
| 2025-11-24, 16:57 | 64% | 76% |
| 2026-10-24 | 61% | 76% |
| DSCF1810 | 84% | 90% |
| Phone photo | 51% | 67% |

Balanced improves by 1 to 4 points on six of the seven and gives a file 2 points larger on 2025-11-24, 15:59: the old search found quality 81 there.

## Limits

- The curve comes from one person's photos and one browser's encoder. Firefox gave results in the same range.
- An encoder with another quality scale needs its own curve. MozJPEG has one, see `docs/phase4/mozjpeg.md`.
