# A02 and A03: Immich connection and library gallery

> **Changed 2026-12-21 (S02).** The browser no longer calls Immich. The photo server, `server/index.mjs`, passes the calls through, so deployment modes B and C, the typed server address and `reachability.js` are gone. [deployment.md](deployment.md) describes the current setup. This record is kept as written.

Date: 2026-12-19. Both tickets are read only. No code path in them sends a write request. The browser tests check the mock server's write log after browsing, and it stays empty.

## Connection (A02)

Code: `static/js/immich/client.js` and `static/js/immich/connection-ui.js`.

The connection test runs these steps in order and stops at the first failure:

1. `GET /api/server/ping` with no key. It shows whether the page can reach the server at all (A01b).
2. `GET /api/server/version` with no key. Version 4.0.0 is marked tested. Any other version, older or newer, connects with a warning that the app has not been tested with it. The owner always runs the latest stable release, so a new release shows this warning until its contract tests are added.
3. `GET /api/api-keys/me` with the key. This route answers only when the API key authenticated the request. Any other answer means Immich used something else, such as a login cookie that the browser sent despite `credentials: 'omit'`. The app then refuses to connect and says why. Playwright's WebKit build for Windows does this in deployment mode B.
4. The key's permissions are compared with the required list: `asset.read`, `asset.view`, `asset.download`, `album.read` and `user.read`. A missing one is named in the error. `server.about` and `tag.read` are optional.
5. `GET /api/users/me` gives the account. Its ID tells the user's own assets from assets in albums others shared.

A key with any permission that can change the library gets a warning that recommends a read-only key.

The key exists only inside the client module. The form field is cleared after a successful connection. "Remember the server address" stores only the address, under `immich.serverUrl` in localStorage. Disconnect aborts every request in flight, drops the key, and clears the gallery, its thumbnails and the selection. A test searches localStorage, sessionStorage, IndexedDB, cookies, the URL, the page HTML and the console for the key after connecting and after disconnecting.

Since 2026-12-25 the tab is called "Replace photos", the gallery shows photos only, and "Replace originals" is the default connection type. The tab "Replace videos" leads to the video tool (`../phase5/vc08-replace.md`). The "Replace originals" connection type allows uploads (`a09-upload.md`).

## Gallery (A03)

Code: `static/js/immich/gallery-model.js` (no DOM, unit tested) and `static/js/immich/gallery-ui.js`.

### Filters that cover the whole library

These go into the v4.0.0 `POST /search/metadata` request (`filter`, `orderBy`, `cursor`), so the server applies them before paging:

- Media type: photos, videos, or both.
- Albums, by UUID, with several allowed, or "only assets in no album".
- File size in MB. 1 MB is 1,048,576 bytes, the same unit as the rest of the app.
- Capture date. The dates are UTC days, because the v4.0.0 `takenAt` filter compares UTC times. The label says so.
- Favorites only, and include archived.
- Sort by size, capture date or rating.

Every request excludes trash, locked assets and hidden assets. Trash needs its own filter, `trashedAt: { eq: null }`: the owner's v4.0.0 server returned trashed photos to a structured search without it (2026-12-22). The client also drops any trashed asset a response still holds. Hidden assets include the video half of a live photo.

### Filters that cover only the loaded assets

The v4.0.0 search has no filter for MIME type, and a file name match is not needed on the server for P0. These run on the assets loaded so far:

- Format: JPEG, PNG, WebP, other. All but "other" are on by default.
- File name contains.
- Hide protected assets.
- Sort by file name, resolution or bytes per megapixel.

While not every page is loaded, a note under the toolbar says these apply only to the loaded assets. "Load all" fetches every remaining page; the note then disappears.

### Protection reasons

Each asset shows why it cannot be compressed and replaced in this version: video, a format other than JPEG, PNG or WebP, owned by another user, edited in Immich, external library, offline, in trash, or locked. Faces are not checked. That would need `face.read` and one request per asset, and it belongs to the P0 measurements (A04g).

### Paging, grid and thumbnails

- Pages hold 250 assets and load as the grid scrolls near its end. An asset that appears on a later page again keeps its first place.
- The grid renders only the rows near the visible area. A test with 1,212 assets checks that fewer than 120 cards are in the page.
- Thumbnails are fetched with the key header, because an `<img>` cannot send one. At most 6 load at once, and only for cards in view. The cache holds 400 object URLs and revokes the oldest that are not on screen.
- Changing a server filter cancels the requests of the old query.

### Selection

Click toggles one asset; shift-click sets a range in the order shown. A selection survives filter changes and new pages. The bar counts selected assets, their total size from Immich's reported sizes, assets with an unknown size, selected assets hidden by the current filters, and unsupported ones. "Open in compressor" downloads the supported selected assets into the compressor; see [a04-download.md](a04-download.md).

### Details drawer

The drawer loads `GET /assets/{id}`, `GET /albums?assetId=` and the preview-size thumbnail. It shows the file, the Immich capture time and time zone, location, description, rating, favorite, visibility, albums, tags and the protection reasons.

## Checked on a real server

The owner checked the connection, gallery and download on their own Immich 4.0.0 server on 2026-12-22, and every check passed. "Load all" loaded the whole library. The list still held trashed photos. After the filter was fixed, the owner confirmed on 2026-12-23 that a trashed photo is no longer listed.

## Not done

- Safari on macOS and iOS: not tested. Playwright's WebKit build for Windows refuses mode B because it sends the login cookie, so the WebKit browser tests use mode C.
