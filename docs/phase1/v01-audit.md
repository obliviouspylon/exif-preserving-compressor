# V01 audit: viewer, state, worker and fixtures

Date: 2026-12-18. Code audited: commit `b2152be` on `main`, the V00 module layout. Browser checks ran in Playwright Chromium 1.66.1 on Windows.

This audit records how the current comparison viewer works before Phase 1 changes it. It lists the defects that Phase 1 tickets must fix or avoid. Each finding names the ticket that should handle it. Findings marked "existing bug" also exist in the Phase 0 commit `55a3fa4`. The spec's V00 rule applies to them: fix each one as a separate, named change only after the owner agrees.

## Module map

| Module | Role in the viewer |
|---|---|
| `state.js` | One shared `state` object: `currentView`, `files`, `currentIndex`, `globalQuality` (82) and one `zoom` object for the whole session |
| `dom.js` | Element lookups by id. Every other module imports elements from here |
| `wizard.js` | Renders the current item, owns the quality slider, decisions, navigation and the global keyboard handler |
| `zoom.js` | Pan and zoom for both panes, applied as one CSS transform string |
| `filmstrip.js` | Queue and reviewed lists, completion toast |
| `layout.js` | Hotkey drawer, Sidebar or Filmstrip layout, Standard, Wide or Full width. Saves `compressor-layout` and `compressor-width` in localStorage |
| `views.js` | Switches between the upload, wizard and summary views. Resets zoom when the wizard opens |
| `worker-client.js` | One shared worker. Request `{ id, action, payload }`, reply `{ id, success, result \| error }` |
| `worker.js` | Actions `extract_metadata`, `compress`, `generate_zip` and `cancel` |

## Per-file state

`upload.js` creates one object per file. The fields that matter for Phase 1:

| Field | Meaning |
|---|---|
| `fileObj`, `size`, `type` | The original `File`, its byte size and the type detected from its signature |
| `originalSegments`, `pngInfo` | Metadata blocks to splice into every candidate, and PNG bit depth and colour type |
| `originalUrl`, `thumbnail` | Object URL of the original, and a small JPEG data URL for the filmstrip |
| `quality` | JPEG quality for this file. Starts at `state.globalQuality` |
| `compressedBlob`, `compressedSize`, `compressedUrl` | The latest finished candidate. The Blob carries an ad hoc `qualityTag` property |
| `compressionPromise`, `activeWorkerTaskId` | The encode in progress and its worker task id |
| `decision`, `userSelected` | `pending`, `accepted_original` or `accepted_compressed` |

There is no candidate generation number and no candidate identity. A candidate is known only by the quality number stored on the Blob.

## Candidate pipeline

1. `getOrCompressItem` returns the cached Blob when its `qualityTag` equals `fileItem.quality`. Otherwise it cancels the file's previous worker task and sends `compress`.
2. The worker decodes the whole original again on every encode with `createImageBitmap(file, { colorSpaceConversion: 'none', imageOrientation: 'from-image' })`. It draws into an sRGB `OffscreenCanvas`, encodes with `convertToBlob` and splices the original metadata back.
3. The quality slider updates the badge on every `input` event and starts an encode after a 150 ms trailing debounce.
4. Cancellation is cooperative. The worker checks a cancelled-id set between awaits. `convertToBlob` cannot be interrupted.
5. `renderWizardItem` prefetches the next file 300 ms after rendering. It drops cached candidates of files that are neither current nor next, unless the file is accepted as compressed.
6. One worker serves metadata extraction, compression and ZIP building. Its `onmessage` handler is async, so tasks interleave at await points with no priority order.

## Viewer geometry

- Each pane is a `.viewport` with an absolutely positioned `.image-wrapper` that holds an `<img>`. The image is limited to 90% of the pane with `object-fit: contain`.
- `zoom.js` applies `translate(panX px, panY px) scale(s)` to both wrappers, with the transform origin at the pane centre. Pan is in screen pixels, not image pixels.
- `scale` is relative to the fitted size. The label "100%" means "fitted", not one image pixel per screen pixel. The 960×640 test image shows at about 400 px wide at "100%", so 41% of its native size.
- Zoom ranges from 1× to 12×. Zooming out below 1× resets pan and zoom. Toolbar buttons step by 1.25 and 0.8, and the wheel steps by 1.15 and 0.85. Wheel zoom keeps the point under the cursor fixed, measured against the hovered pane. Double-click resets.
- Panning starts on `pointerdown` anywhere in `#comparison-container`, including over the zoom toolbar's gaps. Pointer move and up listen on `window`.
- `<img>` applies EXIF orientation when it decodes, and so does the worker. Original and candidate therefore show the same upright geometry.

## Findings

### Defects confirmed in a browser

| # | Finding | Evidence | Ticket |
|---|---|---|---|
| F1 | Existing bug. Arrow keys on the focused quality slider also make a decision. One ArrowLeft moved quality from 82 to 81, accepted the original and jumped to image 2. The `keydown` handler in `wizard.js` listens on `window` and ignores the event target. | Playwright probe | Fixed in `ea6157d` |
| F2 | Existing bug. Changing quality after "Accept Compressed" keeps the approval. The candidate went from 74.83 KB to 24.05 KB and the button stayed selected. The ZIP then holds bytes the user never saw approved. Spec 1.2 and 1.8 require a reset. | Playwright probe | Fixed in `ed8d1d3` |
| F3 | Existing bug. Stray `</div></section>` tags after the wizard section put `#view-summary` outside `.container`. The summary ignores the Width setting and spans the window. | DOM check, `summary.png` | Fixed in `c388428` |
| F4 | Existing bug. The summary's savings percentage is invisible. `.stats-big-number` uses `var(--success-grad)`, which is never defined, with a transparent text fill. | `summary.png` | Fixed in `9264b44` |
| F5 | Existing behaviour. Files from one selection enter the queue in the order their metadata finishes, because `upload.js` reads 4 files at once. Two runs gave two orders. | Baseline test flakes before the fix | Not Phase 1. The tests add files one at a time |
| F6 | The transparency checkerboard uses #030408 and #090a0f, which look black. Transparent and semi-transparent areas look black, not checked. Spec 1.3 needs a visible checkerboard. | `wizard-png-alpha.png` | V03 |
| F7 | At 390 px wide, the zoom toolbar covers the "Original" label and the floating "?" button covers "Next". The layout toggle is hidden. | `wizard-narrow.png` | V02 |

### Design gaps for Phase 1

| # | Gap | Ticket |
|---|---|---|
| G1 | Zoom is one session-wide object. `renderWizardItem` does not reset it, so zoom and pan carry over to the next image. Spec 1.2 asks for a reset on navigation. | V02 |
| G2 | Pan is in screen pixels around the pane centre. Resizing the panes, the Width or Layout toggles and the container's vertical resize handle all change the fitted size without converting pan. The focal point shifts. Spec 1.2 needs pan in source-image coordinates. | V02 |
| G3 | Each pane fits its own image. Two images with different dimensions would show at different scales with no warning. | V04 |
| G4 | No candidate generation or identity. Stale checks compare only the file object, not the encode. `compressedSize` keeps the previous encode's size while a new encode runs, and the Enter shortcut and "recommended" outline read it. | V06, V07 |
| G5 | The worker decodes the original on every encode and keeps no decoded pixels. Phase 1 needs one cached colour-managed decode for metrics, separate from the raw decode used for encoding. | V04 |
| G6 | One worker runs everything with no priority. Spec 1.7.1 needs a separate bounded analysis worker and the visible image first. | V04, V06 |
| G7 | The zoom toolbar sits inside the comparison container over the candidate pane. The new mode selector, gain control and legend need their own place in the toolbar row from spec 1.2. | V02 |
| G8 | The hotkey drawer opens every time the wizard opens and closes on any key or click. | V03 should check it does not cover the divider |
| G9 | Preferences use localStorage keys `compressor-layout` and `compressor-width`. Comparison mode, split position and gain can use the same pattern, for example `compressor-comparison-mode`. | V02 |

### Tooling notes

- `make_fixtures.py` does not reproduce two Phase 0 fixtures byte for byte. Pillow's `createProfile("sRGB")` embeds a timestamp, so `jpeg_srgb_icc.jpg` and `png_icc.png` change on every run. V01 restored them from git. The new viewer fixtures carry no ICC profile and regenerate identically.
- Firefox regression tests failed 4 of 40 repeated runs before V01. The upload progress bar hides 500 ms after the queue appears, the Start button moves up, and a click during the move misses it. The tests now wait for the progress bar to hide, and 40 of 40 runs pass. A user can hit the same jump, which makes it a minor existing UX defect.
- `png_rgba_gama.png` has alpha 255 everywhere, so the Phase 0 fixtures have no partial transparency. The new `viewer/alpha_scene.png` covers that.

## Fixtures

| Folder | Files | Use |
|---|---|---|
| `tests/fixtures/phase0/` | 8 files: EXIF and XMP orientation, ICC, PNG gAMA and ICC, WebP | Phase 0 regression tests |
| `tests/fixtures/ssim/` | 11 pairs | SSIM reference values from scikit-image |
| `tests/fixtures/viewer/` | `scene.jpg` 960×640, quality 95, EXIF without orientation. `alpha_scene.png` 480×320 with opaque areas, an alpha ramp and a fully transparent disc | Screenshot baseline, and later the slider and difference tests |

All images are synthetic and generated by `tests/fixtures/make_fixtures.py`.

## Screenshot baseline

`tests/browser/ux-baseline.spec.js` stores full-page Chromium screenshots in `tests/browser/ux-baseline.spec.js-snapshots/`. The images carry a `-chromium-win32` suffix, so another operating system needs its own baseline. The tests block Google Fonts so the fallback font is the same with or without network access. They allow 1% of pixels to differ, because compressed pixels come from the browser's encoder.

| Screenshot | State |
|---|---|
| `upload-empty` | Upload view with no files |
| `upload-queue` | Upload view with both viewer fixtures queued |
| `wizard-jpeg-hotkeys` | Wizard on `scene.jpg` with the hotkey drawer open |
| `wizard-jpeg-sidebar` | Same, drawer closed, Sidebar layout, Standard width |
| `wizard-jpeg-zoom-195` | Three zoom-in steps |
| `wizard-jpeg-filmstrip-wide` | Filmstrip layout, Wide width |
| `wizard-png-alpha` | Wizard on `alpha_scene.png`, showing the size warning |
| `wizard-narrow` | 390 px wide |
| `summary` | Summary after one compressed and one original decision |

Five repeated runs passed 45 of 45. The 1% tolerance can hide a small but important change: the F4 fix, which made the summary percentage visible, still passed the old image. A ticket that changes the UI on purpose should regenerate the affected images with `--update-snapshots=all`, because the default mode keeps images that pass. Phase 1 tickets that change the UI on purpose update these images with `--update-snapshots`, and the owner reviews the new images in the commit.

## Recommendations for V02

1. Replace `state.zoom` with a per-image viewport object holding zoom relative to fit, the centre point in image pixels, the fitted scale and the viewport size. Derive both pane transforms from it.
2. Reset the viewport in `renderWizardItem` when the current file changes, not when the view mode changes.
3. Recompute the fitted scale on `ResizeObserver` callbacks and keep the image-space centre.
4. Show zoom as a percentage of native pixels. The owner chose this on 2026-12-18: 100% means one image pixel per screen pixel, and a Fit control returns to the fitted view.
5. Move the zoom controls into the toolbar row with the new comparison selector, which also removes the narrow-screen overlap in F7.
