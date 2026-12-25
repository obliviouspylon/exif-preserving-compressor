# Video page for local files: ticket VC06

Date: 2026-12-24. `video/README.md` explains how to use it. The page needs no Immich, so it was built before the sign-in of VC02. The Immich part is in [vc07-immich-read.md](vc07-immich-read.md).

## What it does

- `video/server.mjs` serves the page and its API on 127.0.0.1. `video/queue.mjs` keeps the list in `video/.work/page/queue.json` and compresses one video at a time.
- A finished copy waits in the working folder. It goes next to the original only when the user approves it, and never over another file. The server first checks that the original has the same size and date as when it was compressed.
- The comparison shows both videos in step, or the same frame of both. A slider shows the original on the left and the copy on the right. Each version can also fill the window, and the space bar switches.

## Decisions

- **The server lists the folders**, because a browser does not tell a page where a chosen file lies, and uploading large videos to the same computer would only copy them.
- **Only this computer can use it.** The address is fixed to 127.0.0.1. The server checks the Host header, refuses requests that come from other sites, and takes changes only as JSON with an extra header. There is no sign-in, so another person signed in to the same computer could open the page.
- **After a restart the list waits**, so starting the program does not start hours of work.
- **No comparison table of metadata.** A copy with any difference in metadata never reaches the page.

## Checks

- Queue and server: `tests/video/server.test.js`.
- The page in Chromium, Firefox and WebKit, with axe: `tests/browser/video.spec.js`. A prepared copy takes the place of the compression there.
- Three of the owner's clips went through the real server in Edge: two copies to review, one original kept.
- Two 1080p videos played in step in Edge for 9 seconds: mostly within 7 ms, at most 52 ms after a repeat.
- On 11 of the owner's files, 55 single frames were identical to the frames that the scoring reads.
