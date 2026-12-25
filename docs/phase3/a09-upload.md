# A09: upload and check

This ticket adds the first request that changes Immich: uploading a prepared photo as a new asset. The app then reads the new asset back and checks it. The original is not changed. The upload part ends at `UPLOAD_VERIFIED`, and A10 goes on from there.

The automated tests use the mock of Immich v4.0.0.

The owner also uploaded photos to a real Immich 4.0.0 server on 2026-12-23, as a test user. The new photos had the same date, location, file name and picture as the originals. They were in no album, because A10 was not built then. An interrupted upload could not be tried by hand, because the upload finished too fast. Only the automated tests cover it.

## Files

| File | Job |
|---|---|
| `static/js/immich/upload.js` | The upload of one photo and of a batch, the checks, and finding out what happened to an interrupted upload |
| `static/js/immich/permissions.js` | The permissions a replacement needs, and the two the upload needs |
| `static/js/immich/client.js` | `upload()`, `findByChecksum()` and the connection type |
| `server/immich-proxy.mjs` | Passes the upload on as a stream |
| `static/js/immich/replace-ui.js` | The confirmation, progress, and "Check again" |

## Who can upload

The connection form has two types. "Replace originals" is the default since 2026-12-25. With "Read only and export", `upload()` refuses in that session even when the key could upload. "Replace originals" allows it. The upload needs `asset.upload` and `face.read` on top of the read permissions. The review page lists what the later steps also need, as a warning.

The photo server accepts a file on `POST /assets` only. The request must be a multipart form, state its size, be 1 GB or smaller, carry an API key and come from the page's own origin.

## Before the upload

"Upload to Immich" opens a dialog with the number of photos, the size, the server and the account. It says that both files will show in Immich, and that phones may upload an original again after the trash is emptied. The upload button works only after "I have read this" is ticked. The journal is downloaded when the batch starts.

A photo is left out when its prepared file changed after the confirmation. For each remaining photo, right before its upload, the app:

1. checks the SHA-1 of the stored original and the SHA-1 and SHA-256 of the new file;
2. reads the asset, its albums and its faces again, and applies the same rules as when it was prepared;
3. compares the fingerprint of those values with the stored one;
4. asks Immich whether it already has a file with the new file's checksum, in the trash too.

A failed check marks that photo as blocked and the batch goes on. `updatedAt` and `duplicateId` do not count as changes, because Immich's own background jobs can change them. The fingerprint left them out from this ticket on, so photos prepared with an earlier version have to be prepared again.

## The upload

The journal gets `UPLOAD_INTENT` before the request. The form has the file, its name, and the original's `fileCreatedAt`, `fileModifiedAt` and visibility. The SHA-1 goes in the `x-immich-checksum` header. The new asset ID is written to the journal as soon as Immich answers.

If Immich answers `duplicate`, or returns the original's ID, the photo ends as `FAILED_SAFE`.

## After the upload

The app waits up to about two minutes for Immich to read the file. It then checks the account, that the asset is not in the trash, the checksum, the file type, the visibility and the pixel dimensions. Last, it downloads the file and compares its SHA-1 with the one that was sent. If a check fails, the photo ends as `FAILED_SAFE` and both files stay in Immich.

If Immich needs longer, or the download breaks off, the photo stays at `UPLOADED` and "Check again" goes on from there.

## When the answer is lost

The app never sends a file again because an answer was lost. It asks Immich for the checksum, four times over 17 seconds:

- the file is there: the app takes that asset and checks it as usual;
- the file is not there: the photo goes back to the prepared list, and the user can try again.

After a closed tab or a reload, such a photo is listed with "Check again", which does the same. No new upload can start until it is resolved.

The batch stops after any of these cases, so one fault does not repeat over the whole list. Stopping by hand lets the running request finish.

## During the upload

The page holds the batch lock and one lock for the original. It keeps the screen on where the browser allows it, and the browser asks before the tab closes.

## Not built yet

[A10](a10-copy-values.md) copies albums, tags, favorites and other values. [A11](a11-trash.md) moves the original to the trash.
