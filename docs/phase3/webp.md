# WebP files

Built 2026-12-24. Tested in Chromium and Firefox and against the mock Immich server only. The checks on a real server are in `manual-checks.md`.

The compressor opens WebP files from the computer and from Immich, and writes them as WebP. The browser's own encoder does this. A browser that cannot write WebP, such as Safari, says so and keeps the original.

## What stays the same

The browser encodes only the picture. The app copies every other block of the original into the new file byte for byte: the ICC profile, EXIF, XMP, unknown blocks and any data after the end. It then reads the new file back and compares each block and the size in pixels. The optimizer and the Immich upload do this check again.

The picture is decoded without its EXIF block, so no browser can turn it. The orientation tag stays as it was.

## Quality

WebP uses the same score limits and the same search as JPEG. Its quality numbers mean something else: a detailed test photo reached a score of 80 only at quality 92 to 94. The limit is therefore 95 without "Allow quality above", for the slider and for the optimizer. This also applies to a PNG converted to WebP.

`TYPICAL_WEBP` in `static/js/optimizer/search.js` is the average of four pictures at quality 40 to 95, measured in Chromium. The time estimate comes from the same pictures, all below 1 megapixel.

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
