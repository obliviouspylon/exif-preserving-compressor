# A13: stacks

Built 2026-12-24. Tested against the mock Immich server. It also passed by hand on a real Immich server with a test user (2026-12-25).

## How Immich keeps them

This was read in the source code of Immich v4.0.0 (`stack.service.ts`, `stack.repository.ts`, `asset.service.ts`, `asset-job.repository.ts`).

- A stack has one main photo. The timeline shows only that one.
- A photo in the trash keeps its place in the stack. If it is the main photo, the whole stack disappears from the timeline until the photo is restored or deleted for good.
- `PUT /assets/copy` with `stack` on adds the new photo to the stack of the original. It does not change the main photo.
- If both photos are in the same stack already, the same request deletes the stack.
- When a photo is deleted for good, Immich counts the main photo and the other members on the timeline. Archived members do not count. With fewer than two left, it takes the stack apart.
- `GET /assets/{id}` names the stack only while a member other than the main photo is on the timeline.

## What the app does

1. Before the upload, the app looks up the stack. The journal keeps its ID and whether the original is the main photo.
2. After the other values are copied, the new photo joins the stack. The app reads the stack right before that request, and does not send it when the new photo is in the stack already.
3. If the original is the main photo, the new photo becomes the main photo. This happens before the original goes to the trash.
4. The check after the copying and the check after the trash step both read the stack again.

The original stays in the stack. A restored original is therefore back in it, next to the new photo, and the new photo stays the main one.

All photos of a stack can be replaced in the same run, also at the same time.

## Permissions

The key needs `stack.read` and `stack.update`. Without them, photos whose stack Immich names are left out, and all other photos work as before.

## Limits

- A photo is left out when archived photos in its stack mean that Immich would take the stack apart later.
- If the original is moved to another stack during a replacement, the app stops and leaves both photos in Immich.
- If the user takes the stack apart during a replacement, the new photo gets no stack.
- An original that a phone uploads again stays when it is in a stack.
