# M04: metadata-only mode

When a photo has metadata changes, the compressor shows a third choice next to "Accept Original" and "Accept Compressed": "Original + Metadata Changes". The compressed photo holds the changes too, so its button then reads "Compressed + Metadata Changes". The third choice is the original picture, not encoded again, with the changes written in.

- `static/js/metadata/original-only.js` copies the original, writes the changes through the photo server and runs the same check as M03: every changed field reads back, the image-data hash is identical, and no other tag changed.
- The write starts as soon as the changes are applied. The button stays disabled until the file passed the check, then shows its real size and how much larger or smaller it is than the original. A larger file is not refused.
- It works where compression cannot: a photo above the browser's canvas limit, and a PNG set to convert to WebP.
- Changing the metadata again returns the photo to pending. Changing the quality does not, because this file does not depend on it.
- "Accept All Optimal" and Enter choose this file instead of the plain original when compression saves nothing, so the changes are not lost.

The decision is stored as `accepted_metadata`. The ZIP holds the written file under its original name. The summary counts these photos on their own row. The CSV report has a new last column, `metadataChanged`, with the changed fields of the file kept, for compressed photos too. The score columns are empty, with `same-pixels` as the score status.

## Not built

- The Phase 3 manifest does not exist yet (ticket A07, behind the P0 gate), so nothing is listed there.
- The page does not compare decoded pixels after the write, as the spec planned. The image-data hash and the full tag comparison already show that the picture, its orientation and its colour profile are the same. The browser tests do compare decoded pixels.

## Tests

- `tests/browser/metadata.spec.js`: a JPEG and a PNG through the button, a second change, the ZIP read back by ExifTool, decoded pixels compared, and the CSV row.
- `tests/unit/report.test.js`: sizes, fields and score status in the report.
