# WebP files

Built 2026-12-24. Tested in Chromium and Firefox and against the mock Immich server. It also passed by hand on a real Immich server with a test user (2026-12-25).

The compressor opens WebP files from the computer and from Immich, and writes them as WebP. The browser's own encoder does this. A browser that cannot write WebP, such as Safari, says so and keeps the original.

## What stays the same

The browser encodes only the picture. The app copies every other block of the original into the new file byte for byte: the ICC profile, EXIF, XMP, unknown blocks and any data after the end. It then reads the new file back and compares each block and the size in pixels. The optimizer and the Immich upload do this check again.

The picture is decoded without its EXIF block, so no browser can turn it. The orientation tag stays as it was.

## Quality

WebP uses the same score limits and the same search as JPEG. Its quality numbers mean something else: seven of the owner's photos reach a score of 80 at quality 83 to 93, depending on the photo and its size, and a detailed test picture at 93. The limit is therefore 95 without "Allow quality above", for the slider and for the optimizer. This also applies to a PNG converted to WebP.

`TYPICAL_WEBP` in `static/js/optimizer/search.js` tells the search where to start (`docs/phase4/search-by-curve.md`). It is the average of nine pictures at 23 sizes, 0.6 to 26 megapixels, at 13 qualities, measured in Chromium. Seven of them are the owner's photos, which are not in the repository.

The first curve came from four small pictures. The table shows how much larger the recommended file is than the smallest one that qualifies, in a simulation on the measured values. The new curve leaves out the tested photo.

| Mode and minimum score | First curve, average | New curve, average | First, worst | New, worst |
|---|---:|---:|---:|---:|
| Balanced mode, 80 | 7.5% | 4.2% | 22.8% | 23.1% |
| Balanced mode, 75 | 2.9% | 1.7% | 23.5% | 21.2% |
| Balanced mode, 70 | 2.9% | 1.4% | 31.3% | 6.8% |
| Fast mode, 80 | 39.4% | 20.8% | 79.6% | 48.1% |
| Fast mode, 75 | 19.7% | 10.4% | 54.2% | 36.6% |
| Fast mode, 70 | 7.4% | 4.9% | 31.3% | 21.3% |

Every search found a file that qualifies. Fast mode is less exact because it has only 2 full checks, and near the top a WebP grows quickly with each quality.

The time estimate comes from one 12-megapixel photo: about 0.14 seconds per megapixel to encode, in Chromium and in Firefox.

## Notes the app shows

| File | What happens |
|---|---|
| Animated | It is not compressed, because the browser would keep only the first frame |
| Lossless | A note says the compressed file is lossy |
| Lossy | A note says that compressing it again loses a little more quality |
| Replaced by this app before | A note says that compressing it again loses quality and saves little |

The app knows the last one from the note it leaves on a photo in Immich. A file from the computer has no such note.

## Limits

- WebP has no IPTC block. Metadata changes go into EXIF and XMP.
