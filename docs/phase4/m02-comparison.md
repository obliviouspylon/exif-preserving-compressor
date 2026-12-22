# M02: embedded metadata comparison

Date: 2026-12-21. Server mode with ExifTool only. Read only: nothing in M02 changes a file or Immich.

## Scope

The owner chose a read-only first step on 2026-12-21:

- M02 reads a photo's metadata, turns it into plain fields, and shows it in two places.
- The per-field choices (keep the file's value, use Immich's, type one, clear, skip) and the proposed-output column come with the writer in M03.
- The gallery-wide `Scan metadata` action, `Scanned` tab, `Metadata` filter and mismatch badge are ticket M02b.

## Where it shows

**The compressor.** An "Embedded metadata" section sits under "Advanced statistics". It reads the original file, never the candidate, and only when the section is open. The page remembers whether it was open. One read per photo is kept for the session. For a local file it lists the file's values. For a photo opened from Immich it also shows Immich's values and a status, while the library is connected.

**The Immich details drawer.** "Inspect embedded metadata" downloads the original through the same verified path as "Open in compressor" (size, SHA-1, file signature), reads it, and compares it with the asset record the drawer already loaded. The drawer is narrow, so each field becomes a stacked block with its column names.

Neither appears in browser-only mode or when the photo server has no working ExifTool.

## Fields

`static/js/metadata/normalize.js` reads these from ExifTool's `-G1 -n` tags and from Immich's asset record:

| Field | In the file | In Immich | Compared as |
|---|---|---|---|
| Capture date and time | `ExifIFD:DateTimeOriginal`, then XMP `DateTimeOriginal`, XMP `photoshop:DateCreated`, IPTC date and time | `localDateTime`, the wall-clock time | Wall-clock time at the precision both have |
| UTC offset | `ExifIFD:OffsetTimeOriginal`, then an offset carried by an XMP or IPTC date | `exifInfo.timeZone`: an IANA name worked out for that date, or `UTC+2` | Exact |
| Latitude and longitude | EXIF GPS with its N/S and E/W tags, then XMP GPS | `exifInfo.latitude`, `longitude` | Within 0.00001° each. Zero is a position |
| GPS altitude | EXIF GPS altitude and its reference | Not reported | |
| Description | XMP `dc:description`, EXIF `ImageDescription`, IPTC caption | `exifInfo.description` | Trimmed, Unicode NFC |
| Rating | XMP `Rating`, then the Windows `Rating` tag | `exifInfo.rating` | Exact. -1 is "Rejected", 0 "Unrated" |
| Keywords | XMP `dc:subject`, IPTC `Keywords` | Tag names; for nested tags such as `Places/Lisbon`, the last part | Sorted set |
| Camera | `Make` and `Model`, without the make repeated | `make`, `model` | Case-insensitive |
| Lens | `LensModel`, then XMP `aux:Lens` | `lensModel` | Case-insensitive |
| Exposure | Exposure time, f-number, ISO, focal length | The same; exposure time as text such as `1/125` | Within 2%, ISO exact |
| Orientation | EXIF `Orientation`, then XMP | `exifInfo.orientation` | Exact |
| Pixel dimensions | The real size, and the size the EXIF block claims | `width`, `height` | Exact |
| Colour profile | ICC description, a PNG `sRGB` chunk or a PNG gamma | Not reported | |

When two tags in the file disagree, for example an EXIF date one minute from the XMP date, the field is marked with an asterisk and a note names both tags. The first tag in the list above is the value shown.

Statuses: `Match`, `Conflict`, `Missing in file`, `Missing in Immich`, `Unknown` (Immich does not report it, or the key lacks `tag.read`) and `Not set` (in neither). When the file has no date, the note says Immich may have taken its date from the file's timestamps. Immich v4.0.0 does not say where a date came from.

The panel also shows the image-data SHA-256 and every tag ExifTool found, in a list the keyboard can scroll.

## Findings for M03

- ExifTool warns "Creating non-standard IPTC in PNG" when asked to write IPTC into a PNG, and the M01b engine fails the write on that warning. M03 must not offer IPTC fields for PNG; XMP holds the same values.
- A file can hold the same field in several places that disagree, as above. Section 4.5 asks the writer to write all of them consistently.

## Tests

- `tests/unit/metadata-normalize.test.js`:
  - date forms, precision, fractions and zero dates;
  - Immich time zones, including summer and winter time in Lisbon and the half-hour offset in India;
  - each field from real tag names;
  - southern, western and zero positions;
  - conflicts inside a file, and a stale EXIF size;
  - every status.
- `tests/browser/metadata.spec.js`, in Chromium, Firefox and WebKit:
  - a local file's panel;
  - no panel in browser-only mode or without ExifTool;
  - the drawer comparison against the mock Immich server, with no write sent;
  - a photo opened from Immich showing both columns;
  - an axe WCAG A and AA scan of both views.
