# M06: size tags and thumbnail of rotated photos

Many phones store a photo sideways with an EXIF orientation tag that tells viewers to turn it. Compression turns the pixels upright and sets that tag to 1. Until this ticket, the photo's width and height tags and its built-in thumbnail still described the sideways version.

`static/js/jpeg/upright-tags.js` now corrects them when the photo is loaded, before any encoding:

| What | Change |
|---|---|
| `IFD0:ImageWidth`, `ImageHeight` and `ExifIFD:ExifImageWidth`, `ExifImageHeight` | Swapped for orientations 5 to 8 |
| `XMP-tiff:ImageWidth`, `ImageHeight` and `XMP-exif:ExifImageWidth`, `ExifImageHeight` | Swapped for orientations 5 to 8 |
| The EXIF thumbnail (IFD1) | Turned, encoded again, with its own size and orientation tags |

Rules:

- A width and height pair changes only when it holds exactly the size stored in the file. Other values were not describing this image.
- Every edit is made in place, so each metadata block keeps its length. The optimizer's format check compares those lengths. A turned thumbnail that does not fit is encoded at a lower quality until it does.
- A thumbnail that is already upright, by its own orientation tag or its shape, is not turned.
- No camera tag is written (owner decision 2026-12-22).
- A photo that needs no turning is not touched.

It needs no photo server, so it also works on GitHub Pages.

PNG needed nothing. Compressing a PNG does not turn its pixels, so its `eXIf` orientation stays right, and converting a rotated PNG is refused.

## Limits

- `SubjectArea`, `SubjectLocation` and XMP face regions hold positions in the sideways photo. They are kept as they are.
- Preview positions inside maker notes are not corrected. Each camera maker stores them differently.

## Tests

- `tests/unit/upright-tags.test.js`: both byte orders, XMP sizes with different digit counts, tags that must stay, the thumbnail's place, and a thumbnail that is too large.
- `tests/browser/upright-tags.spec.js`: all eight orientations through the compressor, the thumbnail compared with the photo, and every other EXIF byte compared.
