# Phase 4 release notes: metadata changes

Phase 4 lets the user write four fields into a photo: capture date and time, UTC offset, location and description. It needs the photo server and an installed ExifTool. Every other tag stays as it is.

## What shipped

| Ticket | What | Notes |
|---|---|---|
| M01b | The server engine around ExifTool | [m01b-engine.md](m01b-engine.md) |
| M02, M02b | The file compared with Immich, for one photo and for a selection | [m02-comparison.md](m02-comparison.md), [m02b-gallery-scan.md](m02b-gallery-scan.md) |
| M03 | Changes per field, written and read back | [m03-writer.md](m03-writer.md) |
| M04 | Metadata-only mode | [m04-metadata-only.md](m04-metadata-only.md) |
| M05 | One write for a whole optimization | [m05-measure-once.md](m05-measure-once.md) |
| M06 | Size tags and thumbnail of rotated photos | [m06-upright-tags.md](m06-upright-tags.md) |
| M07 | The tests below | This page |

## Test matrix

| Spec 4.7 test | Where |
|---|---|
| EXIF orientations 1 to 8, Display P3, Adobe RGB, PNG with alpha, palette, 16 bits | `tests/unit/metadata-plan.test.js`: every kind of file takes all four fields, and one field alone changes nothing else |
| Files without EXIF, PNG with ICC or gamma | Same file |
| Zero, southern and western positions, EXIF and XMP that disagree, fractions of a second | `metadata-normalize.test.js`, `metadata-plan.test.js` |
| Missing offset, summer and winter time | `metadata-normalize.test.js` |
| Accents, Japanese text and line breaks in a description | `metadata-plan.test.js` |
| Maker notes | A phone photo that is not in the repository. Its tests skip when the file is missing |
| Damaged files | `tests/unit/metadata.test.js` |
| Metadata only: the same image data and the same pixels | `tests/browser/metadata.spec.js` |
| ExifTool found in three ways, missing, failing or old | `tests/unit/exiftool.test.js` |
| The optimizer's trials equal a direct write | `tests/browser/metadata.spec.js` |
| End to end with Immich | `tests/browser/replace.spec.js`: Immich's values are written into a photo, the photo is replaced, and ExifTool finds them in the file the mock Immich server holds |

Ratings and keywords are not in the matrix, because the app does not write them. The spec also asks for a long-running ExifTool process that recovers from a damaged file. The app starts one process per call instead, and a test checks that a call after a damaged file works.

The tests with the real ExifTool skip on a computer without `.cache/tools`.

## Not done

- The Docker checks. They are in `manual-checks.md`.
- The baseline tag. It waits for the Docker checks.

The end-to-end test on a real Immich server passed by hand on 2026-12-25, with a test user. The date, location and description changed in Immich were in the file of the new photo.
