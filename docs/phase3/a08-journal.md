# A08: journal, locks and backup

This ticket adds the record that a replacement writes as it runs, and the checks that must pass before one starts. The app still sends no write request to Immich.

## Files

| File | Job |
|---|---|
| `static/js/immich/journal.js` | The states of a replacement, writing one step, export and import |
| `static/js/immich/browser-guards.js` | Locks between tabs, persistent storage, room for the files |
| `static/js/immich/stage-store.js` | Changing one record, merging imported ones |
| `static/js/immich/replace-plan.js` | `readiness()`, the list of conditions on the review page |

## Journal

`recordStep()` writes one step in its own IndexedDB transaction with `durability: 'strict'` and resolves when it has committed. A09 will call it before each request and again with the answer. It checks the step against the stored record, so a step out of order is refused.

The original can reach the trash only from `VERIFIED`, and `VERIFIED` only from `VERIFYING`. A replacement that was paused or needs reconciliation has to pass `VERIFYING` again. A unit test checks this on the table of states.

An event keeps only the HTTP status, an asset ID, a step name and a message. Request headers and any other field are dropped.

## Export and import

The export is JSON with every record of the connected account. It holds file names, dates and locations, but no photos and no API key.

An import refuses the whole file when one record is damaged. The SHA-256 fingerprint of the Immich values must match, so changed values are found. Records of another account or server are counted and left out. A record of a started replacement is never replaced by one that did not start. The files are not in the journal, so an imported record says "Files missing" until the photo is prepared again.

## Locks

Preparing photos and importing a journal hold one Web Lock per browser profile. A second tab gets a message and does nothing. `withAssetLock()` is the lock for one original, which A09 will use.

## Storage and backup

The page asks the browser for persistent storage when photos are prepared. Firefox asks the user, and preparing goes on without waiting for the answer. Before storing, the page checks that the files fit with 10% to spare.

"Download originals (ZIP)" checks the SHA-1 of each stored original first. The browser does not report whether a download was saved, so the record holds only the time it was offered.

The original stays in the browser until its replacement is verified and the original is in the Immich trash (owner decision, 2026-12-22). A11 will delete it then.

## Conditions before a replacement

The review page lists each one as ready, a warning or blocked:

- the API key has the permissions a replacement needs;
- the trash is on, keeps photos for at least one day, and Immich is not in maintenance mode;
- no earlier replacement is unfinished;
- the Immich version is tested (warning);
- the browser keeps the data (warning);
- the originals were offered as a ZIP (warning).

`GET /server/features` and `GET /server/config` were added to the route list to read the trash settings. Neither needs a permission.

## Not built yet

Reading the state of an unfinished replacement back from Immich, the screen wake lock and the warning on closing the tab come with the first write request, in A09.
