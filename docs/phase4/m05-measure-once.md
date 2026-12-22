# M05: metadata changes in the optimizer's trials

Before this ticket the optimizer ignored a photo's metadata changes. After it recommended a quality, the compressor encoded the photo again and wrote the changes into that file. The size the optimizer had measured was not the size of the file the user got.

Now every trial holds the changes:

1. ExifTool writes the changes into the first encoded photo, with the full read-back check from M03.
2. Every later JPEG trial takes the metadata blocks of that checked photo in place of its own (`replaceHeader` in `static/js/jpeg/extra-data.js`). All trials of one photo carry the same metadata, so the blocks fit. This needs no server call.
3. ExifTool reads the winner itself and runs the full check on it before the page shows a recommendation (`finish` in `static/js/optimizer/trials.js`). A winner that fails is an error, never a recommendation.

A search with several trials therefore costs one write. A PNG has one trial, which ExifTool writes directly.

- The trial cache key contains the changes, so trials with other metadata are never reused.
- Applying or discarding changes cancels a running optimization and drops a finished one, because its files hold the old metadata.
- The compressor loads the recommended file as it is. It no longer encodes again.

## A size ExifTool leaves behind

An Ultra HDR photo has an index (MPF) with the size of the main image and the place of its gain map. When ExifTool 13.70 changes metadata, it moves the gain map's place but leaves the main image's size at the old value. This was found here because spliced and written files differed by that number. It affected files written since M03: the pictures and the gain map were intact and in the right place, only that size was wrong.

`correctMainSize` now fixes the number after every write, before the read-back check. The check accepts a changed `MPImage1:MPImageLength` and no other length.

## Tests

- `tests/unit/extra-data.test.js`: the header swap, the index afterwards, and the corrected size.
- `tests/browser/metadata.spec.js`: an Ultra HDR photo with other phone data through the optimizer, one write counted, the recommended file equal byte for byte to the same quality written directly, and the gain map in the downloaded file.
