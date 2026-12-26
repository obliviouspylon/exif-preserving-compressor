# Replacing videos in Immich: ticket VC08

Date: 2026-12-25. `video/README.md` explains how to use it. It has run against the mock Immich server only.

## What it does

The user signs in, approves copies, and confirms a list. For each video, one after the other:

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
- **The key decides whether a sign-in may replace.** The page says which permissions a key lacks. Nothing that changes Immich is sent before the user confirms the list.
- **The original stays in the working folder until the replacement is complete.** VC07 deleted it at approval. A video that was approved with that version has to be compressed again before it can be replaced.
- **An approved copy whose video is gone or changed is kept.** The page says why, and offers to compress it again.
- **"Find returned originals" is on the video page** (`video/returned.mjs`), and also looks at an `.mp4` next to a `.mov` of the same name. The search and the comparison are those of the photo app ([A11b](../phase3/a11b-returned-originals.md)), whose own search covers photos only. It runs on the server, one at a time for each user. The page sends only the IDs of originals to move, and the server takes them from the last search. The result goes when the user signs out.

## A fault found on the way

Node's `fetch` kept the whole upload in memory: 3.3 GB for a file of 3 GB. It copies the body in case the server redirects. With redirects refused for uploads, the peak was 131 MB for a file of 1.5 GB. A test covers this.

## What a review found

A second review of the first version, by reading and by running it against the mock, found eleven problems. Each has a test now.

| Problem | Now |
|---|---|
| An original could change while Immich made the preview, and go to the trash with that change missing on the copy. | Both videos are compared after the preview, right before the trash request. This also applies to photos. |
| When Immich had lost the original, "Remove from list" deleted the last copy without a question. | "Save original", and a removal that names the consequence. |
| A damaged list file cost the files of an unfinished replacement at the second start. | The journal protects them, and puts the video back in the list. |
| A damaged journal made a started replacement look untouched and removable. | It stays marked as started. |
| A `.m4v` probably ends with "another file type" on a real server. | It is uploaded as `.mp4`, like `.mov`. |
| A comparison that can never match had no way out. | "Give up" keeps both videos. |
| A video whose original was restored in Immich's own trash page could not be replaced again, and stopped the ones after it. | It can. |
| After a change of `IMMICH_URL` the message was wrong. | It names the address the replacement started with. |
| A run could use an older sign-in of the same user. | It uses the one that started it. |
| "Compress again" after a late upload could leave two copies. | The tool looks for the earlier copy first and names it. |
| An original restored halfway was reported as "Immich is unchanged". | It is reported as restored. |

The photo app had the last-copy, the no-way-out and the restored-in-Immich problems too. It uses the same "Give up" step now ([finish page](../phase3/finish-page.md)).

## Checks

`tests/video/replace.test.js` against the mock:

- every value is copied, the originals are in the trash, and one is restored
- four kinds of fault at each of the seven requests that change something: the original leaves only after its copy is complete, and trying again finishes without a second upload
- the program stops at each of nine steps and goes on after a restart, with one upload
- a changed copy, a changed original, a damaged upload, a missing preview, a damaged journal, a stop, and a sign-out halfway
- a key without the permissions, a read-only sign-in, the trash turned off, and another user: nothing is sent
- the API key is in no file and no answer

`tests/browser/video.spec.js` covers the page in Chromium, Firefox and WebKit, with axe.

## Checks by hand

All of these passed on 2026-12-25, on a real Immich server with a test user:

- The new videos had the same date, place in the timeline, location, camera, album, tag, favorite and description as the originals, and the right rotation and thumbnail.
- They played on the web page of Immich and in its phone app. Copies also played on a phone and a TV outside Immich.
- Restoring an original, and finishing a replacement after the program was stopped.
- The search for returned originals, after a phone backup ran again.

Some originals did not play on the web page of Immich, but their copies did. The cause was not measured. The phone clips tested here are HEVC, which some browsers cannot decode. The copies are AV1.

Not checked: how Immich treats faces in videos, and how long it needs for the preview of a very long video.
