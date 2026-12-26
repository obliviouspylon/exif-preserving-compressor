# A04g: P0 gate measurements

The measurement ran on 2026-12-22 and the decision was to go to P2. The "Measure the library" panel was removed from the app on 2026-12-23, so steps 1 to 3 can no longer be repeated. Commit `6861862` still has it. The rest of this page is kept as the record of the method.

Phase 3 stops here until the owner has run these steps on the real library and recorded a go or stop decision for P2 (verified replacement) in the README. Spec section 3 lists the questions:

1. How many assets are JPEG or PNG.
2. How many of those pass the protection rules.
3. What the Phase 2 optimizer saves on a sample of them, run on their real originals.
4. Whether the Immich mobile app uploads an original again after it was replaced (spec section 10.9).

Steps 1 to 3 use the "Measure the library" panel. Step 4 is manual.

## Before you start

- Run the photo server with `IMMICH_URL` set to your Immich server ([deployment.md](deployment.md)).
- Create an API key in Immich under Account settings, API keys, with these permissions: `asset.read`, `asset.view`, `asset.download`, `album.read`, `user.read`, `server.about`, `tag.read` and `face.read`. Without `face.read` the measurement cannot count manual faces and says so.
- Use a desktop browser with enough free memory for the sample. Each sampled original is held in memory while it is measured, then dropped.

## Steps 1 to 3: the measurement panel

1. Connect, then click Open library.
2. Open "Measure the library (P0 gate)" below the grid.
3. Set the sample size. 20 photos give a rough figure; 50 or more give a narrower interval. Large camera JPEGs take up to a minute each.
4. Tick "Use MozJPEG" to measure with the smaller, slower encoder. The box starts from the app's own setting, and changing it here affects the measurement only. It adds about a second per encode of a 12-megapixel photo.
5. Click Start measuring. The panel reads the whole library, finds albums shared with other users, then measures the sample one photo at a time.
6. Read the table, then click Download report (JSON) and keep the file.

What the panel does:

| Step | Requests | Notes |
| --- | --- | --- |
| Census | `POST /search/metadata`, 1,000 assets a page | Images and videos, timeline and archive. Trash, locked and hidden assets are left out, like the gallery |
| Shared albums | `GET /albums`, then `POST /search/metadata` with those album IDs | An album counts as shared when `shared` is true or it has more than one user. Replacing an asset there would lose its comments and likes |
| Sample | `GET /faces?id=`, `GET /assets/{id}/original?edited=false` | A random sample of the assets that pass every rule. The seed is in the report, so a run can be repeated |
| Optimizer | none | The Phase 2 optimizer with the Balanced preset (SSIMULACRA 2 at least 80, at least 10% saved), with the JPEG encoder named in the table and the report |

The table and the report give:

- counts and bytes for JPEG, PNG, HEIC or HEIF, other images and videos;
- the eligible share, JPEG and PNG, by count and by bytes;
- how many eligible assets each protection rule excludes: not owned, edited, live photo, stack, external library, offline, trash, locked;
- how many eligible assets sit in a shared album;
- how many pass every rule, and their bytes;
- how many sampled photos have a manual face (`sourceType: manual`). Spec section 10.5 excludes those, so they are left out of the savings figure;
- download or checksum failures in the sample;
- the saved fraction on the sample, as total bytes saved over total original bytes, with a 90% bootstrap interval;
- the projected saving: that fraction times the bytes that pass every rule, reduced by the share of sampled photos with manual faces.

A photo where the optimizer finds no setting that meets the preset counts as 0% saved, not as missing.

The report has no file names or asset IDs unless "Include file names and asset IDs" is ticked.

## Step 4: mobile re-upload test (spec section 10.9)

P0 has no replacement code, so this test does the replacement by hand. Use a disposable Immich server, not the real library. The goal is to learn whether the phone uploads an original again once the server no longer knows its checksum.

1. Install the same Immich server version as the real library on a test machine. Record the version.
2. On a phone with the owner's current Immich mobile app, log in to the test server. Record the app version and the backup settings: foreground or background backup, which albums.
3. Take or pick 3 JPEG photos on the phone and let backup upload them.
4. For each photo:
   1. Open it in this app, run the optimizer, accept the result and export the ZIP.
   2. Upload the compressed file in the Immich web UI. It gets a new checksum.
   3. Move the original asset to the trash.
5. Empty the trash on the server. This stands in for trash retention.
6. Open the mobile app and let a backup run. Wait for it to finish.
7. Record:
   - whether the 3 originals were uploaded again;
   - how the timeline shows them next to the compressed copies;
   - whether the phone shows the local photo and the server copy as one item or two.
8. Delete the 3 photos on the phone, repeat steps 3 to 6 with 3 new photos, but delete them on the phone before step 6. Record whether anything was uploaded again.

Immich v4.0.0 returns no device ID fields in `AssetResponseDto`, so the gallery cannot mark mobile-origin assets as spec section 10.9 asks. If re-upload happens, P2 needs another way to limit replacement, such as asking the user to confirm per batch that the photos are no longer on any phone with backup on.

## Recording the decision

The owner recorded these. The numbers describe a private library, so they are not published:

- the date, the Immich server and mobile app versions;
- the numbers from the measurement report: the JPEG encoder, eligible share, passing count and bytes, the sample size, the saved fraction with its interval, the projected saving;
- the result of the re-upload test;
- the decision: go to P2, or stop at P0 plus local export, and why.

Spec section 3 says to stop if the eligible savings are small or phones upload originals again.

## Tested

- `tests/unit/immich-measure.test.js`: the census, the savings estimate and its interval, a full run against the mock with a fake optimizer, seeded samples, no names or IDs by default, reads only.
- `tests/browser/immich.spec.js`, "library measurement": a real run with the optimizer on a sample of 2 in Chromium and Firefox, the JSON download, reads only.

Not tested: a real Immich server, and a library above a few thousand assets.
