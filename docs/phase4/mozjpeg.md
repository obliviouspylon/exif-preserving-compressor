# MozJPEG as an optional encoder

Date: 2026-12-22. Code: `static/js/jpeg/encoder.js`, `static/js/encoder-ui.js`, `encodeJpeg` in `static/worker.js`. Encoder files and licences: `static/vendor/mozjpeg/README.md`.

## What it does

"Use MozJPEG" is a checkbox under the quality slider, off by default. It applies to the photo on screen and to every undecided photo, and new photos start with it. A photo accepted earlier keeps its file and its encoder. The browser remembers the choice.

Only the pixel encoding changes. The worker puts back the metadata, colour profile, gain map and trailing data with the same code for both encoders. MozJPEG also encodes a PNG converted to JPEG. Turned thumbnails and turned gain maps still use the browser's encoder. The Immich library measurement has its own "Use MozJPEG" checkbox, which starts from the app's setting.

The CSV report has a `jpegEncoder` column, and the optimizer's trial cache keeps the two encoders apart.

## Size and time

Seven of the owner's photos, whole files, MozJPEG against Chrome's encoder at an equal full-resolution SSIMULACRA 2 score:

| Score | Smaller per photo | Smaller in total |
|---:|---:|---:|
| 80 | 13% to 21% | 17.2% |
| 70 | 16% to 26% | 19.2% |

Encoding a 12-megapixel photo takes 1.24 s in Chrome instead of 0.065 s, and 1.5 s in Firefox instead of 0.08 s.

## Settings

The encoder runs with its own defaults, except that colour detail is always stored at half width and height (4:2:0). By default it changes the colour detail at quality 80 and 90, and that made photos larger at an equal score. One test picture, a small copy of the Hubble photo, could not reach score 80 with 4:2:0.

## Quality limit

MozJPEG's quality numbers mean something else: it needs about 3 more for the same score. With the usual limit of 85, "Balanced" found no result on four of the seven photos, because they need 86 to 89 to score 80. MozJPEG therefore has its own limit of 90, for the slider and for the optimizer. Each encoder keeps its own "Highest JPEG quality".

## Search curve

`TYPICAL_MOZJPEG` in `static/js/optimizer/search.js` is measured the same way as the browser curve (`docs/phase4/search-by-curve.md`), on 15 pictures. In a simulation on the measured curves, with a curve that leaves out the tested photo, every search that could find a result found one. The table shows how much larger the recommended file is than the smallest one that qualifies.

| Minimum score | Balanced mode, average | Worst | Fast mode, average | Worst |
|---:|---:|---:|---:|---:|
| 80 | 1.3% | 11.3% | 12.2% | 25.7% |
| 75 | 1.7% | 9.8% | 4.8% | 19.5% |
| 70 | 2.6% | 11.4% | 6.8% | 27.6% |

## Results on the photos

Storage saved by the optimizer's recommendation in Chromium. Firefox was within 3 points of these with MozJPEG.

| Photo | Balanced, browser | Balanced, MozJPEG | Space saving, browser | Space saving, MozJPEG |
|---|---:|---:|---:|---:|
| 2024-05-19 | 61% | 67% | 70% | 77% |
| 2025-11-17 | 46% | 51% | 64% | 70% |
| 2025-11-24, 15:59 | 62% | 69% | 77% | 82% |
| 2025-11-24, 16:57 | 61% | 67% | 76% | 82% |
| 2026-10-24 | 59% | 62% | 76% | 81% |
| DSCF1810 | 85% | 88% | 90% | 92% |
| Phone photo | 47% | 53% | 67% | 72% |

## Limits

- The measurements come from one person's photos.
- Other JPEG files, such as a photo already compressed hard, were not measured.
