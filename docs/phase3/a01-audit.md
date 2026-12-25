# A01 audit: where Immich connects to the existing app

> **Changed 2026-12-21 (S02).** The browser no longer calls Immich. The photo server, `server/index.mjs`, passes the calls through, so deployment modes B and C, the typed server address and `reachability.js` are gone. [deployment.md](deployment.md) describes the current setup. This record is kept as written.

Date: 2026-12-19. Code audited: commit `fe80b38` on `main`. That commit holds the Phase 1 baseline (`docs/phase1/v08-release.md`) and the Phase 2 baseline (`docs/phase2/o06-release.md`). The manual tests of both phases are postponed.

## Owner decisions this audit relies on

- 2026-12-19: the owner runs Immich v4.0.0 and always moves to the latest stable release. Every route, permission and DTO is pinned to `tests/fixtures/immich/openapi-v4.0.0.json`.
- 2026-12-19: deployment mode B. The owner's reverse proxy serves `static/` under a path of the Immich domain, such as `/compressor/`.
- 2026-12-19: Phase 3 covers P0 only (A01 to A04). Work stops for the A04g measurements before any write code.
- 2026-12-19: Docker is not installed on the development machine, so a mock server replaces the disposable Immich server. It is described in the section on the mock server below.

## Integration points

| Need | Existing code | What Phase 3 changes |
|---|---|---|
| Add files to the queue | `handleUploadQueue(fileList)` in `upload.js`. It takes `File` objects, checks the extension or MIME type with `isSupportedUpload`, asks the worker for metadata (`extract_metadata`), and pushes a `fileItem` onto `state.files` | A04 builds a `File` from each downloaded original, named with `originalFileName` and typed with `originalMimeType`, and passes it through the same function. The worker's signature check still decides the real format |
| Record where an item came from | `fileItem` has no source field | A04 adds `fileItem.source`: `{ kind: 'local' }` or `{ kind: 'immich', assetId, checksum, serverVersion }`. Existing code ignores unknown fields |
| Duplicate check | `upload.js` refuses a file whose name and size match a queued file | Two Immich assets can share a name and size. A04 compares asset IDs for Immich items and keeps the name and size check for local files |
| Skipped files | One `alert()` that lists skipped names after the batch | Immich items that are not JPEG or PNG are refused in the gallery before download, so the alert stays for local files |
| Encode and score | `runWorkerTask('compress', …)` in `worker-client.js`, `analysis-worker.js` | No change. The worker's message contract stays as it is for Phase 3 |
| Review, optimizer, batch | `wizard.js`, `optimizer-ui.js`, `batch-ui.js` | No change in P0. They read `fileObj`, `originalSegments` and `pngInfo`, which A04 fills the same way |
| Report | `reportRow(fileItem)` in `report.js` | A04 adds source columns: source kind, asset ID and the SHA-1 check of the downloaded original |
| Local export | `generateZip` in `worker.js` names entries by `fileItem.name` and adds `_1`, `_2` to repeated names | Works for Immich items. Repeated names are common in a library, so the report must map each ZIP entry name to its asset ID (A04) |
| Views | `switchView('upload' \| 'wizard' \| 'summary')` in `views.js` | A02 adds a source picker to the upload view. The gallery (A03) is a fourth view |
| State | `state.files` in memory only. Nothing persists between visits | No change in P0. The IndexedDB journal is A08, after the P0 gate |
| Byte units | `formatBytes` divides by 1024 and prints "KB" and "MB" | The gallery uses the same function, so every size in the app has one unit system. Spec 5.2 asks for consistent units; the label stays "MB" for 1024² bytes, as it is today |

## Content Security Policy conflicts

A policy with `script-src 'self'` blocks inline event handlers. Two remain:

- `summary.js` renders `onclick="goToWizardItem(idx)"` on each "Modify" button.
- `upload.js` renders `onclick="removeQueueItem(idx)"` on each queue item's remove button.

A01b replaces both with listeners on the table and on the queue list, and removes the two `window` globals. No other inline script or `eval` runs on the page. JSZip loads in the compression worker by `importScripts('jszip.min.js')`. That is a same-origin file, so `worker-src 'self'` covers it. Images use `blob:` URLs for originals and candidates and `data:` URLs for filmstrip thumbnails, so `img-src` needs both.

## Regression baseline

`npm test` at `fe80b38` covers local mode in Chromium, Firefox and WebKit: drop and pick files, the queue, JPEG quality, PNG output, synchronized zoom and pan, the layout preference, decisions, the optimizer, the batch queue, the report and ZIP download. The suite passed in full at the end of Phase 2 (235 passed, 104 skipped as WebKit compression tests, 0 failed). Every Phase 3 group repeats it, so local mode is checked each time.

## The mock server

`tests/helpers/mock-immich.js` answers the read-only routes P0 uses. `tests/unit/immich-contract.test.js` checks every response body against the v4.0.0 document. It also checks the document's authentication rules: no key, a wrong key and a missing permission each give a different error. Run it on its own with:

```
node scripts/mock-immich.mjs 2283 --static /compressor/
```

The app is then at `http://127.0.0.1:2283/compressor/`, on the same origin as the API, as in deployment mode B. The read-only key is `test-read-key`.

The default library holds real fixture images and one asset for each condition the gallery must flag:

| Asset | Condition |
|---|---|
| `scene.jpg` | Favorite, rating, description, GPS, time zone, tag, album |
| `orient_6.jpg` | EXIF orientation 6, in two albums |
| `p3_scene.jpg` | Display P3 profile |
| `alpha_scene.png`, `png_icc.png` | PNG with transparency, PNG with an ICC profile and a nested tag |
| `mesh-gradient-2000x1225.jpg` | Largest file, for size sorting and filters |
| `real.webp`, `clip.mp4` | Formats the compressor does not process |
| `archived.jpg`, `locked.jpg`, `trashed.jpg` | Archive, locked and trash states |
| `edited.jpg`, `external.jpg`, `live.jpg` with `live.mov`, `stack-primary.jpg` | Edited, external library, live photo, stack |
| `shared-album-photo.jpg` | Owned by another user, in an album shared with the owner |

The mock is stricter than a real server in three ways:

- It refuses every write request with status 501 and records it. A test can then assert that P0 sent no writes.
- It answers 501 for any search filter field or sort field it does not implement, so the client cannot depend on behaviour nobody has checked.
- It refuses a search that mixes the deprecated `page` and `order` fields with `filter`, `orderBy` or `cursor`. Spec 6.3 says not to mix them.

Two behaviours are guesses, and A04g must confirm them on the owner's server:

- The mock leaves locked and hidden assets out of a search unless the request asks for them.
- `featureLevel` from `GET /server/version` is 1. The document only says that this field was added in v4.0.0.

## Login cookie in mode B

Playwright's WebKit build for Windows sends same-origin cookies on a request made with `credentials: 'omit'`. Chromium and Firefox do not send them. `tests/browser/deployment.spec.js` records each browser's behaviour. In mode B that cookie is the Immich login session. The v4.0.0 document does not say whether a session cookie or an API key wins when a request carries both. The mock assumes the session wins, which is the worst case. A02's connection test must therefore call `GET /api-keys/me` and refuse to connect unless it returns the key's own permissions. That check proves that the key, not the cookie, authenticated the request. Safari on macOS and iOS must be checked by hand before the P0 gate.

## v4.0.0 facts that differ from the spec

- `GET /users/me` needs the `user.read` permission. Spec 6.2 does not list it among the read-only permissions.
- `GET /api-keys/me` returns the key's own permission list. The connection test reads it, so it never needs to probe routes to find missing permissions.
- `GET /server/ping` and `GET /server/version` need no authentication.
- The structured search (`filter`, `orderBy`, `cursor`) is in v4.0.0. Sorting by size uses `orderBy: { field: 'fileSizeInBytes' }`. The response has `nextCursor`, and `nextPage` is deprecated.
- `exifInfo.fileSizeInByte` is the file size field. Its type allows `null`, so the client must handle a missing size.
- `AssetResponseDto.duration` is an integer or `null` in v4.0.0.
