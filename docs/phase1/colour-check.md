# Colours in the compressed file

Checked 2026-12-24 in Playwright's Chromium and Firefox. No fault was found, and the app did not change.

A photo's numbers only have the right colours together with its colour profile. The worker asks the browser to decode without converting colours (`colorSpaceConversion: 'none'`) and copies the profile. If a browser converted the colours anyway, the profile would describe them wrongly.

`tests/browser/colour.spec.js` compresses a Display P3 and an Adobe RGB picture at quality 95 with the app's worker:

- JPEG, with the browser encoder and with MozJPEG;
- PNG converted to JPEG with both encoders, and to WebP;
- WebP;
- a PNG with a gamma value and no profile, converted to JPEG and WebP.

It takes the profile out of the original and the new file, so the browser shows the stored numbers. It then compares the mean colour of 10 x 10 pixel tiles, and the profile byte for byte.

| | Mean difference, of 255 | Largest tile |
|---|---|---|
| Compressed files, both browsers | 0.04 to 0.6 | 0.5 to 8, at sharp edges |
| A colour conversion, for comparison | 6 to 36 | 76 to 79 |

With the setting changed to `'default'`, all three tests fail in Chromium. Firefox gives the same numbers with both settings, because it does not convert colours when it decodes this way.

WebKit is not covered: the worker cannot compress there.
