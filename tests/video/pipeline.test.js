// The whole video tool with real programs, on clips ffmpeg generates. Skipped
// when ffmpeg or ExifTool is not in .cache/tools or the environment.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runExifTool } from '../../server/exiftool.mjs';
import { readPayloads, samePayloads } from '../../video/hdr10plus.mjs';
import { compressVideo } from '../../video/pipeline.mjs';
import { probe, readHdrData } from '../../video/probe.mjs';
import { readTags } from '../../video/readback.mjs';
import { grabFrames, Scorer } from '../../video/score.mjs';
import { run } from '../../video/tools.mjs';
import { audioHash, readSubtitles } from '../../video/validate.mjs';
import { videoTools } from '../helpers/video-tools.js';

const tools = await videoTools();
const options = { skip: tools.missing ?? false };

const dir = mkdtempSync(join(tmpdir(), 'video-test-'));
const workDir = join(dir, 'work');
let scorer;
before(() => { scorer = new Scorer(2); });
after(async () => { await scorer.close(); rmSync(dir, { recursive: true, force: true }); });

const PICTURE = 'testsrc2=size=320x240:rate=30:duration=2,noise=alls=6:allf=t,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv';
const SOUND = 'sine=frequency=440:duration=2';
// A clip with a needlessly high bitrate, so there is something to save.
async function makeClip(name, { picture = PICTURE, video = ['-c:v', 'libx264', '-crf', '6', '-preset', 'veryfast'], inputs = [], extra = [] } = {}) {
  const file = join(dir, name);
  await run(tools.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', picture, '-f', 'lavfi', '-i', SOUND, ...inputs, ...(extra.includes('-map') ? [] : ['-map', '0', '-map', '1']), ...video, '-c:a', 'aac', ...extra, file]);
  return file;
}
const compress = (input, name = 'out.mp4', more = {}) => compressVideo({ tools, scorer, input, output: join(dir, 'out', name), workDir, ...more });
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');

test('a clip with rotation, dates, a location and an unknown box keeps all of it', options, async () => {
  const plain = await makeClip('plain.mp4');
  const file = join(dir, 'Ünï – 写真.mp4');
  await run(tools.ffmpeg, ['-v', 'error', '-y', '-display_rotation', '90', '-i', plain, '-c', 'copy', file]);
  const tags = ['-overwrite_original', '-charset', 'filename=utf8', '-QuickTime:CreateDate=2025:03:04 05:06:07', '-Track1:TrackCreateDate=2025:03:04 05:06:07', '-Keys:GPSCoordinates=1.5, 2.5, 3', '-UserData:GPSCoordinates=1.5, 2.5, 3', '-Keys:Make=Maker', '-Keys:Model=Phone 5', '-Keys:CreationDate=2025:03:04 07:06:07+02:00', file];
  assert.equal((await runExifTool(tools.exiftool, ['-@', '-'], tags.join('\n'))).code, 0);
  const trailer = Buffer.from('0000001473656664deadbeef0102030405060708', 'hex');
  writeFileSync(file, Buffer.concat([readFileSync(file), trailer]));
  utimesSync(file, new Date(1.6e12), new Date(1.6e12));
  const original = sha(file);

  const steps = new Set();
  const r = await compress(file, 'Ünï – 写真.mp4', { onProgress: p => steps.add(p.step.replace(/ \d+$/, '')) });
  assert.equal(r.status, 'compressed', r.reason);
  assert.ok(r.newBytes < 0.9 * r.bytes);
  assert.ok(r.score >= 60);
  assert.deepEqual([...steps], ['Reading', 'Testing quality', 'Encoding at quality', 'Checking']);
  const out = join(dir, 'out', 'Ünï – 写真.mp4');
  assert.equal(sha(file), original, 'the original is untouched');
  assert.equal(statSync(out).mtimeMs, 1.6e12);
  assert.ok(readFileSync(out).subarray(-trailer.length).equals(trailer), 'unknown data after the video is kept');

  const [a, b] = await Promise.all([probe(tools, file), probe(tools, out)]);
  assert.equal(b.video.codec, 'av1');
  assert.equal(b.video.rotation, a.video.rotation);
  assert.notEqual(a.video.rotation, 0);
  assert.deepEqual(b.frames.map(f => f.time), a.frames.map(f => f.time));
  assert.equal(await audioHash(tools, out), await audioHash(tools, file));
  const tagsOut = await readTags(tools, out);
  assert.equal(tagsOut['QuickTime:CreateDate'], '2025:03:04 05:06:07');
  assert.equal(tagsOut['Keys:Model'], 'Phone 5');
  assert.match(String(tagsOut['Keys:GPSCoordinates']), /^1\.5 2\.5 3$/);
  assert.deepEqual(readdirSync(workDir), [], 'the working files are gone');

  // An existing file is never replaced.
  const first = sha(out);
  assert.equal((await compress(file, 'Ünï – 写真.mp4')).status, 'failed');
  assert.equal(sha(out), first);
  assert.ok(!readdirSync(join(dir, 'out')).some(f => f.endsWith('.part')));
});

test('uneven frame times and a rate above 240 are kept exactly', options, async () => {
  const file = await makeClip('uneven.mp4', { picture: `${PICTURE},settb=1/90000,setpts='PTS+mod(N*N\\,7)*200'`, extra: ['-fps_mode', 'passthrough', '-enc_time_base', '1:90000', '-video_track_timescale', '90000'] });
  const r = await compress(file, 'uneven.mp4');
  assert.equal(r.status, 'compressed', r.reason);
  const [a, b] = await Promise.all([probe(tools, file), probe(tools, join(dir, 'out', 'uneven.mp4'))]);
  assert.ok(a.video.declaredRate > 240, `the test clip declares ${a.video.declaredRate}`);
  assert.ok(new Set(a.frames.slice(1).map((f, i) => (f.time - a.frames[i].time).toFixed(4))).size > 3, 'the test clip is uneven');
  assert.ok(a.frames.every((f, i) => Math.abs(f.time - b.frames[i].time) < 0.0001));
});

const deep = (transfer, more = '') => ({
  // Less noise: in HLG most of this picture is very bright.
  picture: PICTURE.replace('alls=6', 'alls=2').replace('yuv420p', 'yuv420p10le').replace(/bt709/g, transfer === 'bt709' ? 'bt709' : 'bt2020').replace('color_trc=bt2020', `color_trc=${transfer}`).replace('colorspace=bt2020', 'colorspace=bt2020nc'),
  video: ['-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '4', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1', '-x265-params', `log-level=error${more}`],
});
const MASTER = ':hdr10=1:repeat-headers=1:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400';

for (const [name, transfer, more] of [['10-bit', 'bt709'], ['HLG', 'arib-std-b67'], ['HDR10', 'smpte2084', MASTER]]) test(`${name}: bit depth, colours and brightness data are kept`, options, async () => {
  const file = await makeClip(`${transfer}.mp4`, deep(transfer, more));
  const r = await compress(file, `${transfer}.mp4`);
  assert.equal(r.status, 'compressed', r.reason);
  assert.equal(r.hdr, name !== '10-bit');
  const out = join(dir, 'out', `${transfer}.mp4`);
  const { video } = await probe(tools, out);
  assert.equal(video.pixelFormat, 'yuv420p10le');
  assert.equal(video.transfer, transfer);
  if (more) {
    const data = await readHdrData(tools, out);
    assert.equal(data.length, 60);
    for (const [light, master] of data) {
      assert.equal(light.max_content, 1000);
      assert.equal(master.max_luminance, 1000);
    }
  }
});

test('HDR10+: the data of every frame is kept, with rotation, two sound tracks and uneven times', options, async () => {
  // x265 reads the data from a file. Each frame gets its own values.
  const scenes = Array.from({ length: 60 }, (_, i) => ({
    BezierCurveData: { Anchors: [102, 205, 307, 410, 512, 614, 717, 819, 922], KneePointX: 17, KneePointY: 64 },
    LuminanceParameters: { AverageRGB: 1000 + i, LuminanceDistributions: { DistributionIndex: [1, 5, 10, 25, 50, 75, 90, 95, 99], DistributionValues: [3, 9000 + i, 95, 10, 50, 300, 1500, 4000, 8000] }, MaxScl: [9000 + i, 8000, 7000] },
    NumberOfWindows: 1, TargetedSystemDisplayMaximumLuminance: 400, SceneFrameIndex: i, SceneId: 0, SequenceFrameIndex: i,
  }));
  const json = join(dir, 'hdr10plus.json');
  writeFileSync(json, JSON.stringify({ JSONInfo: { HDR10plusProfile: 'B', Version: '1.0' }, SceneInfo: scenes, SceneInfoSummary: { SceneFirstFrameIndex: [0], SceneFrameNumbers: [60] }, ToolInfo: { Tool: 'test', Version: '1' } }));
  // A colon separates the settings of x265, so the path must have none.
  const { picture, video } = deep('smpte2084', `${MASTER}:bframes=3:dhdr10-info=${relative(process.cwd(), json).replaceAll('\\', '/')}`);
  const plain = await makeClip('plus-plain.mp4', {
    picture: `${picture},settb=1/90000,setpts='PTS+mod(N*N\\,7)*200'`,
    video,
    inputs: ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=2'],
    extra: ['-map', '0', '-map', '1', '-map', '2', '-fps_mode', 'passthrough', '-enc_time_base', '1:90000', '-video_track_timescale', '90000'],
  });
  const file = join(dir, 'plus.mp4');
  await run(tools.ffmpeg, ['-v', 'error', '-y', '-display_rotation', '90', '-i', plain, '-map', '0', '-c', 'copy', file]);
  const before = await readPayloads(tools, file, 'hevc');
  assert.equal(new Set(before.map(b => b?.toString('hex'))).size, 60, 'the test clip has its own data in each frame');

  const r = await compress(file, 'plus.mp4');
  assert.equal(r.status, 'compressed', r.reason);
  const out = join(dir, 'out', 'plus.mp4');
  assert.ok(samePayloads(before, await readPayloads(tools, out, 'av1')));
  const data = await readHdrData(tools, out);
  assert.equal(data.length, 60);
  assert.ok(data.every((list, i) => Math.abs(list.find(s => /HDR10\+/.test(s.side_data_type)).average_maxrgb - (1000 + i) / 1e5) < 1e-9), 'a player reads the right data at each frame');
  assert.equal(await audioHash(tools, out), await audioHash(tools, file));
  const [a, b] = await Promise.all([probe(tools, file), probe(tools, out)]);
  assert.ok(a.frames.every((f, i) => Math.abs(f.time - b.frames[i].time) < 0.0001));
  assert.equal(b.video.rotation, a.video.rotation);
});

test('HDR: damage only in the bright parts lowers the score', options, async () => {
  const video = { width: 320, height: 240, transfer: 'smpte2084', range: 'tv', primaries: 'bt2020', matrix: 'bt2020nc' };
  const make = async (name, bright) => {
    const file = join(dir, name);
    // Everything here is brighter than 203 nits (PQ 0.58), the white of normal video.
    await run(tools.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=size=320x240:rate=30:duration=0.4,format=yuv420p10le,geq=lum='${bright}':cb=512:cr=512,setparams=range=tv:color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc`, '-c:v', 'libx265', '-x265-params', 'log-level=error:lossless=1', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1', file]);
    return (await grabFrames(tools, file, [3], video)).frames[0];
  };
  const [plain, damaged] = await Promise.all([make('bright.mp4', '600+100*X/W'), make('bright2.mp4', '600+100*X/W+25*mod(floor(X/4)+floor(Y/4),2)')]);
  assert.ok(await scorer.score(plain, plain, video) > 99);
  assert.ok(await scorer.score(plain, damaged, video) < 60);
});

test('a .mov file becomes an .mp4 with the same metadata', options, async () => {
  const plain = await makeClip('quicktime.mov');
  const tags = ['-overwrite_original', '-QuickTime:CreateDate=2025:03:04 05:06:07', '-Keys:GPSCoordinates=1.5, 2.5, 3', '-Keys:Model=Phone 5', plain];
  assert.equal((await runExifTool(tools.exiftool, ['-@', '-'], tags.join('\n'))).code, 0);
  const r = await compress(plain, 'quicktime.mp4');
  assert.equal(r.status, 'compressed', r.reason);
  const after = await readTags(tools, join(dir, 'out', 'quicktime.mp4'));
  assert.equal(after['Keys:Model'], 'Phone 5');
  assert.equal(after['QuickTime:CreateDate'], '2025:03:04 05:06:07');
});

test('a second audio track that starts later and subtitles are kept', options, async () => {
  const text = join(dir, 'text.srt');
  writeFileSync(text, '1\n00:00:00,300 --> 00:00:00,900\nHello\n\n2\n00:00:01,200 --> 00:00:01,700\nSecond line\n');
  const file = await makeClip('tracks.mp4', {
    inputs: ['-itsoffset', '0.4', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1.5', '-i', text],
    extra: ['-map', '0', '-map', '1', '-map', '2', '-map', '3', '-c:s', 'mov_text', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=deu', '-metadata:s:s:0', 'language=fra', '-disposition:a:1', '0'],
  });
  const r = await compress(file, 'tracks.mp4');
  assert.equal(r.status, 'compressed', r.reason);
  const out = join(dir, 'out', 'tracks.mp4');
  const { streams } = await probe(tools, out);
  assert.deepEqual(streams.map(s => s.type), ['video', 'audio', 'audio', 'subtitle']);
  assert.ok(streams[2].start > 0.35, 'the second track still starts later');
  assert.equal(await audioHash(tools, out), await audioHash(tools, file));
  assert.match(await readSubtitles(tools, out), /0\.300000,0\.600000/);
  const tags = await readTags(tools, out);
  const languages = Object.keys(tags).filter(k => k.endsWith(':MediaLanguageCode')).map(k => tags[k]);
  assert.deepEqual(['eng', 'deu', 'fra'].filter(l => !languages.includes(l)), []);
});

test('videos the tool does not know are kept with a reason', options, async () => {
  const damaged = await makeClip('damaged.mp4', { extra: ['-movflags', '+faststart'] });
  truncateSync(damaged, Math.floor(statSync(damaged).size / 2));
  const html = join(dir, 'page.mp4');
  writeFileSync(html, '<!doctype html><title>502 Bad Gateway</title>');
  const playlist = join(dir, 'list.mp4');
  writeFileSync(playlist, `#EXTM3U\n#EXTINF:1,\n${join(dir, 'plain.mp4')}\n`);
  const cases = await Promise.all([
    makeClip('chroma.mp4', { video: ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv422p'] }),
  ]);
  const reasons = [/pixel format/];
  for (const [i, file] of [...cases, damaged, html, playlist].entries()) {
    const r = await compress(file, `blocked-${i}.mp4`);
    assert.notEqual(r.status, 'compressed', file);
    assert.match(r.reason, reasons[i] ?? /./);
  }
  assert.ok(!existsSync(join(dir, 'out')) || !readdirSync(join(dir, 'out')).some(f => f.startsWith('blocked')));
});

test('a small file, a limit no copy reaches and a stopped job leave nothing behind', options, async () => {
  const small = await makeClip('small.mp4', { video: ['-c:v', 'libx264', '-crf', '40', '-preset', 'slow'] });
  assert.match((await compress(small, 'small.mp4')).reason, /smaller enough/);
  const plain = await makeClip('plain2.mp4');
  assert.match((await compress(plain, 'strict.mp4', { settings: { limit: 99 } })).reason, /No tested quality/);
  const stop = new AbortController();
  await assert.rejects(compress(plain, 'stopped.mp4', { signal: stop.signal, onProgress: p => { if (p.step.startsWith('Encoding')) stop.abort(); } }));
  for (const name of ['small.mp4', 'strict.mp4', 'stopped.mp4']) assert.ok(!existsSync(join(dir, 'out', name)), name);
  assert.deepEqual(readdirSync(workDir), []);
});
