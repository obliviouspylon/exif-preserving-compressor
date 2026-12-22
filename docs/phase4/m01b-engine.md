# M01b: the server metadata engine

Date: 2026-12-21. ExifTool 13.70 on Git for Windows' Perl 5.42, Windows 11.

The photo server reads and writes JPEG and PNG metadata with the ExifTool the user installed (S04). Nothing in the page uses it yet; M02 adds the comparison panel and M03 the verified writer, which checks every write with ExifTool's read-back.

## Routes

Both routes need no Immich key, because they see only the bytes the browser sends. They keep nothing. Without ExifTool both answer 503 with the reason from the start-up check.

`POST /api/metadata/read` takes the file as the body, sent as `image/jpeg`, `image/png` or `application/octet-stream`. It answers:

```json
{ "type": "image/jpeg", "tags": { "ExifIFD:DateTimeOriginal": "2019:06:12 14:30:00", "...": "..." }, "imageDataSha256": "c6cb80...", "warnings": [] }
```

Tags are ExifTool's `-json -a -G1 -s -n` output, so keys carry their group and values are numbers where ExifTool has them. `System:` tags describe the pipe, not the file, and are left out. ExifTool's warnings about the file are listed, not fatal, so a damaged file can still be inspected.

`POST /api/metadata/write` takes `multipart/form-data` with two fields: `file`, and `tags`, a JSON object such as `{ "EXIF:GPSLatitude": 43.6426, "EXIF:GPSLatitudeRef": "N", "XMP-dc:Description": null }`. It answers the written file. `null` deletes a tag, and a list replaces the old list.

Errors answer JSON `{ kind, message }`:

| Status | Kind | When |
|---|---|---|
| 400 | `bad-request`, `bad-tags`, `tag-not-allowed`, `bad-value` | The form or the tags are wrong |
| 403 | `cross-site` | `Sec-Fetch-Site` is not `same-origin`, or a real `Origin` is another host |
| 413 | `too-large` | The file is over 100 MB |
| 415 | `unsupported-type` | Not a JPEG or PNG by its bytes, or the wrong content type |
| 422 | `exiftool-failed` | ExifTool printed any message during a write, or could not read the file |
| 503 | `exiftool-unavailable`, `busy` | No ExifTool, or 32 requests already waiting |
| 504 | `timeout` | ExifTool took more than 60 s |

## Decisions

**A process per call (owner decision, 2026-12-21).** The spec asked for one long-running ExifTool (`-stay_open`) and for files to go through pipes only. Those conflict: a long-running ExifTool reads its commands from stdin, so the file cannot come through stdin too. Measured on a 1.5 MB JPEG, a process per call took about 150 ms per read and 240 ms per write; a long-running process with temp files took about 25 ms and 10 ms. The owner chose a process per call, so no photo is written to disk and the container stays read-only. At most 2 ExifTool processes run at once; others wait in a queue of 32. A crash or a damaged file affects only its own call.

**Only listed tags.** The caller names tags; it never sends ExifTool arguments. `ALLOWED_TAGS` in `server/metadata.mjs` lists the tags the app may write, each with a value check. M01b listed 26 tags for the canonical fields in Phase 4 section 4.4. Since M03 the list holds only 23 tags for date, time, location and description, plus the IPTC character-set marker (owner decisions 2026-12-22). Camera, lens, exposure, rating, keywords and every other tag cannot be written. For example, EXIF GPS takes a size from 0 to 90 or 180 plus a separate hemisphere, and XMP GPS takes signed degrees. Text refuses control characters other than tab and newline, and is at most 4,000 characters. M03 and M06 add tags as they need them.

**ASCII on the command line.** Every value goes to ExifTool as printable ASCII, with other characters written as HTML character references (`é` as `&#xe9;`), and ExifTool's `-E` option decodes them. The Windows `exiftool.exe` may read its command line in the system code page, which would garble other characters. Tests write German and French text and read it back, and check that Japanese and emoji become ASCII arguments.

**IPTC as UTF-8.** Writing an IPTC tag also sets `IPTC:CodedCharacterSet` to UTF-8, because IPTC text is Latin-1 otherwise.

**Messages fail writes.** Writes run with `-q`, which hides only ExifTool's information lines, and `-api NoMandatory=1`. Anything ExifTool prints to stderr fails the write with ExifTool's text.

**A read-back limit.** The written file may be at most 1 MB larger than the input, and a read's JSON at most 16 MB. Larger output stops ExifTool and fails the call, never returning a cut-off file.

## Findings for M03

A write that creates a new EXIF, XMP or IPTC block also adds tags that describe the block: `File:ExifByteOrder`, `XMP-x:XMPToolkit`, `IPTC:EnvelopeRecordVersion`, `IPTC:ApplicationRecordVersion`, `IPTC:CodedCharacterSet` and `File:CurrentIPTCDigest`. The before-and-after tag comparison in Phase 4 section 4.5 must allow these. `Composite:` tags are derived and change with their sources. The tests check that nothing else changes on a JPEG and on a PNG with an ICC profile, and that the ICC tags and the image-data hash stay the same.

In stay-open mode ExifTool's `-q` hides the `{ready}` line that marks the end of each command, so a future long-running engine must not use `-q`.

## Timing

Median of 3 runs, one ExifTool process per call, noisy test JPEGs drawn in Chromium at quality 92. The write sets a date and a GPS latitude.

| Size | File | Read | Write | Read back |
|---|---|---|---|---|
| 2 MP | 0.8 MB | 156 ms | 287 ms | 147 ms |
| 12 MP | 4.7 MB | 193 ms | 268 ms | 195 ms |
| 24 MP | 9.3 MB | 258 ms | 306 ms | 266 ms |

A checked write, which is a read, a write and a read back, takes 0.6 to 0.8 s. Perl's start-up is most of it. Linux in Docker may start Perl faster; not measured.

## Tests

- `tests/unit/metadata.test.js`: the tag list and value checks, escaping, the queue, each failure kind, and the routes with a stand-in engine. With the real ExifTool, which is in `.cache/tools` when downloaded for development, it covers writes on JPEG and PNG, a tag deletion, IPTC in UTF-8, and a damaged file that fails its write without stopping the next call.
- `tests/browser/deployment.spec.js`: a page writes and reads metadata through the photo server in Chromium, Firefox and WebKit, and a request marked as cross-site is refused.

## Not done

- No second, independent reader. The owner decided on 2026-12-21 that ExifTool's read-back is enough: the files are used locally and in Immich, which reads metadata with ExifTool itself.
- The `-stay_open` process is not built (see Decisions).
- ExifTool on `node:slim` Perl is not tested, because Docker is not installed (`manual-checks.md` section 2).
