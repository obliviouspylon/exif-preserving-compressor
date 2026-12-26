# A13: photos in shared albums

Built 2026-12-24. Tested against the mock Immich server. It also passed by hand on a real Immich server with a test user (2026-12-25).

A photo in a shared album can be replaced when it has no comments and no likes there. Before this, every photo in a shared album was left out.

## How Immich keeps them

This was read in the source code of Immich v4.0.0 (`asset.service.ts`, `album.service.ts`, `activity.service.ts`, `activity.table.ts`).

- `PUT /assets/copy` adds the new photo to every album of the original, also to albums of other people. It sends no message to the members.
- A comment or like belongs to one photo in one album. The copy request does not take it along, and a new one always carries the name of the account that sends it and the current time. So the app cannot move other people's comments.
- Comments stay with a photo in the trash, but Immich does not show them. They return when the photo is restored, and are deleted when the photo is deleted for good.
- Members of an album cannot see a photo in its owner's trash.
- Owners and editors of an album may choose its cover. Viewers may not.

## What the app does

The app asks Immich for the comments and likes on the photo in each of its shared albums. It does so when the photo is prepared, right before the upload, and in every check up to the one before the trash step. One comment or like is enough to keep the original. If one arrives after the upload, both photos stay in Immich and the page says why.

A like on the album itself does not count, because it does not belong to a photo.

A photo that is the cover of an album the user may only view is left out, because the new photo could not become the cover.

## Permission

The key needs `activity.read`. Without it, photos in shared albums are left out, and all other photos work as before.

## Limits

- Immich lists only the albums the user is a member of. The app cannot see comments in an album the user has left while the photo stayed in it.
- Members see another photo with a new ID. A link to the old photo in the album stops working.

## Photos edited in Immich stay blocked

This part of A13 is not built. Immich does not list the people outside a crop, so the app could not see them and would lose them on the new photo.
