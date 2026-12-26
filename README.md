# EXIF-preserving photo compressor

> [!NOTE]
> **AI disclaimer.** AI coding assistants, mainly Claude Code, wrote most of this code under the direction of the repository owner. It may contain mistakes.

> [!WARNING]
> **Use at your own risk.** This is a personal project, provided as is, with no warranty and no support. Bugs may not be fixed. Keep backups of your photos and videos, and check the results before you delete or replace any original. The [MIT License](LICENSE) has the full terms.

A page that compresses JPEG, PNG and WebP photos and keeps their metadata and colour profiles. Compression runs in your browser. A separate tool does the same for videos, on your computer. Your files never go to a server run by this project.

The photo app runs in two modes:

- **Browser-only.** The `static/` folder served as plain files, as on GitHub Pages. No server and no build step. Local files only.
- **Server.** The photo server in `server/` serves the same page and adds the optional Immich library. It runs on your own machine or next to your Immich server, and your photos move only between your browser, that server and your Immich server.

Videos need the video tool in `video/`, a program with its own page. [video/README.md](video/README.md) explains it.

Live site: https://obliviouspylon.github.io/exif-preserving-compressor/static/

---

## Features

### Compression with metadata kept

- JPEG, PNG and WebP only. An animated WebP is not compressed, because only its first frame would be kept. The real format is read from the file signature, and the output keeps it unless you convert a PNG. Other files, including ones dropped onto the page, are skipped with a message.
- JPEG is re-encoded with the browser's Canvas encoder.
- PNG goes through oxipng, a lossless PNG optimizer, built to WebAssembly and served with the page from `static/vendor/oxipng/`. It works on the original bytes, so 16-bit samples, palettes and transparency stay. It may store the pixels in a smaller form: no alpha channel when every pixel is opaque, greyscale, a palette or a lower bit depth. The app then decodes both files and checks every sample, including the colour under transparent pixels.
- A PNG is left as it is when it is animated, when it has an unknown chunk that must not be copied into changed image data, or when oxipng would turn it into greyscale while it has an RGB ICC profile.
- You can convert a PNG to JPEG or WebP, for example a screenshot that does not need to stay lossless. Pick "Convert to JPEG" or "Convert to WebP" under Output format, or "Convert pending PNGs" in the side panel. A dialog lists what each file keeps and loses, and nothing changes until you confirm. JPEG has no transparency, so a transparent PNG needs a background colour, and its score compares against the original flattened onto that colour.
- A converted file keeps EXIF, XMP and the ICC profile. JPEG also keeps the pixel density. PNG text chunks, 16-bit samples and other PNG chunks are lost, and the dialog names each one. The written file is read back, and each kept block must match the PNG. Animated PNGs and PNGs with an EXIF orientation other than 1 are not converted. WebP is offered only where the browser can encode it, which excludes Safari.
- A converted file then goes through the same quality search and score checks as a JPEG. In the ZIP and the report it gets its new extension, but only when you accept it. A converted PNG from Immich can replace its original there.
- A Web Worker copies the original's metadata blocks into the output byte for byte. For JPEG these are the APP0 to APP15 and COM segments (EXIF, XMP, IPTC, ICC, maker notes). For PNG every chunk that does not describe the pixels is kept byte for byte in its place, including `iCCP`, `sRGB`, `gAMA`, `cHRM`, `cICP`, `pHYs`, `tEXt`, `zTXt`, `iTXt`, `eXIf` and `tIME`.
- Images are decoded without colour management, so sRGB, Display P3, Adobe RGB and other profiles stay correctly labelled.
- The EXIF orientation tag is reset to 1 after the browser rotates the pixels. An XMP `tiff:Orientation` value is reset too, so readers such as ExifTool do not rotate the image a second time.
- The quality slider stops at 85, or at 90 with MozJPEG, unless you tick "Allow quality" above that limit.
- "Use MozJPEG" switches a JPEG to Mozilla's encoder, served from `static/vendor/mozjpeg/`. At an equal score its files were 17% smaller in total at score 80 and 19% smaller at score 70 on seven photos. It takes about 1.2 seconds instead of 0.07 for a 12-megapixel photo in Chrome. It is off by default. This software is based in part on the work of the Independent JPEG Group.
- Up to 4 files are read at once. The results download as a ZIP. If two files share a name, the ZIP adds `_1`, `_2` and so on to the later ones.

### Comparison wizard

- Three comparison modes: side by side, slider and difference. All three share one zoom and pan, and the mode is remembered.
- Zoom follows the mouse pointer. The zoom button shows one image pixel per screen pixel, and double-click returns to the fitted view.
- Slider mode: drag the divider, or focus it and use the arrow keys, Home and End.
- Difference mode: a grey map of the absolute RGB difference, with a gain from 1× to 32×. Changing the gain redraws the map without a new encode.
- The photos fill the window, with the result, settings and accept buttons on the right. A filmstrip under the photos or on the left shows remaining and reviewed photos. The filmstrip position and page width (full, wide or standard) are remembered. On a phone the page is one column and the accept buttons stay at the bottom of the screen.
- Accept Original or Accept Compressed for each photo. Accept All Optimal goes through the remaining photos and keeps the smaller file for each, after its full score is ready. A photo for which the optimizer found no good result keeps its original.
- Keyboard shortcuts, listed in a drawer you can open.

### Similarity score

- SSIMULACRA 2 is the main score, from 0 to 100, with a band such as "very high quality". It reacts to banding that SSIM misses. The score comes from a JavaScript port of the `ssimulacra2` Rust crate 0.5.1. On the 12 test pairs it stays within 0.29 points of the crate.
- Luma SSIM is shown as a second value.
- Large images get a preview score at 1600 px first, then the full-resolution score. Accept Compressed waits for the full score.
- Advanced statistics: the share of exact pixels, mean and maximum RGB error, PSNR, alpha handling, timings, and the SHA-256 of the compressed file.
- If a photo cannot be scored, the reason is shown instead of a number: too large for this browser, sizes differ, smaller than 8 px, or the browser could not decode it.
- Firefox does not apply colour profiles when it decodes for comparison, so it shows a warning on files that have an ICC profile.
- "Try a sample image" adds a smooth gradient that shows banding at low quality.

### Optimizer

- "Optimize this image" finds the smallest JPEG quality that meets a policy. The policy sets a minimum full-resolution SSIMULACRA 2 score, a minimum saving in percent and in bytes, a quality range and a colour shift limit.
- Presets: Conservative (score 90, saves at least 5%), Balanced (score 80, at least 10%) and Space saving (score 70, at least 15%).
- Modes: Fast and Balanced search with a small number of encodes. Thorough tests every quality and is the only mode that can call its result complete.
- Every candidate is a real encode with the metadata put back, and its size is the final file size. The search predicts which quality to test next from a typical score curve; a candidate qualifies only on its own full-resolution score.
- The colour shift limit refuses a candidate whose colours moved by more than 0.5 out of 255 on average, even if its score passes. It compares averages of 32 × 32 pixel blocks, so lost grain does not count.
- A PNG gets one lossless oxipng trial: level 2, or level 4 in Thorough mode. The savings floors still apply.
- The optimizer recommends and never accepts. A recommendation loads into the viewer and moves the slider without a new encode. A photo you already accepted keeps its file until you click "Load recommended candidate".
- "Optimize all pending" runs up to four photos at a time, depending on the computer, with pause, skip and stop. The photo you are looking at goes first.
- On a 22 MP photo, Balanced takes about 23 to 33 seconds on a laptop with a Core i7-1165G7.

### Summary and report

- A trash can on each thumbnail takes that photo out of the batch, reviewed or not. The photo itself is not touched.
- "Accept All Optimal" accepts the smaller file for every remaining photo. Photos with a score from the optimizer are accepted at once, the others are scored first.
- The finish page shows how many photos are ready, what they save and one main button: "Replace in Immich" or "Download ZIP". "Details" holds everything else, and can stay open.
- The details list each photo's decision, sizes and score, with totals computed from bytes.
- The CSV report has one row per photo: sizes, the score and statistics, the decision, the candidate's SHA-256, the optimizer's result, the name the file has in the ZIP, and for Immich photos the asset ID, checksum and protection reasons.

### Immich connection

An optional connection to an Immich server, in server mode only. Nothing changes in Immich until you confirm a replacement. The connection type "Read only and export" rules changes out. The automated tests use a mock of Immich v4.0.0. The owner also checked the connection, gallery, download and upload on a real 4.0.0 server.

- The start page has three tabs: "Local files", "Replace photos" and "Replace videos". Choose "Replace photos", enter an API key, and click "Test and connect". The Immich address is set on the photo server with `IMMICH_URL`.
- In browser-only mode the tab says it needs the photo server, and its key field and button are off.
- The key is held in page memory only. It is never written to browser storage, the URL or a log, and you enter it again after a reload. The photo server forwards it with each request and keeps nothing, so several people can share one server, each with their own key.
- The connection test reports the server version, your account and the key's permissions. It refuses a key that lacks a required permission. In a read-only connection it warns about a key that can change your library. An Immich version other than 4.0.0 gives a warning and still connects.
- Each connection error has its own message: no Immich address set, Immich unreachable, a refused certificate, a redirect, a timeout, an address that is not Immich, a wrong key, and the photo server itself not answering.
- The library gallery shows photos only. It has server filters (album, no album, size, date taken, favorite, include archived) and filters on the loaded assets (format, file name, hide protected). It sorts by size, date taken, rating, file name, resolution and bytes per megapixel. The grid draws only the visible rows, so large libraries stay fast.
- Each asset shows why it cannot be compressed and replaced yet: other format, owned by someone else, edited in Immich, external library, offline, trashed or locked.
- A details drawer shows the preview, the Immich date, location, description, rating, albums and tags.
- "Open in compressor" downloads the selected JPEG, PNG and WebP originals, unedited. Each one must match the size and SHA-1 checksum Immich records, have the right file signature and not be an error page. A download that fails a check is listed and never reaches the queue.
- "Replace in Immich" on the finish page does the whole replacement after one confirmation: upload, copy the Immich values, compare, and move the original to the trash. A tray shows the progress on the other pages. It passed on a real Immich server with a test user. Up to four photos can be replaced at the same time, which passed there too. The steps below are the same ones with separate buttons.
- "Replaced photos" lists what this browser replaced, 15 on a page, with a filter by name, status and time. Each photo has its own "Restore" button. The list can be cleared, which changes nothing in Immich.
- "Prepare for Immich" in the details checks the photos you approved and stores them in the browser with their originals. You can download the new files and the originals as ZIP files, and export a journal. The stored files are not encrypted.
- "Upload to Immich" on that page sends the prepared files as new assets, after you confirm the list. It needs a "Replace originals" connection and a key that also has `asset.upload` and `face.read`. Each new asset is read back, downloaded and compared with the file that was sent. If the connection breaks, the app asks Immich whether the file arrived and does not send it twice.
- After the upload the new asset gets the original's albums, tags, favorite, rating, description, date, location and shared links and people, and becomes the cover of an album the original was the cover of. The app reads the values back and lists what does not match. This needs `asset.copy`, `asset.update`, `tag.asset`, `album.update`, `sharedLink.read`, `face.update` and `face.create`. It worked on a real 4.0.0 server.
- "Move originals to the trash" is a separate step with its own confirmation, and needs `asset.delete`. The app compares both photos right before each move, moves one original at a time, and checks the new photo afterwards. "Restore original" brings one back while Immich keeps it in the trash. The app never deletes a photo for good.
- "Find returned originals" searches the library for originals that a phone uploaded again, shows them next to their compressed photo, and moves them to the trash after you confirm. An original with an album, tag or other value that the compressed photo lacks is left out. For this, the app saves the original's checksum on each compressed photo in Immich. It passed on a real Immich 4.0.0 server with a test user.

Immich sends no CORS headers outside development mode, so a browser page on another address cannot call it. The photo server calls Immich instead, and the page calls only the photo server. [docs/phase3/deployment.md](docs/phase3/deployment.md) explains the settings, Docker and HTTPS through a reverse proxy.

The page has a strict Content Security Policy: scripts only from its own origin, no inline scripts, no `eval`, and network requests only to its own origin.

### Videos

- "Replace videos" on the start page says whether the video tool is running and opens its page in a new tab. You sign in there with the API key as well, because the photo page never passes it on.
- The tool compresses MP4 and MOV videos to AV1 with ffmpeg, which you install yourself. It tests several settings on short samples and picks the smallest result in which every scored frame reaches a SSIMULACRA 2 limit. The sound stays unchanged.
- It handles 10-bit, HDR10 and HDR10+ video, several audio tracks and MP4 subtitles, and says why when it leaves a video out.
- You compare each copy with its original on both sides of a divider before you approve it.
- It takes videos from folders on your computer, where originals always stay, or from your Immich library, which shows only videos there. The library can be filtered by size, length, bitrate, codec and date.
- "Replace in Immich" follows the same steps as for photos, one video at a time: upload, copy the Immich values, compare, and move the original to the trash. A replacement that stopped can be finished later, also after a restart. It passed on a real Immich server with a test user.
- The page answers only the computer it runs on.

---

## Run locally

Browser-only mode needs any static file server:

```bash
# Python, with no other dependencies
python -m http.server 8080 --directory static

# Or Node
npm run serve
```

Server mode needs Node 22 or later and nothing else installed:

```bash
# Docker: set IMMICH_URL in a .env file first
docker compose up

# Or Node directly, on macOS or Linux
IMMICH_URL=http://192.168.1.20:2283 npm run server
```

In PowerShell on Windows, set the address first. It lasts until you close that terminal window:

```powershell
$env:IMMICH_URL = "http://192.168.1.20:2283"
npm run server
```

`npm run server` starts the photo server on port 8080 and the video tool on port 8081. The video tool needs ffmpeg and ExifTool ([video/README.md](video/README.md)). Without them it says what is missing, and the photo server runs alone. `npm run server:photo` and `npm run video` start only one of them. The Docker setup runs only the photo server.

Then open http://localhost:8080 and enter your Immich API key on the page. `npm run serve` ignores `IMMICH_URL`, so use `npm run server` for the Immich library.

Editing the date, location and description of a photo needs ExifTool on the photo server, which you install yourself. The server uses a copy unpacked in `.cache/tools/exiftool/`, as the video tool does, or `exiftool` on `PATH`. For another place, set `EXIFTOOL_PATH` to the unpacked folder from exiftool.org, or to a program such as `exiftool.exe`. In Docker, unpack it into `./exiftool`. The server checks it at start-up and the Immich tab shows the version. [docs/phase3/deployment.md](docs/phase3/deployment.md) has the steps.

---

## Development and tests

The tools below are for development only. Everything installs inside the repository (`node_modules`, `.venv` and `.cache`).

```bash
npm install
npm run browsers:install   # Chromium, Firefox and WebKit for Playwright
npm test                   # unit tests, then browser tests in all three browsers
node scripts/local-env.mjs node scripts/bench.mjs             # comparison timings, 0.2 to 48 MP
node scripts/local-env.mjs node scripts/bench-optimizer.mjs   # optimizer timings
```

- Unit tests run in Node. Browser tests run with Playwright in Chromium, Firefox and WebKit. Playwright's Windows WebKit has no OffscreenCanvas in workers, so tests that compress or score skip there.
- The Immich tests run against a mock server built from the pinned Immich v4.0.0 API document in `tests/fixtures/immich/`. Contract tests check every mock response against that document.
- An axe-core scan checks every view for WCAG 2.1 A and AA problems.
- Reference values for SSIM come from scikit-image, and for SSIMULACRA 2 from the Rust crate. The scripts that make them are in `tests/reference/`.
- The owner checked the app by hand in Edge with a real Immich server, most recently on 2026-12-25. That included replacing photos and videos with a test user, and playing the compressed videos on a phone and a TV. Docker, Safari and iOS have not been checked.

Release notes, measurements and design notes:

- Phase 1, comparison and scoring: [docs/phase1/v08-release.md](docs/phase1/v08-release.md)
- Phase 2, the optimizer: [docs/phase2/o06-release.md](docs/phase2/o06-release.md) and [docs/phase2/o03-search.md](docs/phase2/o03-search.md)
- Phase 3, Immich: [docs/phase3/](docs/phase3/), starting with [a01-audit.md](docs/phase3/a01-audit.md)

---

## Before you replace originals in Immich

> [!WARNING]
> **Phones can upload replaced originals again.** If a photo or video is still on a phone that backs up to Immich, the phone uploads the original again after Immich empties it from the trash. You then have the original and the compressed copy side by side, and the space is not saved.
>
> - To avoid this, delete the original from the phone, or turn off backup for its album, before Immich empties the trash.
> - "Find returned originals" finds originals that came back and moves them to the trash after you confirm. The phone can upload them again after the trash is next emptied.
> - Immich's Duplicates utility suggests keeping the larger file, which is the original. If you use it, pick the compressed copy yourself in each pair, and do not use "Deduplicate All".

This was tested on a disposable Immich 4.0.0 server with the mobile app 4.0.0:

| Case | Result |
|---|---|
| The original is still on the phone after its server copy is replaced and the trash is emptied | The phone uploads the original again. The timeline shows it beside the compressed copy, and the two look the same except for file size |
| The original is deleted from the phone before the backup | Nothing is uploaded |

Neither this app nor the Immich server can tell which photos are still on a phone, so the app shows this warning before it replaces anything.

How much space you save depends on your photos. The Balanced preset saved 44% to 84% on seven camera photos ([docs/phase4/colour-shift.md](docs/phase4/colour-shift.md)). Some photos have no setting that meets the preset, and they keep their original.

---

## Verify that metadata is kept

```bash
exiftool original.jpg > original.txt
exiftool compressed.jpg > compressed.txt
diff -u original.txt compressed.txt
```

Expect differences in fields that describe the encoded image, such as the file size and the orientation, which is reset to 1. Capture date, camera fields, GPS, IPTC, XMP and the ICC profile should match.
