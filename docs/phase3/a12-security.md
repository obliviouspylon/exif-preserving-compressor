# A12: security and failure tests

This ticket reviewed the photo server and the page, closed the gaps below, and added tests that break a replacement at each of its requests. The tests use the mock Immich server. On 2026-12-24 the owner checked interruptions by hand on a real server with a test user: a tab closed during an upload, a tab closed while the original moved to the trash, and a photo server stopped in the middle of a batch. All three ended as expected.

## What changed

| Before | Now |
|---|---|
| One wrong "not found" about the new photo, as a proxy may send while it restarts, ended that replacement for good. Both photos stayed in Immich, but the app could not finish. | The app asks a second time, two seconds later, before it believes that a photo is gone. |
| Answers passed through from Immich had no security headers. | Every answer of the photo server has them. |
| Other sites could embed the photo server's files. | `Cross-Origin-Resource-Policy: same-origin` stops that. |
| A read that met a busy server (429 or 503) stopped the run. | Reads wait and are sent again, twice at most. The server's `Retry-After` is honored up to 10 seconds. Requests that change something are never sent again this way. |
| Pasted dots or a key with a space gave "Photo server not answering". | The form says that the text is not an API key, and sends nothing. |
| The container kept Docker's default rights. | `docker-compose.yml` drops all of them. This has not run yet, because Docker is not installed on the test machine. |

## A fault at every request

`tests/helpers/replacement-world.js` replaces one photo that has an album, a cover, a tag, a shared link, a favorite, a rating, a description, a location and a marked face. The tests repeat that replacement once for each of its requests and break one request each time. Reads that repeat in the same step are tested at the first and the last one.

| The request | Test |
|---|---|
| does not reach the photo server | `immich-faults.test.js` |
| reaches Immich, and the answer is lost | `immich-faults.test.js` |
| gets a server error, a refused key or a wrong "not found" | `immich-faults.test.js` |
| is the last one before the tab closes | `immich-tab-closed.test.js` |
| arrives, and the tab closes before the answer | `immich-tab-closed.test.js` |

After each one the tests check that:

- the original was sent to the trash only from the VERIFIED step, never for good, and only while the new photo had every value;
- Immich holds one copy of the new file;
- a later run without a fault ends the replacement with every value in place;
- the key is not in the journal or in a message.

Two more tests also clear the browser's data after the tab closes. With an exported journal the replacement still ends. Without one, the app may refuse to go on because Immich already has the file. No photo is lost in either case.

## The API key

A browser test replaces a photo from start to end and looks for the key in localStorage, sessionStorage, IndexedDB, cookies, the page, form fields, the console and every request address. Others look in the exported journal. A unit test does the same for the photo server's console, also when the server itself fails. The key was in none of them.

The same browser test gives the photo, its album, tags, description and owner names that contain HTML. The page shows them as text.

## Third-party files

`docs/third-party-files.md` lists every program, font and image the page serves that this project did not write, with its source, version, licence and checksum. A unit test compares the files with the list.

## What is not covered

- The key is in the page's memory while the user is connected, and in the photo server's memory while a request runs. Whoever runs the server must be trusted (`deployment.md`).
- The photo server has no rate limit and no login of its own. Reading and writing metadata needs no key, so anyone who can open the page can use that.
- `style-src` allows inline styles, because the page sets sizes and positions that way.
