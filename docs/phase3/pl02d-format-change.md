# PL02d: replacing a PNG by its JPEG or WebP

Built 2026-12-24. Tested against the mock Immich server. It also passed by hand on a real Immich server with a test user (2026-12-25).

A PNG from Immich that the user converted in the compressor can replace its original. The same format stays the default. The user picks the new format and confirms the list of what it cannot keep, as for a local file.

## What the app does

1. Before the upload, the app reads the PNG and the new file. Every block the new format has a place for (EXIF, XMP, the ICC profile, and the pixel density in a JPEG) must match. The size in pixels must match too.
2. The new file gets the name of the original in Immich with the extension `.jpg` or `.webp`. Immich takes the type of a photo from its extension.
3. The confirmation before the replacement says how many photos change from PNG to another format.
4. After the upload, Immich must record the new type, and the downloaded file must have that format.
5. Everything else works as for a photo that keeps its format: the albums, tags and other values are copied and checked, and the PNG goes to the trash.

If the file also got metadata changes, ExifTool's read-back covers the metadata, as for every photo with changes. The app then checks only the format of the new file.

## Returned originals

A PNG that a phone uploads again has another extension than its compressed photo. "Find returned originals" therefore also reads the note of a `.jpg` or `.webp` when a `.png` with the same base name is in the library.

## Limits

- Only a PNG can change its format.
- A PNG with EXIF, XMP or IPTC stored as text is left out only when that text is damaged or differs from its other metadata ([PNG text](png-text.md)).
- If Immich reads other camera values from the new file, the app stops after the copying and leaves both photos in Immich.
- A WebP that replaced a PNG can be opened again, and stays WebP ([WebP files](webp.md)).
