# Colour shift limit

Owner decision 2026-12-22: the optimizer's colour limit measures the shift of 32 × 32 pixel blocks instead of the mean error of single pixels. The default limit is 0.5 out of 255. It replaces the 2.0 limit on the mean RGB error that `docs/phase2/o06-release.md` left open until it had been checked on real photos.

## Why the old limit was wrong

The mean RGB error averages the difference of every pixel. Compression smooths sensor grain and fine texture, and that counted as a colour change. The old limit was checked on seven camera photos in Chromium: six phone photos of 9 and 12 megapixels and one 26 megapixel camera photo.

- It refused a phone photo at quality 85 with a mean RGB error of 2.42. The SSIMULACRA 2 score was 81.5 and no channel had moved by more than 0.01 on average.
- It let real faults through. Red raised by 3 passed on five of the seven photos, and a lost colour profile passed on one.

## What is measured

`colourShift` in `static/js/metrics.js` sums the signed difference of each channel over a block, takes the absolute value, and averages over all blocks. Grain cancels out inside a block. A tint, a lost profile or faded colours do not. Blocks cut off by the right or bottom edge count by their area. With transparency, the larger of the results over black and over white is used.

| Average difference, out of 255 | Mean RGB error | Colour shift |
|---|---:|---:|
| Canvas JPEG, quality 75 to 85 | 1.20 to 2.93 | 0.09 to 0.35 |
| Quality 85 with a deliberate fault | 1.54 to 8.10 | 0.71 to 8.00 |

The faults were: red raised by 2 and by 3, red raised by 3 with blue lowered by 3, brightness raised by 2%, saturation lowered by 10%, and the colour profile removed on the five photos that have one.

At 12 megapixels the check takes about 50 to 60 ms in Node.

## Results with the new limit

- Balanced recommends a file for all seven photos in Chromium and Firefox. The savings are 44% to 84%.
- Conservative recommends nothing for any of them. Their scores at quality 85 are 81 to 84, below its minimum of 90. The colour limit plays no part.
- On the full-size photos, the limit refused only candidates that also scored below 70, the lowest preset minimum.
- On small copies, with a longest side of 160 or 640 pixels, it refused some candidates that scored 70 to 72, with a shift of 0.54 to 0.58. "Space saving" can therefore pick a higher quality for thumbnails than the score alone would allow.

## Settings and records

- The policy field is `maxColourShift` and the policy version is `optimizer-policy-v2`. A limit saved for the old check is dropped, because it was on another scale. The other saved settings are kept.
- The candidate table shows the colour shift. Advanced statistics show both values. The mean RGB error is still recorded with each trial and no longer decides anything.
