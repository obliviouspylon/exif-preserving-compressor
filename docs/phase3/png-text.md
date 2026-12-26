# Text stored in a PNG

Built 2026-12-24. Tested with the real ExifTool 13.70 and the mock Immich server. It also passed by hand on a real Immich server with a test user (2026-12-25).

JPEG and WebP have no place for the text chunks of a PNG. A converted PNG now keeps its text like this.

## Metadata stored as text

ImageMagick and other programs write EXIF, XMP and IPTC as hex digits under the name "Raw profile type". The app decodes them.

| In the PNG | JPEG | WebP |
|---|---|---|
| EXIF | EXIF | EXIF |
| XMP | XMP | XMP |
| IPTC | IPTC | The caption and keywords go into the XMP. Other fields are listed as lost |

If the PNG also has a real EXIF or XMP block, that one is used. An identical copy is dropped. A different one is kept as text.

## Other text

Every other text chunk goes into the XMP whole, as a list of keywords and texts in the namespace `urn:exif-preserving-compressor:png-text:1`. JPEG can hold at most 65,504 bytes of XMP in one segment. A text that does not fit is listed as lost before the user confirms.

## The description

With ExifTool on the photo server, the conversion dialog also offers to add the text to the description, where Immich can search it.

- The current descriptions from Immich and from the file stay, and the text goes below them. The dialog shows the result.
- Text that the description already contains is not repeated.
- Names such as `date:create` are left out, because ImageMagick writes them about the file. They are still in the XMP.
- A description holds at most 2,000 characters. Longer text is cut there. The XMP has all of it.
- The description is a metadata change like any other. ExifTool writes it and reads it back, and "Embedded metadata" shows it. Going back to PNG removes it again.

## Limits

- XML cannot hold some control characters. They become the replacement character in the XMP.
- A PNG from Immich is left out of the replacement when its "Raw profile type" text is damaged, or differs from its other metadata. Immich may read values from it that the new photo would lack.
