# A04: verified download into the compressor

Status: built and tested against the mock Immich v4.0.0 server. The owner's checks on a real 4.0.0 server passed on 2026-12-22.

## What happens on "Open in compressor"

1. The gallery takes the selected assets that are JPEG, PNG or WebP images. Videos and other formats are skipped and counted.
2. If the selected originals total more than 2 GiB, the page asks first. Every original stays in browser memory until the page is closed or the summary's restart button is used.
3. The page downloads two originals at a time with `GET /api/assets/{id}/original?edited=false`. `edited=false` asks for the file as uploaded, not an edit made in Immich. Each request carries the API key, omits cookies and refuses redirects, like every other request.
4. Each download is checked before it becomes a file in the queue (`static/js/immich/verify-original.js`). The download is refused when:
   - the status is not 200;
   - the content type is `text/html`, or the first bytes are a web page, XML or JSON (a proxy error page);
   - the byte count differs from `Content-Length`, or the connection drops before the end;
   - the byte count differs from `exifInfo.fileSizeInByte`, when Immich records it;
   - the file signature is not JPEG, PNG or WebP, or differs from `originalMimeType`;
   - Immich gave no checksum;
   - the SHA-1 of the bytes differs from the asset's `checksum`. Immich stores it as base64; the page compares it as hex.
5. Verified files go through the same queue code as local files (`handleUploadQueue`). The worker still reads the real format from the file signature.
6. If every download passed, the compressor opens at the first new file. If any failed, the gallery lists each failure with its reason, and "Continue to the compressor" opens the files that passed.

Cancel stops the downloads in flight. Nothing from a cancelled run is added.

## Queue and report

- Each queued file has `source`: `{ kind: 'local' }` or `{ kind: 'immich', assetId, checksum, sha1, sha1Verified, serverVersion, protection }`.
- The queue shows "Immich" next to the size of an Immich file.
- An Immich asset already in the queue is not added twice. Two Immich assets with the same name and size are both added. Local files keep the name and size check.
- The report has six new columns:
  - `zipName`: the name of the file in the ZIP, after `_1`, `_2` were added to repeated names;
  - `source`: `local` or `immich`;
  - `immichAssetId`;
  - `immichChecksum`;
  - `originalSha1Verified`;
  - `immichProtection`: the reason codes from the gallery, separated by spaces.

The ZIP names now come from `zipNames()` in `report.js`, so the ZIP and the report always agree.

## Faces

The client can read `GET /api/faces?id=<asset id>` when the key has `face.read`. The v4.0.0 document calls the parameter "Face ID", but it takes the asset ID. Each face has `sourceType`: `machine-learning`, `exif` or `manual`. The gallery does not check faces. The library measurement (A04g) does, for its sample.

## Tests

- `tests/unit/immich-original.test.js`: the checks one by one, healthy JPEG and PNG downloads, four damaged downloads, cancel, faces, and `importAssets`.
- `tests/unit/report.test.js`: the source columns and ZIP names.
- `tests/browser/immich.spec.js`, "download into the compressor": two verified files open in the compressor with reads only, and a run where both downloads fail.
- The mock server damages originals on request: `--damage 2:truncate,3:corrupt,4:short,5:html`. The large-library mock on port 4175 runs with that flag.

## Limits

- Downloads are held in memory, not streamed to disk.
- A download has 10 minutes before it times out.
- Nothing is uploaded back to Immich in P0.
