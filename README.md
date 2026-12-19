
## AI Disclaimer

> [!NOTE]
> This application has been fully rebuilt, redesigned, and optimized client-side by an AI assistant (**Antigravity**). Please verify binary segment copying behavior when testing with unsupported or non-standard file formats.

# EXIF-preserving Photo Compressor (Browser-Only)

A 100% client-side, browser-only Single Page Application (SPA) for compressing photos while preserving metadata and color profiles locally. 

Because all operations occur entirely in your browser, **your photos never leave your machine**, uploads/downloads are instantaneous, and there is no backend CLI dependency on tools like `exiftool`, `jpegoptim`, or `optipng`.

---

## Key Features

### 1. Synced Comparison Wizard
* **Dual splitscreen view:** Compare the original image on the left and the compressed preview on the right.
* **Synchronized Zoom & Pan:** Panning or scrolling (mouse wheel) on either pane translates and scales both images in perfect lockstep. **Zooming is mouse-centered** (zooms toward your cursor).
* **Manual Page Width Toggle:** Dynamically cycle the workspace width between **Standard** (1200px), **Wide** (1600px), and **Full Screen** (100% fluid) to utilize your widescreen monitors fully. The choice is saved in `localStorage`.
* **Vertical Workspace Resizer:** Drag the bottom-right edge of the photo comparison pane vertically to manually change the viewport height (resizable from 350px to 85vh) to match any photo's aspect ratio.
* **Dynamic Layout Toggle:** Switch the desktop wizard layout on the fly between a vertical *Left Sidebar* filmstrip (Lightroom-style queue management) and a horizontal *Filmstrip Underneath* layout (which maximizes comparison viewports to full container width for detailed inspections). The choice is persisted in `localStorage`.
* **Two-Row Filmstrip Progress Board:** Visualizes status queue divided into *Remaining Queue* and *Reviewed & Accepted*. Photos shift dynamically between rows as decisions are made.
* **Batch Auto-Accept:** An "Accept All Optimal" option processes all remaining items in the background and selects the smaller size automatically.
* **Confirmation Guard:** Explicitly confirm your choice ("Accept Original" or "Accept Compressed") for each image before proceeding to compilation.

### 2. Client-Side Compression & Metadata Splicing
* **Multithreaded Architecture:** Offloads metadata parsing, orientation adjustments, Canvas recompression, and ZIP compilation to a background Web Worker (`worker.js`), ensuring a 60 FPS main thread.
* **Concurrent Uploading:** Parallelizes initial file reading and worker metadata analysis (up to 4 concurrent files) to load large batches of files instantly.
* **JPEG Compression:** Handled via HTML5 Canvas.
* **PNG Optimization:** Handled losslessly via Canvas.
* **Local Splicing Engine:** Wrote custom binary parsers in JS that extract raw metadata blocks (`APP` segments for JPEG, chunk types like `iCCP`/`pHYs`/`tEXt`/`zTXt` for PNG) from the original file and inject them back into the canvas-generated output.
* **EXIF Double-Rotation Fix:** Normalizes the TIFF EXIF Orientation tag (`0x0112`) to `1` (normal) in-place on the output JPEG to counteract the browser's native canvas auto-rotation. When that tag exists, an XMP `tiff:Orientation` value is also set to `1`, so XMP-aware readers such as ExifTool do not rotate the image a second time.
* **Colour profile preservation:** Images are decoded without colour management (`colorSpaceConversion: 'none'`), so the encoder receives the original raw pixel values. The original ICC profile (JPEG APP2, PNG `iCCP`) and PNG colour chunks (`sRGB`, `gAMA`, `cHRM`, `cICP`) are then spliced back, which keeps sRGB, Display P3, Adobe RGB and other profiles labelled correctly.
* **Same-format output:** Only JPEG and PNG files are accepted. The real format is detected from the file signature, and the output always keeps that format. Other files, including ones dropped onto the page, are skipped with a message.
* **Smart Quality Guard:** The JPEG quality slider is color-coded (Yellow for < 80, Green for 80-85, Red for > 85) to guide you. Max quality is capped at `85` by default to prevent inefficient file sizes; check the toggle underneath to unlock.

### 3. Comparison and scoring

* **Three comparison modes:** Side by side, Slider and Difference. All three share one zoom and pan. The mode is remembered.
* **Slider:** Drag the divider, or focus it and use the arrow keys, Home and End. Dragging elsewhere pans.
* **Difference:** A grey map of the absolute RGB difference with a gain of 1× to 32×. Changing the gain redraws the map and starts no new encode.
* **SSIMULACRA 2 score:** The main similarity score, 0 to 100, with a quality band such as "very high quality". It reacts to banding that SSIM misses. The score is a JavaScript port of the `ssimulacra2` Rust crate 0.5.1 and stays within 0.35 points of it on the test fixtures. Luma SSIM is shown as a second value.
* **Preview, then full resolution:** Large images get a preview score at 1600 px first, then the full-resolution score. Accept Compressed waits for the full score. If an image cannot be scored, the reason is shown instead of a number.
* **Advanced statistics:** Exact-pixel share, mean and maximum RGB error, PSNR, alpha handling, candidate identity (SHA-256) and timings.
* **Summary report:** The summary lists each image's score, and a CSV report records the candidate, its score and the decision.
* **Sample image:** "Try a sample image" on the upload page adds a smooth colour gradient that shows banding at low quality.
* **Limits:** An image above the browser's canvas limit shows "Too large for this browser". A file the browser cannot decode says so and gets no score. In Firefox, files with an ICC profile get a warning, because Firefox does not apply colour profiles when it decodes them for comparison.

---
## Github Pages
https://obliviouspylon.github.io/exif-preserving-compressor/static/

---
## Run Locally

Serve the static files using Python's built-in HTTP server:

```bash
# Start local development server via Docker
docker compose up --build
# Or run with python locally (no dependencies required)
python -m http.server 8080 --directory static
```

Open http://localhost:8080

---

## Development and tests

The site has no build step. The tools below are for development only and install inside the repository (`node_modules` and `.cache`).

```bash
npm install
npm run browsers:install   # Chromium, Firefox and WebKit for Playwright
npm test                   # unit tests, then browser tests in all three browsers
node scripts/local-env.mjs node scripts/bench.mjs   # timings per step, 0.2 to 48 MP
```

WebKit has no OffscreenCanvas in workers, so the browser tests that compress or score skip there. Release notes and measured timings for Phase 1 are in [docs/phase1/v08-release.md](docs/phase1/v08-release.md).

---

## Immich connection (in progress)

Phase 3 adds an optional, read-only connection to an Immich v4.0.0 server. Immich allows browser calls from another origin only through a proxy, so the app must be served from the same address as Immich (deployment mode B) or behind a proxy that adds CORS headers (mode C). See [docs/phase3/deployment.md](docs/phase3/deployment.md) for nginx and Caddy snippets and the meaning of each connection error.

The page sends a strict Content Security Policy: scripts only from its own origin, no inline scripts, no `eval`. The tests run against a mock Immich server built from the pinned v4.0.0 API document:

```
node scripts/mock-immich.mjs 2283 --static /compressor/
```

The app is then at http://127.0.0.1:2283/compressor/ and the read-only test key is `test-read-key`.

Selected JPEG and PNG assets can be opened in the compressor. Each original is checked against the size and SHA-1 checksum Immich records before it reaches the queue; see [docs/phase3/a04-download.md](docs/phase3/a04-download.md).

### P0 gate decision

Not yet made. Phase 3 stops here until the owner measures the real library with the "Measure the library" panel and runs the mobile re-upload test, as [docs/phase3/a04g-p0-gate.md](docs/phase3/a04g-p0-gate.md) describes. The numbers, the versions tested and the go or stop decision for P2 (verified replacement) go in this section.

## Verify EXIF Preservation

To verify that metadata matches the original:

```bash
exiftool original.jpg > original.txt
exiftool compressed.jpg > compressed.txt
diff -u original.txt compressed.txt
```

Some technical fields may differ after recompression, but capture metadata, camera metadata, GPS coordinates, IPTC/XMP, and ICC color spaces are perfectly copied back into the output files.

---
