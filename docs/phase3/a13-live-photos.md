# A13: live photos and motion photos

Built 2026-12-24. Tested against the mock Immich server. It also passed by hand on a real Immich server with a test user (2026-12-25).

## How Immich keeps them

This was read in the source code of Immich v4.0.0 (`asset-media.service.ts`, `asset.service.ts`, `metadata.service.ts`, `asset.table.ts`).

- The video is a hidden asset of its own. The photo holds its ID in `livePhotoVideoId`.
- Two photos may hold the same video ID.
- Moving a photo to the trash does not move the video.
- When a photo is deleted for good, Immich deletes the video only if no other photo holds its ID.
- `PUT /assets/copy` does not copy the link.
- A motion photo, for example from a Samsung phone, has the video inside the JPEG too. Immich takes it out of each uploaded file and looks for an asset with the same bytes.

## What the app does

The new photo is linked to the video of the original. The video is not downloaded, uploaded or changed.

1. Before the upload, the app reads the video. The photo is left out when the video is gone, in the trash, offline or not a video of the account.
2. The upload sends the video's ID, so the link exists as soon as the new asset does.
3. The check after the upload compares the link of both photos and reads the video again. A missing link is set again. A link to another video stops the photo.
4. The same check runs after the original is in the trash. If the video is missing then, the app asks to restore the original.

## Motion photos

If an uploaded file holds a different video than the one it is linked to, Immich deletes the linked video, even when the original still needs it. So before the upload, the app looks for the linked video inside the new file and compares its SHA-1 with the checksum in Immich. A file that is marked as a motion photo and does not hold exactly that video is not uploaded.

The compressor copies everything after the picture byte for byte, so the video inside stays the same. It also keeps its size, so a motion photo shrinks by a smaller share.

## Limits

- Only JPEG, PNG and WebP are compressed, so an iPhone live photo in HEIC stays blocked by its format.
- If Immich never took the video out of a motion photo, it does so for the new file. The new photo then has a video link that the original did not have. The app accepts that.
- An original that a phone uploads again is moved to the trash by the cleanup only when the compressed photo has the same video.
- Photos edited in Immich and external libraries stay blocked.
