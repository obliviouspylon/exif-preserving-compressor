# A07: preparing photos for replacement

"Prepare for Immich" on the summary page checks each approved Immich photo and stores it in the browser. It only reads from Immich.

## Files

| File | Job |
|---|---|
| `static/js/immich/replace-plan.js` | The rules: blockers, the snapshot of Immich values, totals |
| `static/js/immich/embedded-check.js` | Compares the embedded metadata byte for byte |
| `static/js/immich/staging.js` | Runs the checks on one photo and stores the result |
| `static/js/immich/stage-store.js` | IndexedDB: `jobs` holds the records, `blobs` the original and the new file |
| `static/js/immich/replace-ui.js` | The review page |
| `static/js/approval.js` | Reports a changed decision, so the prepared file is dropped |

## Checks on each photo

1. It came from the account and server that are connected now, and its SHA-1 was verified at download.
2. The original in memory still has that SHA-1.
3. The new file has the SHA-256 of the file the user approved.
4. A compressed photo has a full-resolution score and the original's format. It is smaller than the original, unless it also has metadata changes.
5. The embedded metadata equals the original's. For a photo with metadata changes, ExifTool's read-back at the time of the write is the evidence instead, and it must belong to the current changes.
6. In Immich, the asset still has the same checksum and none of the protection rules apply. It is not in an album shared with other people, and it has no face marked by hand.

A photo that fails is listed with its reasons and is not stored. The optimizer's format check compares the length of each metadata block. The check in step 5 compares the bytes. These may differ: the orientation tags, the size tags and EXIF thumbnail of a rotated photo, and the index of the images stored after the main one.

The extra images of a rotated photo, such as a gain map, are turned upright, so their bytes cannot be compared. The check only confirms that data is present after the picture.

## What is stored

Each record holds the asset ID, both checksums, the score, the changed metadata fields and a snapshot of the Immich values with its SHA-256 fingerprint. A relationship the app could not read is `unknown`, which is not the same as absent. Shared links are `unknown` until A10 reads them.

Records are read by server and account. They hold no API key. The files and the snapshot, which includes the location, are not encrypted.

A changed decision, a new quality or new metadata changes drop the prepared file at once. Preparing the same photo again replaces the earlier copy, unless a replacement of it has started.
