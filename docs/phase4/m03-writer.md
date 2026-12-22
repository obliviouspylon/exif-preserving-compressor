# M03: per-field changes, the writer and the read-back check

Date: 2026-12-22. Server mode with ExifTool only. ExifTool 13.70.

## Owner decisions (2026-12-22)

- M03 before M02b, the gallery-wide scan.
- Changes go into accepted compressed photos only. A photo kept as its original stays byte for byte. Writing into an uncompressed copy is metadata-only mode, ticket M04.
- Tag policy: write the field's main tag, and update every other place the file already holds that field, so no copy disagrees. No other new copies, and never IPTC in a PNG.
- Only capture date and time, UTC offset, location and description can be changed. Those are the values Immich lets the owner edit without writing them into the photo. Camera, lens, exposure and every other tag are kept exactly as they are, and the photo server refuses to write them.

Nothing is written to Immich. That waits for the A04g gate and tickets A07 to A11.

## What the user sees

Under the comparison in the compressor's "Embedded metadata" section is a form headed "Change the date, location or description in the compressed photo". It offers one choice per field:

- keep the file's value (the default);
- use Immich's value, for a photo opened from Immich while the library is connected;
- enter a value;
- remove it, when the file has one.

The editable fields are capture date and time, UTC offset, latitude and longitude, and description. The comparison still shows the other fields, read only.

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
| Description | `EXIF:ImageDescription`, which Immich reads first | `XMP-dc:Description` | The other, and `IPTC:Caption-Abstract` (JPEG only) |

Removing a field deletes every copy. Removing a position also removes its altitude. Other GPS tags, such as the GPS time stamp, stay.

A PNG keeps its offset inside the XMP date, so an offset needs a capture date in a PNG. Without one, the plan fails with that reason.

The engine's list (`ALLOWED_TAGS` in `server/metadata.mjs`) now holds only these 23 tags:
- the date, time and location tags;
- the three description tags;
- the IPTC character-set marker.

M03 added `IPTC:DateCreated`, `IPTC:TimeCreated` and `IPTC:CodedCharacterSet`. It removed the rating, keyword, orientation and pixel-size tags that M01b had listed.

IPTC text without a UTF-8 marker is read as Latin-1. An existing IPTC caption is updated in one of three ways:
- plain ASCII is written as it is;
- other text goes in as UTF-8 if the file is already marked UTF-8;
- if the file is not marked, other text goes in as UTF-8 with a new marker, but only when the file's other IPTC text is plain ASCII, so that text reads the same afterwards. Otherwise the plan fails with that reason.

IPTC dates never need the marker.

## The check

`static/js/metadata/write.js`, `applyPlan`, runs three calls to the photo server, about 0.6 to 0.8 s per photo:

1. Read the candidate.
2. Write the tags.
3. Read the result.

`checkWrite` then requires all of these:

- `imageDataSha256` is identical before and after;
- every planned field reads back with its value, and no copy in the file disagrees;
- no tag changed except:
  - the written ones;
  - `Composite` tags, which ExifTool works out and which are not in the file;
  - the block headers a write creates: `XMP-x:XMPToolkit`, `File:ExifByteOrder`, the IPTC record versions and the IPTC digests;
  - the pointers to where the thumbnail and an HDR gain map start (`IFD1:ThumbnailOffset`, `MPImage2:MPImageStart`), which move when a GPS block is added. Their length tags must not change.
- ExifTool reports no new warning about the written file. A warning the photo already had before the write does not count.

Only the candidate goes to the writer, never the source photo.

## A real phone photo

The owner gave a photo from a phone for testing. It is kept out of the repository, in `.cache/local-fixtures/phone.jpg`, and the tests that use it skip without it. It holds 126 tags:
- EXIF camera and exposure tags;
- a colour profile;
- XMP describing an Ultra HDR gain map;
- an MPF index;
- the gain map itself and a Samsung trailer, both stored after the main image.

The photo has no GPS position.

- Writing a date, location and description into the original changed only those tags and the two pointers above. Every other tag read back identical, the gain map and Samsung trailer included.
- Compressing it, before any metadata change, kept every tag in the EXIF, XMP, colour profile and MPF blocks. It lost what is stored after the main image: the 82 KB gain map (`Google:GainMapImage`) and the Samsung trailer (`Samsung:TimeStamp`, `Samsung:MCCData`). This loss predates Phase 4. The gain map is now kept, see the next section. The Samsung trailer is still dropped.

## The HDR gain map

An Ultra HDR photo is a normal JPEG followed by a second, smaller JPEG, the gain map. It records how much brighter each area should be on an HDR screen. The owner chose on 2026-12-22 to keep it.

`static/js/jpeg/gain-map.js` finds the gain map through the original's MPF index and checks that it is one, by its `hdrgm` XMP or its ISO 21496-1 segment. The worker then stores it directly after the new main image and corrects:

- the main image's size, and the gain map's position and size, in the MPF index;
- the gain map's `Item:Length` in the main image's XMP, when its size changed;
- the main image's `Item:Padding` in that XMP, which becomes 0.

An upright photo keeps its gain map byte for byte. Compression turns a rotated photo upright, so its gain map is turned the same way and encoded again at JPEG quality 95. Its own XMP and ISO segments, with the brightness settings, are copied.

On the owner's photo the main image stays the same size as before, the file grows by the gain map's 82,487 bytes, and ExifTool no longer warns. The gain map counts towards every size the app shows and towards the optimizer's trials.

Limits:

- Other images in the MPF index, such as previews and depth maps, are still dropped. When a gain map is kept, their entries are removed from the index. Without a gain map the index is copied unchanged, and M06 covers it.
- A gain map is not kept when the file has no MPF index or the gain map is cut short. The photo is then compressed as before, with no message.
- Nobody has compared the original and the compressed photo on an HDR screen yet.

## Limits

- An optimizer result for a photo with changes is encoded again at the optimizer's quality, then written. M05 will splice the tags into the trials instead.
- The CSV report and the summary do not list metadata changes yet. The manifest in M04 does.

## Tests

- `tests/unit/metadata-plan.test.js`:
  - only date, time, location and description are editable;
  - typed values;
  - the tags for each field in JPEG and PNG;
  - copies, offsets and removals;
  - the read-back check, with its failures, moved pointers and earlier warnings;
  - the IPTC caption's character-set rule;
  - real ExifTool round trips: every field, with an accented and Japanese description, into a JPEG and two PNGs, a JPEG with copies everywhere that is updated, given a new offset, then emptied, and the phone photo with every other tag compared.
- `tests/browser/metadata.spec.js`, in Chromium, Firefox and WebKit:
  - changes written, checked, and found in the downloaded ZIP by ExifTool;
  - a new change after approval returns the photo to pending;
  - a kept original is byte for byte the same;
  - a bad value is refused;
  - a PNG offset without a date fails with its reason, and discarding brings the candidate back;
  - Immich's date, offset and location written into a photo opened from Immich, with no write sent to Immich;
  - the phone photo compressed and given a date, location and description: every tag but those, the main image's size and the Samsung trailer reads back identical, and the gain map is byte for byte the same;
  - an axe scan with the form, an error and a result on screen.
- `tests/unit/gain-map.test.js`: the gain map copied byte for byte, both byte orders, a changed size, an extra preview image, damaged and ordinary files.
- `tests/browser/gain-map.spec.js`: an Ultra HDR photo through the compressor to the ZIP, and all eight EXIF orientations, with one picture as both the photo and the gain map so the two must match after turning.

The JPEG tests skip in WebKit builds without a canvas in workers, like the other compress tests.
