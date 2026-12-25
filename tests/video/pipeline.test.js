// The whole video tool with real programs, on clips ffmpeg generates. Skipped
// when ffmpeg or ExifTool is not in .cache/tools or the environment.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TESTED_VERSION, runExifTool } from '../../server/exiftool.mjs';
import { compressVideo } from '../../video/pipeline.mjs';
import { probe } from '../../video/probe.mjs';
import { readTags } from '../../video/readback.mjs';
import { Scorer } from '../../video/score.mjs';
import { findTools, run } from '../../video/tools.mjs';
import { audioHash } from '../../video/validate.mjs';

const cache = fileURLToPath(new URL('../../.cache/tools/', import.meta.url));
const local = {};
const ffmpegDir = existsSync(join(cache, 'ffmpeg')) && readdirSync(join(cache, 'ffmpeg')).map(d => join(cache, 'ffmpeg', d, 'bin')).find(d => existsSync(d));
if (ffmpegDir) for (const name of ['ffmpeg', 'ffprobe']) local[`${name.toUpperCase()}_PATH`] = join(ffmpegDir, process.platform === 'win32' ? `${name}.exe` : name);
if (existsSync(join(cache, 'exiftool', `Image-ExifTool-${TESTED_VERSION}`))) local.EXIFTOOL_DIR = join(cache, 'exiftool', `Image-ExifTool-${TESTED_VERSION}`);
const tools = await findTools({ ...local, ...process.env }).catch(e => ({ missing: e.message }));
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

test('videos the tool does not know are kept with a reason', options, async () => {
  const damaged = await makeClip('damaged.mp4', { extra: ['-movflags', '+faststart'] });
  truncateSync(damaged, Math.floor(statSync(damaged).size / 2));
  const html = join(dir, 'page.mp4');
  writeFileSync(html, '<!doctype html><title>502 Bad Gateway</title>');
  const playlist = join(dir, 'list.mp4');
  writeFileSync(playlist, `#EXTM3U\n#EXTINF:1,\n${join(dir, 'plain.mp4')}\n`);
  const cases = await Promise.all([
    makeClip('tenbit.mp4', { video: ['-c:v', 'libx265', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p10le'] }),
    makeClip('hdr.mp4', { video: ['-c:v', 'libx264', '-preset', 'veryfast', '-vf', 'setparams=color_trc=smpte2084'] }),
    makeClip('two.mp4', { extra: ['-map', '0', '-map', '1', '-map', '1'] }),
    makeClip('quicktime.mov'),
  ]);
  const reasons = [/pixel format/, /HDR/, /more than one audio/, /\.mov/];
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
