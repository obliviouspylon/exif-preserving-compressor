# Third-party files

The page serves these files, which this project did not write. It loads nothing from another site. `tests/unit/immich-deployment.test.js` compares each file with its checksum here and fails when an unlisted program, font or image appears in `static/`.

| File | What it is | Source | Version | Licence | SHA-256 |
|---|---|---|---|---|---|
| `static/jszip.min.js` | Writes and reads ZIP files | https://github.com/Stuk/jszip | 3.10.1 | MIT | `acc7e41455a80765b5fd9c7ee1b8078a6d160bbbca455aeae854de65c947d59e` |
| `static/vendor/mozjpeg/mozjpeg_enc.js` | Loads the MozJPEG encoder | npm `@jsquash/jpeg` | 1.6.0 | Apache-2.0 | `93d3b28a4c9d3278acbbe0e23ff244ec3a6bfb13e51647b87eea311a8d747694` |
| `static/vendor/mozjpeg/mozjpeg_enc.wasm` | MozJPEG | npm `@jsquash/jpeg` | 1.6.0 | Apache-2.0, and `LICENSE.libjpeg-turbo.md` | `24d4177f1c4963e2058b107189249651c61fdef125570e79b1dfb63c8bb49326` |
| `static/vendor/oxipng/squoosh_oxipng.js` | Loads oxipng | npm `@jsquash/oxipng` | 2.3.0 | Apache-2.0 | `ac29a688c0311c09a809e33d06c9702e84c9242169f81a04589d69a8ad6a782b` |
| `static/vendor/oxipng/squoosh_oxipng_bg.wasm` | oxipng 9 | npm `@jsquash/oxipng` | 2.3.0 | MIT | `5ea3e53c0b4fc1b4e8d1511d35b89329d9376bec75a9c4d3c054774487e5f9a3` |
| `static/fonts/outfit-latin.woff2` | Outfit font | Google Fonts | v15 | OFL-1.1 | `6c18d579fd87c3776be068b762cbc83fde3acb543d49eabd3ade842eb987e887` |
| `static/fonts/outfit-latin-ext.woff2` | Outfit font | Google Fonts | v15 | OFL-1.1 | `0f53d1c03b3918d744a843b5039001ee31695ca1e255e3914188df81beb461e9` |
| `static/samples/mesh-gradient-2000x1225.jpg` | The sample photo | Supplied by the owner of this project | | not recorded | `3bf020e33077d8e940f2d2b218543e548608ca95684784537b5b878f44c20acc` |

The checksum of `jszip.min.js` is for the file with LF line endings, as git stores it. The checksums of the two npm packages were compared with npm when they were added; the README in each `static/vendor/` folder has the steps. The other checksums record the files as they were committed and have not been compared with their publishers.

`static/js/ssimulacra2.js` is this project's own port of the ssimulacra2 Rust crate 0.5.1 (BSD-2-Clause). ExifTool is not included: whoever runs the photo server installs it (`docs/phase3/deployment.md`).

To update a file, replace it, change its row, and run `npm run test:unit`.
