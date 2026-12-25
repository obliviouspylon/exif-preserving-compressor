# Video compression tool

Makes smaller copies of videos. It never changes or deletes an original file on this computer. In Immich, it moves an original to the trash only after you confirm a replacement. The photo app does not need it.

There is a page to choose, compare and approve videos, and a command for whole folders. The page can also take videos from an Immich server, and replace them there.

## Set up

You need Node 22 or newer and three programs, which this repository does not include:

| Program | Tested version | Where |
|---|---|---|
| ffmpeg and ffprobe, with the `libsvtav1` encoder | 9.1 | https://ffmpeg.org/download.html |
| ExifTool | 13.70 | https://exiftool.org |

- **Windows:** `winget install Gyan.FFmpeg` and `winget install OliverBetz.ExifTool`
- **Debian and Ubuntu:** `sudo apt install ffmpeg libimage-exiftool-perl`

The tool first uses copies unpacked in `.cache/tools/` of this repository, then `ffmpeg`, `ffprobe` and `exiftool` on `PATH`. To use others, set `FFMPEG_PATH`, `FFPROBE_PATH` and `EXIFTOOL_PATH`, or `EXIFTOOL_DIR` for an unpacked ExifTool folder. It tells you at the start when a program is missing, and warns when one is older than the tested version.

## The page

```text
npm run server
```

This starts the photo server too. `npm run video` starts the video tool alone. Then open http://localhost:8081/. Set `VIDEO_PORT` for another port.

1. Choose a folder and the videos in it. The largest come first.
2. The videos are compressed one after the other. You can close the page meanwhile, but not the program.
3. Compare each copy with its original. Drag the divider: the original is on the left and the copy on the right. The space bar shows one version alone and switches between them. A browser without HEVC cannot play most phone videos, so the page then shows single frames, starting with the one that scored lowest.
4. Approve or reject. An approved copy goes to a folder named `compressed` next to the original. A rejected copy is removed. Originals always stay.

After a restart the list is still there, and waits until you press Continue. The video that was running starts again from its beginning.

The page can list the folders of this computer, so its server answers only this computer, and refuses requests from other sites. Other people who use this computer at the same time could open the page too. They see the videos added from folders, but not those that someone added from Immich.

## Videos from Immich

Set `IMMICH_URL` before you start the page. In PowerShell:

```powershell
$env:IMMICH_URL = "http://your-immich-server:2283"
npm run server
```

1. Create an API key in Immich under Account settings, API keys, with the permissions `asset.read`, `asset.view`, `asset.download`, `album.read` and `user.read`.
2. Click "Replace videos in Immich" and paste the key. "Replace videos" on the start page of the photo app leads here too. The program keeps it in memory only. It forgets the key when you sign out, after 30 minutes without use, and when it stops.
3. The library opens with your videos. Choose some and add them. "Add from Immich" opens it again.

Each video is downloaded when its turn comes, and is used only when it matches the checksum that Immich records. Each user signs in with their own key and sees only their own videos.

An approved copy stays in the program's working folder, and "Save copy" downloads it. "Remove from list" deletes the copy. Nothing changes in Immich until you replace a video.

After a restart, or when you have signed out, your videos wait until you sign in again. When Immich does not answer, the list pauses.

## Replace videos in Immich

**This has not been tried on a real Immich server yet.** Use a test user and videos you can lose first, and check that AV1 plays on your devices.

1. The API key also needs `asset.upload`, `asset.copy`, `asset.update`, `asset.delete`, `tag.read`, `tag.asset`, `album.update`, `sharedLink.read`, `face.read`, `face.update` and `face.create`. Videos in stacks need `stack.read` and `stack.update`, and videos in shared albums need `activity.read`.
2. Approve copies, click "Replace ... approved videos in Immich", and confirm.

Each copy is uploaded as a new video and gets the date, location, description, albums, tags and people of the original. The original goes to the Immich trash only after both were compared. The trash must be on in Immich. "Restore original" takes it out of the trash again, as long as Immich has not emptied it.

If something fails, the original stays where it is. "Finish replacing" goes on from there, also after a restart. When it fails the same way each time, "Give up" ends the replacement, and Immich then has both videos. If Immich has lost the original meanwhile, "Save original" downloads the copy from the working folder. Keep the working folder until every replacement is finished: it holds the record of each step.

A phone that still has a video and backs up to Immich may upload the original again after Immich has emptied the trash. "Find returned originals" finds such videos, shows what differs from the compressed one, and moves the ones you choose to the trash. An original with an album, tag or text that the compressed video lacks is left out.

## The command

```text
npm run video:files -- [--out folder] [--limit 60] files or folders...
```

- Copies go to a folder named `compressed` next to the originals, or to the `--out` folder. They keep the file name, except for `.mov` files, and the file date.
- A file that already has a copy there is skipped, so you can stop with Ctrl+C and run the same command again.
- A folder is read without its subfolders.
- `--limit` is the lowest quality score allowed, from 30 to 95. A higher limit gives larger files.
- A report with every score is saved as JSON in the output folder, or in `video/.work/` without `--out`. It holds file names.

Set `VIDEO_WORK_DIR` to keep the working files somewhere other than `video/.work/`. Each video needs free space of twice its size while it is compressed, and of three times its size when it comes from Immich. The page also keeps copies there until you decide on them.

## What it does with each video

1. It tests short samples at several AV1 settings and scores frames against the original with SSIMULACRA 2.
2. It picks the smallest result in which every scored frame reaches the limit, and encodes the whole video.
3. It copies the audio unchanged, and the original's metadata byte for byte.
4. It checks the copy: 12 frames from the whole video must reach the limit, the file must play without errors, every frame must have its original time, the audio must be identical and ExifTool must read the same metadata.

If a check fails, or the copy is not at least 10% and 100 kB smaller, there is no copy and the tool says why.

The limit of 60 comes from a blind test by one person ([VC01](../docs/phase5/vc01-trial.md)). Compare some copies yourself before you delete any original.

## HDR, several tracks and .mov files

- 10-bit video stays 10-bit. HDR10 and HLG keep their colours and brightness data. If any of that data would be lost, as may happen with HDR10+, the original is kept.
- An HDR frame is scored twice, once for its normal light and once for its highlights, and the lower score counts. The limit of 60 comes from a test with normal video, so compare HDR copies with more care. Single frames of HDR video are shown converted for a normal screen.
- Every audio track and MP4 subtitle track (`mov_text`) is kept unchanged, with its language and start time.
- A copy is always an `.mp4` file. The copy of `trip.mov` is `trip.mp4`, or `trip.mov.mp4` when the folder also has a `trip.mp4`.

These formats were tested with generated files only, not with files from a real camera.

## Not supported yet

These are left alone, with the reason shown:

- Dolby Vision and HDR Vivid
- QuickTime `.mov` files with extra tracks, which iPhones write, or with uncompressed sound
- data tracks, chapters stored as a track, and tracks that name each other as alternatives
- interlaced video

AV1 plays in current browsers and on recent phones and TVs. Older devices and some editors cannot open it.

## Tests

`node --test tests/video/`. The tests with real programs use ffmpeg and ExifTool from `.cache/tools/` or from the settings above, and are skipped without them.
