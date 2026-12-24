# A10: copy the Immich values

After an upload is checked, the app copies what Immich knows about the original to the new asset and reads it back. The photo ends at `VERIFIED`. The original asset is only read. [A11](a11-trash.md) moves it to the trash.

The owner tried it on a real Immich 4.0.0 server on 2026-12-23, as a test user. One photo had two albums, an album cover, a tag, a rating, a description, a favorite, a changed date and location, and a shared link. The new photo showed the same values and still did an hour later. Copying people was built after that and passed on the same server: a recognised person and a face marked by hand were both copied, and each person was still listed once an hour later. Photos uploaded with the earlier version got their values too.

## Files

| File | Job |
|---|---|
| `static/js/immich/copy-values.js` | Comparing the two assets, sending what is missing, and the check |
| `static/js/immich/faces.js` | Matching the faces of the two photos by position |
| `static/js/immich/upload.js` | Starts the copying after the upload check, `finishUpload()` and `finishBatch()` go on with unfinished photos |
| `static/js/immich/client.js`, `routes.js` | `sharedLinks()`, `copyRelations()`, `updateAsset()`, `tagAsset()`, `setAlbumCover()`, `assignFace()`, `addFace()` |
| `static/js/immich/replace-ui.js` | "Copy values", "Check again" and "Finish N photos" |

## Permissions

The key also needs `asset.copy`, `asset.update`, `tag.asset`, `album.update`, `sharedLink.read`, `face.update` and `face.create`. With a key that lacks one of them, the photo stops at `UPLOAD_VERIFIED`. It shows "Copy values" once the user connects with a key that has them. Photos in a stack also need `stack.read` and `stack.update` ([A13](a13-stacks.md)), and photos in a shared album need `activity.read` ([A13](a13-shared-albums.md)).

## What is sent

| Value | Request |
|---|---|
| Albums, shared links | `PUT /assets/copy`, with favorite, sidecar and stack turned off |
| Date and offset, location, description, rating, favorite | `PATCH /assets/{id}` with only the values that differ |
| Stack | `PUT /assets/copy` with only stack turned on, then `PATCH /stacks/{id}` when the original is the main photo |
| Tags | `PUT /tags/assets` with the IDs of the original's tags |
| Album cover | `PATCH /albums/{id}`, only when the original is the cover |
| People | `PUT /faces/{person id}` for a face Immich found, `POST /faces` for one it did not find |

The app compares both assets first and sends only what is missing. A photo without albums, tags or edited values gets no request after its upload.

A date, offset, location or description that the user changed in the file is kept, and the value in Immich does not overwrite it. The journal holds the changed value for this. Records prepared before this ticket have only its display text, so the app does not compare those fields.

The sidecar file is not copied. It may hold an orientation that no longer fits, because the new file can be stored upright. The values Immich keeps in it are sent with the requests above.

## The check

The app reads both assets, their albums and faces, and the shared links again. It repeats this for about two minutes, until two reads in a row match, because Immich reads the file again after some changes. It compares:

- the clock time and the offset, location, description, rating and favorite;
- albums, album covers, shared links and tags;
- visibility, camera, lens and exposure values;
- the person on each face.

A tag, location or date that only the new asset has is reported and not removed.

## People

Both files show the same picture, so a face is in the same place in both. The app does not wait for Immich to recognise anyone.

1. It waits up to 30 seconds for Immich to look for faces on the new photo. Adding faces earlier could make Immich list a face twice.
2. It pairs the faces of the two photos when their boxes share at least 40% of the area they cover together. Each pair gets the person of the original.
3. A named face that Immich did not find is added in the same place. Immich lists it as marked by hand. Faces marked by hand on the original are copied this way, so they no longer block a photo.

If Immich has not looked for faces after 30 seconds, the photo goes to `PAUSED` and the batch goes on. "Check again" finishes it. Once the upload is an hour old, the app adds the faces without waiting, because face detection may be off.

If Immich shows a person on the new photo who is not on the original, the photo goes to `PAUSED`. The user corrects it in Immich and checks again.

The picture that Immich shows for a person may come from the original. [A11](a11-trash.md) explains what happens to it.

## When something goes wrong

Each change is written to the journal before it is sent.

| Case | Result |
|---|---|
| The answer to a change got lost | `NEEDS_RECONCILIATION`, the batch stops, no new upload can start |
| Immich refuses a change | `PAUSED` with the reason, the batch stops |
| A copied value does not appear | `PAUSED` with the names of the values, the batch stops |
| The new asset has a value the original does not have | `PAUSED`, the batch goes on |
| The original is in the trash, gone, or now has a comment or like in a shared album | `PAUSED`, nothing is sent |
| The new asset is in the trash or gone | `FAILED_SAFE`, nothing is sent |

"Check again" compares the two assets as they are at that moment and sends only what is still missing. A change made to the original in Immich in the meantime is copied too.

## Not copied

- Memories. Immich makes them from asset IDs, so a memory may lose the photo after A11 moves the original to the trash. The dialog says so.
- Comments and likes. Photos that have any in a [shared album](a13-shared-albums.md) are blocked.
- Edits made in Immich, and custom metadata. Photos with edits are blocked before the upload. [Live photos](a13-live-photos.md) and [stacks](a13-stacks.md) have their own pages. The app does not read custom metadata.
- The asset ID and the date the photo was added to Immich.
