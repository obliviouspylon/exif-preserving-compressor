# A11: move originals to the trash

Once a photo is uploaded, copied and checked (`VERIFIED`), the user can move its original to the Immich trash. This is a separate step with its own confirmation. The app checks the new photo again afterwards and can bring the original back.

The app never deletes a photo for good and never empties the trash. The owner tried it on a real Immich 4.0.0 server on 2026-12-23, as a test user. One original, a restore, and a batch of three or more all worked. The new photo kept its album, cover, tag, shared link and person, and people still had their pictures after the originals were gone from the trash. A server with its trash off could not be tried, because that needs an admin. Only the automated tests cover it, and interrupted requests.

## Files

| File | Job |
|---|---|
| `static/js/immich/trash.js` | Moving one original or a batch, the check after it, interrupted requests, restoring |
| `static/js/immich/steps.js` | What the upload, the copying and the trash step share |
| `static/js/immich/stage-store.js` | `dropFiles()` removes the stored files of a finished photo |
| `server/immich-proxy.mjs` | Lets only one asset at a time go to the trash |
| `static/js/immich/replace-ui.js` | The button, the dialog, "Replaced", "Restore original" and "Save original" |

The key also needs `asset.delete`. Immich uses the same permission for restoring.

## The confirmation

"Move N originals to the trash…" covers every photo that is `VERIFIED`. The dialog lists the photos, the space saved, how long Immich keeps its trash, and how many originals were not downloaded as a ZIP. The journal is downloaded when the batch starts.

## Before each request

For each photo, right before its original is moved, the app checks that:

1. the connection may replace photos and the key has the permissions;
2. the Immich trash is on, keeps photos for at least one day, and Immich is not in maintenance mode;
3. the new asset exists, is not in the trash, and has the checksum of the file that was sent;
4. the original has not changed and is not protected;
5. albums, covers, shared links, tags, people and all other values still match;
6. Immich can show a preview of the new photo.

It then saves a note about the original on the new photo, which [A11b](a11b-returned-originals.md) uses.

If check 3, 4, 5 or 6 fails, that original stays and the batch goes on. If check 1 or 2 fails, the batch stops.

Immich has no request that checks and moves a photo in one step. A change made in Immich between the last check and the request is not noticed until the check after it.

## The request

The journal gets `TRASH_INTENT` first. The request is `DELETE /assets` with one ID and `force: false`. The photo server refuses any other form of it and writes the body anew before it passes it on.

## After the request

The app reads the original and expects it in the trash. It then compares the new photo with what the original had right before, until two reads in a row match. If something is missing, the batch stops. The user can check again or restore the original.

When everything matches, the app removes both stored files from the browser and keeps the record. The photo ends at `COMPLETE` and is listed under "Replaced".

## When something goes wrong

| Case | Result |
|---|---|
| The answer got lost, or the tab was closed | The app looks where the original is. It does not send the request again |
| The original is still in place | `PAUSED`. The photo is checked again before the next try |
| The new photo is not complete afterwards | `RESTORE_REQUIRED`, with "Restore original" and "Check again" |
| The original is gone and not in the trash | `FAILED_SAFE`. The stored copy is kept, and "Save original" downloads it |

"Stop" lets the photo under way finish, including its check.

## Restoring

"Restore original" works as long as Immich keeps the original in its trash. It sends `POST /trash/restore/assets` with one ID and reads the original back. The new photo stays, so both are in Immich. Album covers stay on the new photo. The app does not remove the new photo.

## People's pictures

Immich's API does not say which photo the picture of a person comes from. If it came from an original, Immich may choose another one after its trash is emptied. The app does not set these pictures, because that could replace one the user chose. The dialog says so.
