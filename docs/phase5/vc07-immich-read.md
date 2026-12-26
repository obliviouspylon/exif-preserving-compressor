# Videos from Immich, read only: tickets VC02 and VC07

Date: 2026-12-25. `video/README.md` explains how to use it. This finishes the sign-in of VC02 and adds the video list and the download of VC07. Nothing here changes Immich. Replacing videos is [VC08](vc08-replace.md).

## What it does

- `video/immich.mjs` holds the sign-ins. Each one gets a random 256-bit ID in an `HttpOnly`, `SameSite=Strict` cookie, and its own copy of the photo app's Immich client. Only that client holds the API key, in memory.
- A session ends at sign-out, at a restart, when Immich no longer accepts the key, or after 30 minutes without use. The page asks for the state of the list every second, and that does not count as use. A session stays while a video of its user runs, or waits in a list that is not paused.
- `video/download.mjs` writes the original to the working folder as it arrives. The file is used only when its size, its first bytes and its SHA-1 match what Immich records.
- Each video in the list has the Immich user who added it. Other users get the same answer for it as for a video that does not exist, and see only how many videos of others are in the list. Working files are in `users/<user ID>/`.

## Decisions

- **A video is downloaded when its turn comes**, so a long list does not fill the disk. The download needs free space of three times the video's size.
- **Signing out during a download puts the video back in the list.** The spec let a running job keep its own reference to the key. Without one, the key is gone as soon as the user signs out. A compression that already runs does not need the key and goes on.
- **The list pauses when Immich does not answer or the disk is full**, because the next videos would fail for the same reason. A fault in one video fails only that video.
- **An approved copy stays in the working folder** until the user removes it from the list or replaces the video in Immich. It can be saved from the page.
- **The server still answers only this computer.** The rules of the spec for other computers (`VIDEO_HOST`, `TRUSTED_PROXY`, the `Secure` cookie, refusing sign-in over plain HTTP) come when that is opened. The page also lists the folders of this computer, which must not become reachable from others.
- **Ten failed sign-ins in five minutes stop further attempts.** The count is for the whole server, because all requests come from this computer.
- **Videos that are offered with a reason instead of a checkbox:** other users' videos, external libraries, videos edited in Immich, and files other than MP4 and MOV. The video parts of live photos are not listed.

## Checks

- `tests/video/immich.test.js`, against the mock Immich server with two users: cookie flags, a new ID at each sign-in, expiry, requests from other sites, separation of the users, five kinds of damaged download, a restart, a server that stops answering, a deleted key, and a search for the key in every working file and every answer. No request that changes something reached the mock.
- `tests/browser/video.spec.js` in Chromium, Firefox and WebKit, with axe.
- One generated clip went through the real server and the real encoder, from the mock's library to a finished copy.
- It passed by hand on a real Immich server on 2026-12-25, with a large video among the downloads. Its size was not written down, so a download of several gigabytes still counts as not checked.
