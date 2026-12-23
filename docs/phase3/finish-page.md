# The finish page

The last page of the compressor has one main button. For photos from Immich it is "Replace in Immich", and otherwise "Download ZIP". Everything else is under "Details".

The one-button replacement has run against the mock of Immich v4.0.0 only, not on a real server yet. The steps it runs passed there one by one (A09 to A11).

## Files

| File | Job |
|---|---|
| `static/js/immich/replace-run.js` | Runs all steps for each photo, one photo after the other |
| `static/js/immich/finish-ui.js` | The page, the confirmation and the tray |
| `static/js/immich/replace-ui.js` | "Replacement details", with separate buttons for each step |

## One confirmation

The user confirms once. That covers the upload, the copied values and the move of the originals to the trash. The dialog names the number of photos, how long the originals can be restored, and that a phone may upload an original again. The longer notes are folded.

For each photo the app then prepares the files, uploads the new one, copies the Immich values, compares both photos and moves the original to the trash. The checks are the ones of [A09](a09-upload.md), [A10](a10-copy-values.md) and [A11](a11-trash.md). One photo is finished before the next one starts, so the browser stores only the files of the current photo and of photos that are not finished.

A photo whose file changed after the confirmation is left out.

## What the user sees

| Result | Meaning |
|---|---|
| Replaced | The original is in the trash |
| Waiting for Immich | Immich has not read the new file or looked for faces yet. The app tries again every two minutes while it is open |
| Listed with "The original was not changed" | A check turned the photo down, or nothing was uploaded |
| Listed without that note | The new file is in Immich, and the original stays until the photo is finished |

"Try again" goes on where each photo stopped. It never uploads a file twice. "Restore originals" takes the originals of this run out of the trash. The compressed photos stay in Immich too.

On every other page a tray at the bottom shows the progress. After a closed tab, it offers to finish the photos that were left behind, with a new confirmation.

## Details

"Details" on the finish page has the sizes, the scores, the table and the CSV report. "Always show the details" keeps it open, and the browser remembers that.

"Prepare for Immich" under "Details", and "Replacement details" on the library page, open the page with the separate steps, the records and the journal. The one-button replacement does not save a journal file by itself. If the browser's data is deleted in the middle of a run, the app cannot finish or restore those photos. The originals are then still in Immich or in its trash.

"Find returned originals" ([A11b](a11b-returned-originals.md)) is on the library page.
