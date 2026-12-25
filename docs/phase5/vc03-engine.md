# Video engine: tickets VC03, VC04 and VC05

Date: 2026-12-24. `video/` holds the compression engine and a command for local files. `video/README.md` explains how to use it. The page for local files came next ([VC06](vc06-page.md)). The Immich connection followed on 2026-12-25 ([VC07](vc07-immich-read.md), [VC08](vc08-replace.md)). The engine came first because it can be tested without them.

## Result on the owner's 22 clips, whole files

| | |
|---|---|
| Smaller copies made | 19 |
| Originals kept, because a copy would not be 10% smaller | 3 |
| Failed | 0 |
| All 22 files together | 396 MB to 172 MB, 57% smaller |
| Saving of a single copied file | 15% to 96% |
| Quality values chosen | 20 to 42 |

VC01 estimated 63%, from up to 4 seconds of each clip. The whole files need slightly better quality, because more frames are scored and the worst one decides.

The run took about 22 minutes for clips of 2 to 17 seconds, two at a time on an Intel i7-1165G7. One 17 second 4K clip at 60 frames per second took 8 minutes.

All 19 copies also open in Edge with the right size and length. Edge on this computer cannot show the HEVC originals, so only the screen recording could be compared with its original there.

## What differs from the plan

- **No skip rule by bitrate.** The screen recording has the fewest bits per pixel and still shrinks, and another clip has many and does not. The sample encodes decide.
- **Metadata is copied as MP4 boxes**, not with ExifTool. ExifTool only checks the result.
- **Frames are scored in pairs of neighbours.** SVT-AV1 gives every second frame less quality. Samples at an even distance missed those frames and chose settings that were too low.
- **Colours follow the container.** A screen recording names one colour standard in the container and another in the video stream. The copy and the scoring use the container's.
- **The last frame's display time** is written back into the file structure, because ffmpeg does not keep it.
- **`.mov`, 10-bit and HDR** came later ([formats and speed](formats-and-speed.md)).
- **The quality value stays from 18 to 42**, close to the range VC01 tried.

## Limits

- The score limit of 60 comes from one viewer and six clips. The same viewer then watched the finished copies of all 19 compressed clips and saw no difference.
- 12 frames of the whole video are scored in the final check. A short bad scene between them can be missed.
- A file cannot be resumed in the middle. A repeated command skips the finished files.
