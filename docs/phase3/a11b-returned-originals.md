# A11b: find returned originals

A phone that still has a photo may upload the original again after Immich has emptied its trash. Immich refuses the file while it is in the trash, and the app cannot make it refuse the file later. So the app finds such originals afterwards and moves them to the trash when the user confirms it.

It passed on a real Immich 4.0.0 server on 2026-12-23, with a test user who has seven photos. A returned original was found, left out while it was in an album, and moved to the trash afterwards. The check for an original that is found without this browser's records, or a day later, passed too. The search took less than half a second. It has not been timed on a large library.

## Files

| File | Job |
|---|---|
| `static/js/immich/origin-mark.js` | The note on each compressed photo that says which original it came from |
| `static/js/immich/returned.js` | The search, the comparison of a pair, and the move to the trash |
| `static/js/immich/returned-ui.js` | The "Find returned originals" window of the library page |

It needs no permission beyond the ones of A11.

The library page searches photos only. The video page has the same window for videos, which runs on the video server with the same code (`video/returned.mjs`, [VC08](../phase5/vc08-replace.md)).

## The note

Right before an original goes to the trash, the app saves a note on the new photo with `PUT /assets/{id}/metadata` and reads it back. The key is `exif-preserving-compressor.original`. The value holds the original's SHA-1, size and asset ID, and the new file's SHA-1. Immich does not show it.

If Immich does not keep the note, the replacement goes on, because the journal holds the same values. "Find returned originals" adds missing notes for the photos this browser replaced, also those replaced before this ticket. It does that only in a "Replace originals" connection.

## The search

The v4.0.0 API cannot list the photos that carry a note, and asking for the note of every photo would take one request each. The app does this instead:

1. It reads the list of photos, 1,000 per request. Each entry has the checksum.
2. It takes the pairs of original and new file from this browser's journal.
3. For other photos, it reads the note only where two or more photos have the same file name. An original comes back under the file name its compressed photo has. A converted PNG differs in its extension, so a `.jpg` or `.webp` next to a `.png` of the same base name counts too ([PL02d](pl02d-format-change.md)). An `.mp4` next to a `.mov` counts in the same way.
4. A photo is a returned original when its checksum equals the one in a journal record or note, and the compressed photo is still there with the checksum recorded for it.

An original that has its first asset ID is not listed, because the user restored it. Photos in the locked folder and in external libraries are not searched.

A photo that was renamed in the meantime is found only by the browser that replaced it.

## What is left out

An original is listed but not moved when it has something the compressed photo lacks:

- an album, a tag or a shared link, or it is the cover of an album;
- a favorite, archived, a rating or a description that differs;
- a face marked by hand;
- a stack;
- any reason that also blocks a replacement, such as a comment in a shared album.

The original's own file may hold a description or rating that the user changed or removed in Immich before the replacement. Such an original is left out too, and the user can remove it in Immich.

Another date or location is shown and does not keep the original, because the compressed photo's value stays. People that Immich recognised by itself do not count either.

## The move

The user can untick photos and confirms the rest. Right before each move the app reads the trash settings, compares both photos again and asks Immich for a preview of the compressed photo. It sends the same request as A11, for one photo, and reads the result back. After an unexpected result it stops.

There is no journal for this step. If it is interrupted, a new search shows what is left. A moved original can be restored in Immich.
