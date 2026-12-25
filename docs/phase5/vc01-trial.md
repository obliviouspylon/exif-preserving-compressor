# VC01: video compression trial

Date: 2026-12-24. This trial decides whether the video tool of Phase 5 is worth building. No tool code exists yet. The trial scripts and clips are not in the repository.

## Setup

- 22 clips of the owner: 19 from a phone (HEVC, 720p to 4K, some at 60 or 120 frames per second), one screen recording, one security camera clip and one from a chat app. All are 8-bit standard video.
- Up to 4 seconds from the middle of each clip. The screen recording was used whole.
- ffmpeg 9.1 (gyan.dev, full build) and ExifTool 13.70 on an Intel i7-1165G7 laptop.
- Encoders: SVT-AV1 preset 5, x265 preset slow, and Intel Quick Sync HEVC.
- Scores: SSIMULACRA 2 on six frames per clip with the photo app's own code, and VMAF.

## Size and speed

| Setting | Space saved, all clips | Megapixels per second |
|---|---:|---:|
| AV1, 24 | 38% | 47 |
| AV1, 30 | 61% | 45 |
| AV1, 36 | 76% | 44 |
| x265, 22 | 52% | 12 |
| x265, 26 | 73% | 15 |
| Quick Sync, 25 | 72% | 114 |

The settings of two encoders do not mean the same quality. At equal average SSIMULACRA 2, AV1 saves more than x265 at scores of 50 and 60. At 70, on the seven clips where all three encoders can be compared, x265 saves more in total. Quick Sync saves less than both at every score.

AV1 is the default encoder: about as small as x265 and three to five times faster.

## What the owner sees

The owner compared the original with AV1 at 24, 30 and 36 on six clips in a blind test, in random order, with two pairs of identical clips as a check. Both identical pairs were called the same.

- In 5 of 18 pairs the original looked better, in 2 the compressed clip looked better, and in 11 there was no difference.
- The lowest SSIMULACRA 2 of the six frames separates these answers. In the five pairs where the original looked better it was 42 to 58. No pair above 58 was one of them. Three pairs below 58 also showed no difference, or looked better compressed.
- VMAF does not separate them. The original looked better in pairs with a VMAF of 86 to 96, and there was no difference in pairs with 78 and 85.

**Quality limit: the worst sampled frame must score at least 60.** The photo limit of 80 does not work here: no clip from the phone's camera reached it on every frame at any AV1 setting. The limit rests on one viewer and 18 pairs, so it has to be checked on the other clips before it is final.

## Savings at that limit

Each clip gets the smallest file with a score of at least 60, between the measured settings, and must save at least 10%.

- All clips together: 63% smaller.
- 18 of the 19 phone clips and the screen recording shrink, by 26% to 98%.
- Three originals are kept: one phone clip, the security camera clip and the chat app clip.

## Metadata

Tested on six clips.

- ffmpeg and ExifTool together keep the date, location and rotation, but lose Samsung's own data, such as the phone model and the stored preview.
- Copying the original's `udta`, `meta` and `sefd` boxes byte for byte, and the dates in the headers, keeps every tag on the five phone clips. Only durations and frame rate differ slightly.
- The audio stays bit-identical when it is copied.
- `-enc_time_base demux` keeps every frame time in AV1 on the three clips tested. Without it, frames move by up to 14 ms.

## Problems found

- SVT-AV1 refuses more than 240 frames per second. The screen recording has uneven frame times and its header claims 90,000. The tool must encode such files at a fixed rate and write the original frame times back.
- Quick Sync moved frames by up to 67 ms on two of three clips.
- The security camera file has large blocks of its own that the metadata copy does not carry. Such files are left alone.
- No HDR clip was in the set, so detection of HDR is untested.
