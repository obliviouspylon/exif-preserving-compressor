# Optimizing several photos at once

Date: 2026-12-22. Code: `static/js/optimizer/batch.js`, `static/js/worker-client.js`, `static/js/optimizer/trials.js`.

"Optimize all pending" used to work on one photo at a time. It now runs several. Each optimization has its own compression worker and its own scoring worker, so the photos do not wait for each other, and the quality slider no longer waits behind the optimizer's encodes.

## Limits

- Half of the logical processor cores, at most 4 photos.
- 60 megapixels in progress together. A larger photo runs alone.
- One photo at a time when the browser reports less than 8 GB of memory. Only Chromium reports it.

The batch still pauses while the photo on screen is encoded or scored. "Skip image" cancels the photo the panel names, which is the one that has run longest. "Stop" cancels all of them.

## Measurements

Intel i7-1165G7, 4 cores and 8 threads. Balanced preset, the owner's photos of 9 to 12 megapixels. Memory is all processes of the browser.

Chromium, browser encoder, 12 photos, two runs each:

| Photos at once | Time | Highest memory |
|---:|---:|---:|
| 2 | 95 s and 99 s | 1.4 GB |
| 3 | 73 s and 74 s | 1.6 GB |
| 4 | 61 s and 59 s | 2.1 GB |

Six photos, one run each:

| Browser and encoder | One at a time | Three at once |
|---|---:|---:|
| Chromium, browser encoder | 88 s | 48 s |
| Chromium, MozJPEG | 125 s | 63 s |
| Firefox, browser encoder | 60 s | 33 s |

At the one-at-a-time rate, 12 photos would take about 176 s, so four at once is about 3 times as fast. Every run recommended the same quality for each photo.

## Not covered

- "Measure the library" still measures one photo at a time.
- A computer with more cores was not measured, so the limit stays at 4.
- The time in the warning before a Thorough batch still adds up single photos, so it is too high.
