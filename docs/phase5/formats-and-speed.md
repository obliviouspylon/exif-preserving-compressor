# Video tool: speed trial, .mov, 10-bit and HDR

Date: 2026-12-25. All measurements are from an Intel i7-1165G7 laptop with four cores.

## Speed

| Idea | Result | Decision |
|---|---|---|
| Faster SVT-AV1 presets | At a score of 60 on six clips, preset 6 took about 15% less time for files 6% to 18% larger. Preset 7 made them 21% to 76% larger, preset 8 40% to 83% | Keep preset 5 |
| Test the samples side by side | Same files, no less time: one encode already uses all cores | Not built |
| Two videos at once | Each one took about twice as long | Not built |
| Encoder of the graphics chip | This chip has no AV1. Its HEVC saved less in VC01 and moved frames | Not built |
| Stop the quality search when a score is at most 1.3 above the limit, not 0.7 | Replayed on the scores of 19 clips: 49 test encodes, not 53. One clip gets a quality value one step better | Built |

A video of 58 seconds in 1080p took 115 seconds: 51 for testing quality, 52 for the encode and 12 for reading and checking. Testing takes about the same time for every video longer than 12 seconds, so long videos are faster per minute than short clips.

## .mov

The copy is an MP4 file. ExifTool lists a few details of how QuickTime describes a track, and an MP4 file has no place for them: the encoder's vendor, the second handler entry and the sound layout. These may differ. The number of channels, the sample rate and the sound itself are compared separately. Any other lost tag still keeps the original.

## 10-bit and HDR

- The encoder writes 10-bit AV1 for 10-bit video, and the check compares the bit depth.
- SSIMULACRA 2 is made for normal video. Each HDR frame becomes two normal pictures: one shows light up to 203 nits, the other up to 1000 nits. The lower score counts. A test proves that damage only above 203 nits lowers the score. Light above 1000 nits is not scored.
- The mastering display and content light data of every frame must be the same in the copy, within the precision of AV1.
- Dolby Vision and HDR Vivid stay blocked.

## HDR10+

HDR10+ adds data to each frame that tells a screen how bright it is. SVT-AV1 in ffmpeg 9.1 drops this data. A test clip had it in all 60 frames before the encode and in none after it.

`video/hdr10plus.mjs` therefore copies it. It reads the data from the HEVC original, where it is in SEI messages. It writes the same bytes into the finished AV1 file as metadata OBUs, right before the frame that is shown. Only the table of frame sizes and positions in the file changes with it. The picture and sound data stay the same.

Two checks follow. The bytes must match in every frame, and ffprobe must read the same values from both files. If one check fails, the original is kept.

HDR10+ in an AV1 original is not copied, so such an original is kept.

## Several audio tracks and subtitles

ffmpeg copies every audio track and every `mov_text` subtitle track. The check compares the stored sound, each subtitle with its time, and the start of each track to within 2 ms. A test uses a clip with two audio tracks, one of them starting later, and subtitles in a third language. Tracks linked by a `tref` box and all data tracks stay blocked, because ffmpeg drops the link.

## Codec filter

Immich 4.0.0 has no codec in its search or its list of videos. The library's codec filter therefore reads it from the files (`video/codec.mjs`). It asks Immich for parts of 16 KB with a `Range` header and follows the box sizes to the entry that names the codec, which takes one to four requests for a usual file. It looks at up to 240 videos for each click, six at a time, and remembers the result by checksum until the program stops. The other filters run first.

Immich sends originals with the same function as its video playback, which it documents as able to send parts. This was read in its source for v4.0.0 and tested against the mock. The filter also passed by hand on a real server on 2026-12-25. If a server sends the whole file instead, the request is dropped and the page says that the filter does not work.

## Limits

- No real HDR, 10-bit or `.mov` file from a camera was available. The tests use generated clips and one 4K clip converted to HDR10.
- Nobody has compared HDR copies by eye. The limit of 60 is not confirmed for HDR.
- HDR10+ was tested with generated clips only, not with a file from a phone. Nobody has watched a copy on an HDR10+ screen.
- The larger position table for files above 4 GB is written but was not tested.
- Scoring a 4K HDR video uses about 2.4 GB of memory.
- Edge plays the converted `.mov` and the HDR copy. Playwright's Firefox cannot decode AV1 on this computer, so it was not checked there.
