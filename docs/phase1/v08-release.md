# V08 release notes: Phase 1 standalone baseline

Date: 2026-12-19. This file records what Phase 1 ships, what was tested and on what, the measured performance against the spec 1.7.3 targets, and what is still untested. The spec's release gate asks for a tested standalone baseline before Phase 2.

## What Phase 1 ships

- Three comparison modes (side by side, slider, difference) with one shared zoom and pan.
- SSIMULACRA 2 as the main similarity score, with luma SSIM as a second value. The score is a JavaScript port of the `ssimulacra2` Rust crate 0.5.1. On the 12 fixture pairs it stays within 0.29 points of the crate; the tests allow 0.35.
- A preview score first on large images, then the full-resolution score. Accept Compressed and Accept All Optimal wait for the full score.
- Advanced statistics, candidate identity (SHA-256 of the final bytes), a summary column per image and a CSV report.
- A sample image with a smooth gradient that shows banding at low quality.
- Explicit states instead of a score: too large for this browser, sizes differ, smaller than 8 px, and since V08, a file the browser cannot decode.

## Changes in V08

- The Outfit font is served from `static/fonts`. Before V08 it came from Google Fonts, which broke the rule that nothing loads from a CDN. A test checks that a full session makes no request to another origin.
- Accessibility fixes found by an axe-core scan and by new keyboard tests:
  - The quality slider has a label, and the zoom button's name contains its visible text.
  - Filmstrip thumbnails are buttons with a name, position and decision. Before, the keyboard could not reach them.
  - Enter and Space on a focused button activate that button. Before, Enter on a focused Accept Original button ran the Enter hotkey, which accepts the smaller file. This was an existing bug.
  - Every focusable control shows a focus outline, the quality slider included.
  - The system setting for reduced motion turns off transitions and smooth scrolling.
- A file the browser cannot decode now shows "Could not decode" and "No similarity score: the browser could not decode this image" with Accept Compressed off. Before, the score line said "calculating" forever.
- New fixtures and tests: EXIF orientations 1 to 8, an Adobe RGB JPEG, and damaged JPEGs.
- `scripts/bench.mjs` measures each step of the pipeline per browser.

## Test results

The end-of-group run on 2026-12-19, `npm test` in all three browsers:

- Unit tests: 62 passed.
- Browser tests: 185 passed, 80 skipped, 2 failed. WebKit skips the tests that compress or score, and only Chromium runs the screenshot tests.
- The axe test failed on a race in the test itself. It clicked Accept Original before the wizard had moved to image 2. The test now waits for image 2.
- The advanced statistics test failed once and passed in every later run: twice alone and once in the repeat run. The run kept no record of the failing step. Its wait for a score went from 20 s to 30 s, the same as the newer tests.
- Repeat run of the new and changed specs (accessibility, release, analysis, report) in all three browsers: 61 passed, 29 skipped, none failed.
- The screenshot baseline was regenerated once for the self-hosted font: 12 passed.

Browsers: Playwright 1.66.1 with Chromium 161.0.8219.4, Firefox 162.0.1 and its WebKit build, on Windows 11.

### Spec 1.9 acceptance table

| Test | Status |
|---|---|
| Identical opaque fixture | Passes: unit and browser tests |
| One-pixel +/- changes | Passes: unit tests |
| Equal-luma colour changes | Passes: unit tests, SSIMULACRA 2 also drops |
| Known alpha changes | Passes: unit tests and transparent PNG browser tests |
| Constant images, severe distortion | Passes: unit tests |
| Metadata-only, lossless PNG | Passes: all-black map, 100% exact pixels |
| JPEG at multiple qualities | Passes: scores and sizes come from the encoded file |
| EXIF orientation 1 to 8, ICC | Passes in Chromium and Firefox. Each orientation decodes upright with mean error 1.8; a missing or doubled transform gives 67 or more |
| Mismatched dimensions, unsupported HDR | Mismatched sizes pass. HDR is not tested: no HDR fixture exists, and the browsers decode HDR to 8-bit sRGB |
| Tiny or corrupt file | Passes. Firefox decodes a cut-off JPEG in part and scores it; Chromium refuses it. Both are tested |
| Slider and keyboard | Passes in all three browsers. Touch is tested only for the 44 px grip size, not with a real touch device |
| Mode switch, layout change | Passes |
| Fast quality changes, navigation | Passes |
| Large, tiled fixtures | Not applicable. Phase 1 scores whole images without tiles. A 48 MP image scores without running out of memory in Chromium and Firefox |
| Reference cross-check | Passes: SSIM against scikit-image, SSIMULACRA 2 against the Rust crate |
| Static and Docker deployments | Static passes: the app runs from `python -m http.server` in Chromium and Firefox, sample image scored, font loaded, no console errors. The Node photo server passes on the owner's machine (2026-12-22). Docker: not run |
| Accessibility | Passes the axe-core WCAG 2.1 A and AA scan in every view, plus keyboard, focus and reduced-motion tests. No screen reader was used |
| Colour profile pass-through | Display P3 and Adobe RGB pass in Chromium. Firefox does not apply ICC profiles when decoding for comparison; the app detects this and shows a warning. Edge passes (owner, 2026-12-22). Safari: not tested |
| iOS canvas limit | Tested with a simulated limit only. Real iOS device: not tested |
| Colour-only change | Passes: unit tests |

## Performance

Hardware: Intel Core i7-1165G7 at 2.80 GHz, 4 cores and 8 threads, 31 GB, Windows 11, on 2026-12-19. Command: `node scripts/local-env.mjs node scripts/bench.mjs`.

The images are synthetic: a gradient, 300 shapes and per-pixel noise, saved as JPEG quality 92. Encoding is at quality 82. Each row is the second of two runs, after the first warmed up the browser. "Decode both" decodes the original and the candidate for comparison. "Preview pass" includes its own decode.

| Browser | Size | MP | Encode | Decode both | Statistics | Difference map | Gain redraw | SSIMULACRA 2 | SSIM | Preview pass |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Chromium 161 | 512 × 384 | 0.2 | 5 ms | 7 ms | 5 ms | 3 ms | 1 ms | 71 ms | 20 ms | 90 ms |
| Chromium 161 | 1024 × 768 | 0.8 | 19 ms | 18 ms | 13 ms | 7 ms | 5 ms | 244 ms | 78 ms | 330 ms |
| Chromium 161 | 1920 × 1080 | 2.1 | 35 ms | 36 ms | 41 ms | 21 ms | 10 ms | 770 ms | 226 ms | 322 ms |
| Chromium 161 | 4032 × 3024 | 12.2 | 178 ms | 216 ms | 223 ms | 70 ms | 36 ms | 3.89 s | 1.23 s | 956 ms |
| Chromium 161 | 6000 × 4000 | 24 | 326 ms | 381 ms | 425 ms | 122 ms | 56 ms | 7.08 s | 2.31 s | 1.33 s |
| Chromium 161 | 8000 × 6000 | 48 | 644 ms | 780 ms | 1.43 s | 241 ms | 108 ms | 14.14 s | 4.71 s | 2.01 s |
| Firefox 162 | 512 × 384 | 0.2 | 5 ms | 15 ms | 7 ms | 4 ms | 1 ms | 112 ms | 33 ms | 160 ms |
| Firefox 162 | 1024 × 768 | 0.8 | 14 ms | 27 ms | 22 ms | 12 ms | 2 ms | 329 ms | 83 ms | 361 ms |
| Firefox 162 | 1920 × 1080 | 2.1 | 31 ms | 45 ms | 42 ms | 23 ms | 6 ms | 651 ms | 189 ms | 291 ms |
| Firefox 162 | 4032 × 3024 | 12.2 | 160 ms | 229 ms | 229 ms | 110 ms | 40 ms | 3.87 s | 1.17 s | 922 ms |
| Firefox 162 | 6000 × 4000 | 24 | 1.02 s | 1.43 s | 1.67 s | 1.02 s | 254 ms | 28.42 s | 7.98 s | 5.65 s |
| Firefox 162 | 8000 × 6000 | 48 | 2.00 s | 2.98 s | 3.37 s | 1.43 s | 536 ms | 53.12 s | 17.78 s | 7.59 s |

### Against the spec 1.7.3 targets

| Target | Result |
|---|---|
| Difference map, every size | Met in Chromium: 241 ms at 48 MP against 600 ms. Firefox misses at 24 MP (1.02 s) and 48 MP (1.43 s) |
| SSIM 512 × 384, under 20 ms | Met in Chromium (20 ms). Firefox 33 ms |
| SSIM 1024 × 768, under 50 ms | Missed: 78 ms and 83 ms |
| SSIM 1920 × 1080, under 150 ms | Missed: 226 ms and 189 ms |
| SSIM 12 MP, under 1 s (stretch) | Missed: 1.23 s and 1.17 s |
| Update under 250 ms up to 2 MP | Missed at 2 MP: encode 35 ms plus a preview pass of 322 ms. Met at 0.8 MP for the encode and difference map; the score follows 330 ms later |

The spec's SSIM targets were written for SSIM alone. Since the owner decision of 2026-12-18, SSIMULACRA 2 is the main score and takes about three times as long as SSIM. The full score runs in the background after the preview, and approval waits for it, so the full time is how long the user waits to approve. At 12 MP that is about 4 s in both browsers.

### Performance exceptions

- **Rechecked on 2026-12-22 with Firefox 162 on the same script, one run per size: the slowdown below did not come back.** At 24 MP the difference map took 194 ms, the gain redraw 73 ms and SSIMULACRA 2 7.6 s. At 48 MP they took 367 ms, 147 ms and 14.6 s. That meets the difference map target, so drawing only the visible region is not needed. Every step was slow in the first run, encoding too, so the cause was probably the computer at that time.
- Firefox at 24 MP and above runs every step three to four times slower per pixel than at 12 MP. Chromium does not. The cause is not yet known. Memory pressure from the large decoded buffers is the likely cause, since the full pass holds both decoded images, the difference map and the SSIMULACRA 2 planes at once.
- The gain redraw drew the whole frame when this was measured. Since 2026-12-24 it draws only the part in view, see `docs/phase1/difference-tiles.md`.
- SSIMULACRA 2 at full resolution takes 14 s at 48 MP in Chromium and 53 s in Firefox. The preview score appears within 2 s and 8 s.

## Manual tests for the owner

These need hardware or software that the test machine does not have.

**Status on 2026-12-22:** the owner ran the Edge tests. The Docker tests have not run.

| Test | Result |
|---|---|
| Edge on Windows | Pass: sample image, both colour profile files, the three comparison modes, slider keys and zoom. Edge 159.0.4402.72 |
| Docker | Not run. The app works on the Node photo server without Docker, and the owner expects the container to behave the same. The container runs the same server code. The read-only mount and ExifTool on the image's own Perl are still unchecked |
| Safari on a Mac, iPhone and iPad | Not tested. The owner has no Apple device |

The tag `phase1-baseline` is on commit `dab849b`. It was added on 2026-12-25, before the Docker check, because the owner runs the app with npm.

The steps below are the original instructions.

### Safari on a Mac

1. Open the GitHub Pages site in the latest Safari.
2. Click "Try a sample image", then Start. Expected: a compressed size and a SSIMULACRA 2 score appear. If Safari has no OffscreenCanvas in workers, expected instead: a clear message, and no score that looks real.
3. Add `tests/fixtures/viewer/p3_scene.jpg` and `adobe_rgb_scene.jpg`. Expected: no colour warning, and the compressed image looks the same as the original in side by side.
4. Try all three comparison modes, the slider with the arrow keys, and zoom with the trackpad.
5. Turn on VoiceOver (Cmd+F5). Tab through the wizard. Expected: every control is announced with a name, and the filmstrip thumbnails are announced as "file name, photo 1 of 2".

### Safari on iPhone or iPad

1. Open the site and add one photo from the camera roll below 16 MP, such as a 12 MP photo. Expected: it compresses and gets a score.
2. Add one photo above 16.7 MP, such as a 48 MP ProRAW-converted JPEG. Expected: "Too large for this browser", and no score.
3. Drag the slider divider with a finger. Expected: the divider moves and the image does not pan. Pinch to zoom.

### Edge on Windows

1. Run the Safari steps 2 to 4 in Edge. Edge uses Chromium, so the results should match Chromium.

### Docker

1. Run `docker compose up --build` in the repository.
2. Open http://localhost:8080. Run the sample image as in the Safari steps.
3. Expected: the same result as the static site, and no request to another host in the browser's network panel.

## Known issues and open items

- Firefox warns about colour profiles even for files tagged sRGB, where the warning does not matter.
- Large buttons such as Accept Original use the system font instead of Outfit, because buttons do not inherit the page font. This was already the case before V08.
- Phase 2 thresholds are written in SSIM terms and need restating for SSIMULACRA 2.
- Section 1.9 of the spec still names SSIM in places where SSIMULACRA 2 is now the main score.
