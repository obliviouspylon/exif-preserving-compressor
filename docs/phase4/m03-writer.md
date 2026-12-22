# M03: per-field changes, the writer and the read-back check

Date: 2026-12-22. Server mode with ExifTool only. ExifTool 13.70.

## Owner decisions (2026-12-22)

- M03 before M02b, the gallery-wide scan.
- Changes go into accepted compressed photos only. A photo kept as its original stays byte for byte. Writing into an uncompressed copy is metadata-only mode, ticket M04.
- Tag policy: write the field's main tag, and update every other place the file already holds that field, so no copy disagrees. No other new copies, and never IPTC in a PNG.

Nothing is written to Immich. That waits for the A04g gate and tickets A07 to A11.

## What the user sees

Under the comparison in the compressor's "Embedded metadata" section, "Change fields in the compressed photo" offers one choice per field:

- keep the file's value (the default);
- use Immich's value, for a photo opened from Immich while the library is connected;
- enter a value;
- remove it, when the file has one.

The editable fields are capture date and time, UTC offset, latitude and longitude, description, rating and keywords. Camera, lens, exposure, orientation, size and colour stay as they are. M06 fixes stale size and orientation tags.

"Apply changes" checks each typed value first. A bad value is marked, described and focused, and nothing is written. The section's heading shows the number of changes.

Applying changes drops the photo's candidate, score and any approval of it, because the plan is part of the candidate (must-have 6). The compressor then encodes the photo, writes the plan, and checks the result before it shows the candidate. The section lists each field as ExifTool read it back. If the write or the check fails, the section shows the reason, the size badge says "Metadata not written", and the candidate cannot be approved until the changes are fixed or discarded.

The Immich details drawer stays read only.

## Tags

`static/js/metadata/plan.js`, `buildTags`. "Main" is written always. "Copy" is written only when the file already holds that tag.

| Field | JPEG main | PNG main | Copies |
|---|---|---|---|
| Capture date and time | `EXIF:DateTimeOriginal` | `XMP-exif:DateTimeOriginal`, with the offset | The other of those two, `XMP-photoshop:DateCreated`, `IPTC:DateCreated` and `TimeCreated` (JPEG only). `SubSecTimeOriginal` is removed, because it belongs to the old time |
| UTC offset | `EXIF:OffsetTimeOriginal` | Inside `XMP-exif:DateTimeOriginal` | Every XMP or IPTC date takes the new offset and keeps its own time |
| Latitude and longitude | EXIF GPS size and hemisphere | `XMP-exif` signed degrees | The other form. Zero is a position, written N and E |
| Description | `EXIF:ImageDescription` | `XMP-dc:Description` | The other, and `IPTC:Caption-Abstract` (JPEG only) |
| Rating | `XMP-xmp:Rating` | `XMP-xmp:Rating` | The Windows `IFD0:Rating` and `RatingPercent`. "Rejected" (-1) removes them, because they have no such value |
| Keywords | `XMP-dc:Subject` | `XMP-dc:Subject` | `IPTC:Keywords` (JPEG only), at most 64 bytes each |

Removing a field deletes every copy. Removing a position also removes its altitude. Other GPS tags, such as the GPS time stamp, stay.

A PNG keeps its offset inside the XMP date, so an offset needs a capture date in a PNG. Without one, the plan fails with that reason.

M03 added four tags to the engine's list: `IPTC:DateCreated`, `IPTC:TimeCreated`, `EXIF:Rating` and `EXIF:RatingPercent`.

## The check

`static/js/metadata/write.js`, `applyPlan`, runs three calls to the photo server, about 0.6 to 0.8 s per photo:

1. Read the candidate.
2. Write the tags.
3. Read the result.

`checkWrite` then requires all of these:

- `imageDataSha256` is identical before and after;
- every planned field reads back with its value, and no copy in the file disagrees;
- no tag changed except the written ones, `Composite` tags (ExifTool works them out, they are not in the file) and the block headers a write creates: `XMP-x:XMPToolkit`, `File:ExifByteOrder`, the IPTC record versions, `CodedCharacterSet` and the IPTC digests;
- ExifTool reports no warning about the written file.

Only the candidate goes to the writer, never the source photo.

## Limits

- An optimizer result for a photo with changes is encoded again at the optimizer's quality, then written. M05 will splice the tags into the trials instead.
- The CSV report and the summary do not list metadata changes yet. The manifest in M04 does.

## Tests

- `tests/unit/metadata-plan.test.js`:
  - typed values;
  - the tags for each field in JPEG and PNG;
  - copies, offsets and removals;
  - the read-back check, with its failures;
  - real ExifTool round trips: every field into a JPEG and two PNGs, and a JPEG with copies everywhere that is updated, given a new offset, then emptied.
- `tests/browser/metadata.spec.js`, in Chromium, Firefox and WebKit:
  - changes written, checked, and found in the downloaded ZIP by ExifTool;
  - a new change after approval returns the photo to pending;
  - a kept original is byte for byte the same;
  - a bad value is refused;
  - a PNG offset without a date fails with its reason, and discarding brings the candidate back;
  - Immich's values written into a photo opened from Immich, with no write sent to Immich;
  - an axe scan with the form, an error and a result on screen.

  The JPEG tests skip in WebKit builds without a canvas in workers, like the other compress tests.
