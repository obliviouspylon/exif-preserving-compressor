# MozJPEG for the browser

These files come unchanged from the npm package `@jsquash/jpeg` 1.6.0. That package holds a WebAssembly build of MozJPEG, Mozilla's JPEG encoder.

This software is based in part on the work of the Independent JPEG Group.

- Source: https://www.npmjs.com/package/@jsquash/jpeg/v/1.6.0
- Tarball integrity: `sha512-zwN46Awh1VM6gXlIcALwb5WzqK5H2e6+Awcs1QP8AvS8ohsK/sbE4esvmH4jhlhW7+CgiUUww66vg0aTnlSIMA==`, the same value npm publishes.
- Only the encoder is kept, from `codec/enc/`. The browser decodes.

| File | From the package | SHA-256 |
| --- | --- | --- |
| `mozjpeg_enc.js` | `codec/enc/mozjpeg_enc.js` | `93d3b28a4c9d3278acbbe0e23ff244ec3a6bfb13e51647b87eea311a8d747694` |
| `mozjpeg_enc.wasm` | `codec/enc/mozjpeg_enc.wasm` | `24d4177f1c4963e2058b107189249651c61fdef125570e79b1dfb63c8bb49326` |
| `LICENSE` | `LICENSE`, Apache License 2.0, for jSquash and the Squoosh wrapper | |
| `LICENSE.libjpeg-turbo.md` | `codec/LICENSE.codec.md`, for libjpeg-turbo, which MozJPEG is built on | |

The JavaScript file makes one network request: it fetches `mozjpeg_enc.wasm` from this folder. The app's worker loads it only when MozJPEG is switched on.

To update, download a new version, compare its integrity value with the one npm publishes, read the JavaScript file again, replace the files and the checksums above, and measure the search curve again (`docs/phase4/mozjpeg.md`).
