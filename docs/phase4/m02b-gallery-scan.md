# M02b: compare metadata in the gallery

The Immich library can now compare the metadata inside many originals with Immich's values. It needs the photo server with ExifTool. Without them these controls stay hidden.

1. Select photos and choose "Scan metadata". Two originals at a time are downloaded, checked against the checksum Immich records, read by ExifTool, and let go. Unsupported files are skipped.
2. Progress, failures and a "Cancel" button show below the gallery. Results found before cancelling stay. One failed photo does not stop the others. Above 2 GB of originals the page asks first.
3. A photo that differs gets the badge "Metadata mismatch". Its tooltip names the fields. No badge appears without a real comparison.
4. "Scanned" next to "Library" lists every photo compared since connecting, whatever the library search shows. The "Metadata" filter works in both views.

"Inspect embedded metadata" in the details drawer is the same comparison, so its result is recorded too.

## What counts as a mismatch

Only the four fields the app can write: capture date and time, UTC offset, location and description. A value on one side only counts, except for the offset. Immich guesses an offset when the file has none, so that would mark most older photos. An offset counts when both sides have one and they differ. The details drawer still lists every field.

Nothing is written to Immich, and nothing is saved. Disconnecting clears the results.

The "Highest rating" sort does not reorder the Scanned view, because ratings are not part of the loaded list.

## Also changed

The checkboxes on the gallery cards were 20 pixels wide. They are now 24, the WCAG 2.2 minimum.

## Tests

- `tests/unit/metadata-scan.test.js`: the mismatch rule, a failure among other photos, cancelling, and the filter.
- `tests/browser/metadata.spec.js`: a scan through the page, badges, the Scanned view, the filter, an axe check, no write reaching the mock Immich, and disconnecting.
