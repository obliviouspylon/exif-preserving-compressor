# A10: copy the Immich values

After an upload is checked, the app copies what Immich knows about the original to the new asset and reads it back. The photo ends at `VERIFIED`. The original asset is only read, and both files stay in Immich until A11 is built.

Copying has run against the mock of Immich v4.0.0 only, not on a real server yet.

## Files

| File | Job |
|---|---|
| `static/js/immich/copy-values.js` | Comparing the two assets, sending what is missing, and the check |
| `static/js/immich/upload.js` | Starts the copying after the upload check, `finishUpload()` and `finishBatch()` go on with unfinished photos |
| `static/js/immich/client.js`, `routes.js` | `sharedLinks()`, `copyRelations()`, `updateAsset()`, `tagAsset()`, `setAlbumCover()` |
| `static/js/immich/replace-ui.js` | "Copy values", "Check again" and "Finish N photos" |

## Permissions

The key also needs `asset.copy`, `asset.update`, `tag.asset`, `album.update` and `sharedLink.read`. With a key that lacks one of them, the photo stops at `UPLOAD_VERIFIED`. It shows "Copy values" once the user connects with a key that has them.

## What is sent

| Value | Request |
|---|---|
| Albums, shared links | `PUT /assets/copy`, with favorite, sidecar and stack turned off |
| Date and offset, location, description, rating, favorite | `PATCH /assets/{id}` with only the values that differ |
| Tags | `PUT /tags/assets` with the IDs of the original's tags |
| Album cover | `PATCH /albums/{id}`, only when the original is the cover |

The app compares both assets first and sends only what is missing. A photo without albums, tags or edited values gets no request after its upload.

A date, offset, location or description that the user changed in the file is kept, and the value in Immich does not overwrite it. The journal holds the changed value for this. Records prepared before this ticket have only its display text, so the app does not compare those fields.

The sidecar file is not copied. It may hold an orientation that no longer fits, because the new file can be stored upright. The values Immich keeps in it are sent with the requests above.

## The check

The app reads both assets, their albums and faces, and the shared links again. It repeats this for about two minutes, until two reads in a row match, because Immich reads the file again after some changes. It compares:

- the clock time and the offset, location, description, rating and favorite;
- albums, album covers, shared links and tags;
- visibility, camera, lens and exposure values;
- the set of recognised people.

A tag, location or date that only the new asset has is reported and not removed.

People are matched by Immich's own face recognition, which may take hours. The photo stays at `PAUSED` until the new asset has the same people as the original, and the batch goes on. A photo with a face marked by hand is blocked before the upload.

## When something goes wrong

Each change is written to the journal before it is sent.

| Case | Result |
|---|---|
| The answer to a change got lost | `NEEDS_RECONCILIATION`, the batch stops, no new upload can start |
| Immich refuses a change | `PAUSED` with the reason, the batch stops |
| A copied value does not appear | `PAUSED` with the names of the values, the batch stops |
| The new asset has a value the original does not have | `PAUSED`, the batch goes on |
| The original is in the trash, gone, or now in a shared album | `PAUSED`, nothing is sent |
| The new asset is in the trash or gone | `FAILED_SAFE`, nothing is sent |

"Check again" compares the two assets as they are at that moment and sends only what is still missing. A change made to the original in Immich in the meantime is copied too.

## Not copied

- Memories. Immich makes them from asset IDs, so a memory may lose the photo after A11 moves the original to the trash. The dialog says so.
- Comments and likes. They exist in shared albums, and photos in shared albums are blocked.
- Stacks, live photos, edits made in Immich, and custom metadata. The first three are blocked before the upload. The app does not read custom metadata.
- The asset ID and the date the photo was added to Immich.
