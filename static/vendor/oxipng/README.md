# oxipng for the browser

These files come unchanged from the npm package `@jsquash/oxipng` 2.3.0. That package builds oxipng 9 to WebAssembly.

- Source: https://www.npmjs.com/package/@jsquash/oxipng/v/2.3.0
- Tarball integrity: `sha512-aQ8wiEp6ztlTMXc+RMt/CG8crU3mEHDU+h+JYkIi6ctMhlh8+Ltj5XwQFfBuyzKYrp8NxaFW80Dp824bqjr+zA==`, the same value npm publishes.
- Only the single-thread build is kept, from `codec/pkg/`. The multi-thread build needs cross-origin isolation headers that GitHub Pages cannot send.

| File | From the package | SHA-256 |
| --- | --- | --- |
| `squoosh_oxipng.js` | `codec/pkg/squoosh_oxipng.js` | `ac29a688c0311c09a809e33d06c9702e84c9242169f81a04589d69a8ad6a782b` |
| `squoosh_oxipng_bg.wasm` | `codec/pkg/squoosh_oxipng_bg.wasm` | `5ea3e53c0b4fc1b4e8d1511d35b89329d9376bec75a9c4d3c054774487e5f9a3` |
| `LICENSE` | `LICENSE`, Apache License 2.0, for jSquash and the Squoosh wrapper | |
| `LICENSE.oxipng.md` | `codec/LICENSE.codec.md`, MIT License, for oxipng | |

The JavaScript file makes one network request: it fetches `squoosh_oxipng_bg.wasm` from this folder. The app's PNG worker loads it only when a PNG is compressed.

To update, download a new version, compare its integrity value with the one npm publishes, read the JavaScript file again, and replace the files and the checksums above.
