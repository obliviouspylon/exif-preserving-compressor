# Replacing videos in Immich: ticket VC08

Date: 2026-12-25. `video/README.md` explains how to use it. It has run against the mock Immich server only.

## What it does

The user signs in with "Allow replacing videos", approves copies, and confirms a list. For each video, one after the other:

1. The program checks that the copy is the file it compressed and tested, and that the original in Immich is still the one it downloaded.
2. It uploads the copy as a new asset and downloads it again to compare the SHA-1.
3. It gives the new asset the original's date, location, description, rating, favorite, albums, album covers, shared links, tags, people and stack.
4. It compares both assets until two reads in a row match, and waits for Immich's preview of the new video.
5. It writes the original's checksum on the new asset, and moves the original to the trash with `force: false`.
6. It checks the new asset once more, and then deletes its own two files.

If a step fails, the original stays where it is and the videos after it do not start. "Finish replacing" goes on from the journal.

## How it is built

- **The steps are those of the photo app** (`static/js/immich/replace-run.js`, `upload.js`, `copy-values.js`, `trash.js`), which ran on a real server with photos. `video/replace.mjs` prepares the record and gives them other functions for hashing and for reading a file back, because a video does not fit in memory.
- **The journal is one file for each video**, in `users/<user ID>/journal/` of the working folder. Each step is on the disk before the request it is about. When a journal file cannot be read, that user's replacements stop.
- **Only one sign-in option allows changes.** Without it, the client refuses every request that changes something, whatever the key allows.
- **The original stays in the working folder until the replacement is complete.** VC07 deleted it at approval. A video that was approved with that version has to be compressed again before it can be replaced.
- **An approved copy whose video is gone or changed is kept.** The page says why, and offers to compress it again.
- **"Find returned originals" of the photo app now looks at videos too**, and at an `.mp4` next to a `.mov` of the same name.

## A fault found on the way

Node's `fetch` kept the whole upload in memory: 3.3 GB for a file of 3 GB. It copies the body in case the server redirects. With redirects refused for uploads, the peak was 131 MB for a file of 1.5 GB. A test covers this.

## Checks

`tests/video/replace.test.js` against the mock:

- every value is copied, the originals are in the trash, and one is restored
- four kinds of fault at each of the seven requests that change something: the original leaves only after its copy is complete, and trying again finishes without a second upload
- the program stops at each of nine steps and goes on after a restart, with one upload
- a changed copy, a changed original, a damaged upload, a missing preview, a damaged journal, a stop, and a sign-out halfway
- a key without the permissions, a read-only sign-in, the trash turned off, and another user: nothing is sent
- the API key is in no file and no answer

`tests/browser/video.spec.js` covers the page in Chromium, Firefox and WebKit, with axe.

## Not checked

- A real Immich server. Open questions there: whether Immich reads the same camera, date, size and rotation from an AV1 file as from its original, how long it needs for the preview of a long video, and how it treats faces in videos.
- A phone that uploads an original video again (spec, section 10.9).
- Whether AV1 plays in the Immich app on the owner's devices.

`manual-checks.md` has these checks. The confirmation dialog tells the user that no real server was tried yet.
