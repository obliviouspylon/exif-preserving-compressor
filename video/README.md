# Video compression tool

Makes smaller copies of video files on this computer. It never changes or deletes an original. The photo app does not need it.

It is a command for now. A page and the Immich connection come later.

## Set up

You need Node 22 or newer and three programs, which this repository does not include:

| Program | Tested version | Where |
|---|---|---|
| ffmpeg and ffprobe, with the `libsvtav1` encoder | 9.1 | https://ffmpeg.org/download.html |
| ExifTool | 13.70 | https://exiftool.org |

- **Windows:** `winget install Gyan.FFmpeg` and `winget install OliverBetz.ExifTool`
- **Debian and Ubuntu:** `sudo apt install ffmpeg libimage-exiftool-perl`

The tool looks for `ffmpeg`, `ffprobe` and `exiftool` on `PATH`. To use others, set `FFMPEG_PATH`, `FFPROBE_PATH` and `EXIFTOOL_PATH`, or `EXIFTOOL_DIR` for an unpacked ExifTool folder. It tells you at the start when a program is missing, and warns when one is older than the tested version.

## Use

```text
node video/compress.mjs [--out folder] [--limit 60] files or folders...
```

- Copies go to a folder named `compressed` next to the originals, or to the `--out` folder. They keep the file name and the file date.
- A file that already has a copy there is skipped, so you can stop with Ctrl+C and run the same command again.
- A folder is read without its subfolders.
- `--limit` is the lowest quality score allowed, from 30 to 95. A higher limit gives larger files.
- A report with every score is saved as JSON in the output folder, or in `video/.work/` without `--out`. It holds file names.

Set `VIDEO_WORK_DIR` to keep the working files somewhere other than `video/.work/`. They need free space of twice the size of the video and are removed after each video.

## What it does with each video

1. It tests short samples at several AV1 settings and scores frames against the original with SSIMULACRA 2.
2. It picks the smallest result in which every scored frame reaches the limit, and encodes the whole video.
3. It copies the audio unchanged, and the original's metadata byte for byte.
4. It checks the copy: 12 frames from the whole video must reach the limit, the file must play without errors, every frame must have its original time, the audio must be identical and ExifTool must read the same metadata.

If a check fails, or the copy is not at least 10% and 100 kB smaller, there is no copy and the tool says why.

The limit of 60 comes from a blind test by one person ([VC01](../docs/phase5/vc01-trial.md)). Compare some copies yourself before you delete any original.

## Not supported yet

These are left alone, with the reason shown:

- HDR and 10-bit video
- QuickTime `.mov` files
- more than one audio track, subtitles and data tracks
- interlaced video

AV1 plays in current browsers and on recent phones and TVs. Older devices and some editors cannot open it.

## Tests

`node --test tests/video/`. The tests with real programs use ffmpeg and ExifTool from `.cache/tools/` or from the settings above, and are skipped without them.
