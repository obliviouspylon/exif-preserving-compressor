# The finish page

The last page of the compressor has one main button. For photos from Immich it is "Replace in Immich", and otherwise "Download ZIP". Everything else is under "Details".

The one-button replacement passed on a real Immich server with a test user (2026-12-23). The list of replaced photos passed there too.

## Files

| File | Job |
|---|---|
| `static/js/immich/replace-run.js` | Runs all steps for each photo, up to four photos at the same time |
| `static/js/immich/finish-ui.js` | The page, the confirmation and the tray |
| `static/js/immich/history.js`, `history-ui.js` | The list of replaced photos |
| `static/js/immich/replace-ui.js` | "Replacement details", with separate buttons for each step |

## One confirmation

The user confirms once. That covers the upload, the copied values and the move of the originals to the trash. The dialog names the number of photos, how long the originals can be restored, and that a phone may upload an original again. The longer notes are folded.

For each photo the app then prepares the files, uploads the new one, copies the Immich values, compares both photos and moves the original to the trash. The checks are the ones of [A09](a09-upload.md), [A10](a10-copy-values.md) and [A11](a11-trash.md). The browser stores only the files of the photos under way and of photos that are not finished.

A photo whose file changed after the confirmation is left out.

## Several photos at the same time

The dialog asks how many photos to replace at the same time, 1 to 4, and the browser remembers it. The default is 2. The steps of one photo stay in order: its original goes to the trash only after its own checks passed. Each photo has its own lock and its own record in the journal.

What changes with more photos at the same time:

- Immich gets more work at once: reading files, making previews and looking for faces. On a slow server more photos may end as "Waiting for Immich".
- After a fault no other photo starts, but up to three others may be halfway. They go on to their end. So a fault can touch up to four photos and not one.
- Each photo under way needs memory and browser storage for its original and its new file.
- The limit is 4, because a browser opens six connections to a server at most, and each photo reads several things at once.

The unit tests run two photos at once against the mock of Immich. Four at once passed on a real server with a test user, also with photos of one album (2026-12-23).

## What the user sees

During a run the page shows a bar for the whole batch. Below it are the picture and the name of each photo under way, and the step it is in.

| Result | Meaning |
|---|---|
| Replaced | The original is in the trash |
| Waiting for Immich | Immich has not read the new file or looked for faces yet. The app tries again every two minutes while it is open |
| Listed with "The original was not changed" | A check turned the photo down, or nothing was uploaded |
| Listed without that note | The new file is in Immich, and the original stays until the photo is finished |

"Try again" goes on where each photo stopped. It never uploads a file twice.

On every other page a tray at the bottom shows the progress. After a closed tab, it offers to finish the photos that were left behind, with a new confirmation. The same button is on each unfinished photo in the list, and under the message that stops a new batch. "Give up" beside it ends a replacement that fails the same way each time. It changes nothing in Immich, which then has both photos. It is offered only before the original goes to the trash. A photo that ended without a replacement says "Stopped, not replaced" with the reason, and has no such buttons. If Immich has lost the original meanwhile, "Save original" downloads the copy this browser still has, and removing that record under "Replacement details" asks first.

## Photos that are not replaced

A photo that a check turns down, such as a photo with comments in a shared album, leaves the compressor when the user goes to another page. A photo from Immich whose original the user accepted leaves whenever the user goes to the library or the start page or comes back to the compressor, also when nothing was replaced. The finish page still names it with the reason. A photo stays in the compressor when the run stopped before it, or when Immich or the connection failed, because it can be tried again.

## Replaced photos

The list below has every photo this browser started to replace for the connected account, the latest first. "Replaced photos" on the library page opens it too. Each row has a picture, the name, the date of the photo, the date of the replacement and a "Restore" button. Restoring takes that one original out of the Immich trash. The compressed photo stays in Immich too. An original that was restored in Immich itself can be replaced again.

- The list shows 15 photos on a page.
- The filter takes a part of the name, the status and the time of the replacement.
- "Clear the list" removes finished records after a confirmation, and changes nothing in Immich. Records stay when the photo is not finished, or when the checksum of its original is not saved in Immich yet. "Find returned originals" needs that checksum.
- After clearing, the app cannot restore those originals any more. Immich can, from its own trash page.

The list comes from the journal in this browser. It does not have photos replaced in another browser.

## Details

"Details" on the finish page has the sizes, the scores, the table and the CSV report. "Always show the details" keeps it open, and the browser remembers that.

"Prepare for Immich" under "Details", and "Replacement details" below the list of replaced photos, open the page with the separate steps, the records and the journal. The one-button replacement does not save a journal file by itself. If the browser's data is deleted in the middle of a run, the app cannot finish or restore those photos. The originals are then still in Immich or in its trash.

"Find returned originals" ([A11b](a11b-returned-originals.md)) is on the library page, and for videos on the video page.
