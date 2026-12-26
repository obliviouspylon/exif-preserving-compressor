// The rules of the video tool that need no ffmpeg: probing, blocking, the
// quality search, the MP4 boxes and the metadata comparison.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockReason } from '../../video/classify.mjs';
import { makeBox, matchLength, parseBoxes, BoxError } from '../../video/boxes.mjs';
import { copyName } from '../../video/files.mjs';
import { colourLabel, parseHdrData, parsePackets, parseProbe, sameHdrData } from '../../video/probe.mjs';
import { encodeArgs } from '../../video/pipeline.mjs';
import { changedTags } from '../../video/readback.mjs';
import { DEFAULTS, pickSegments, retryQuality, sampleIndexes, searchQuality, worthIt } from '../../video/search.mjs';
import { withLocalTools } from '../../video/local-tools.mjs';
import { compareVideos } from '../../video/validate.mjs';
import { findTools, parseFfmpegVersion } from '../../video/tools.mjs';

const VIDEO = { index: 0, codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080, pix_fmt: 'yuv420p', color_range: 'tv', color_primaries: 'bt709', color_transfer: 'bt709', color_space: 'bt709', r_frame_rate: '30/1', avg_frame_rate: '2997/100', time_base: '1/90000', side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }] };
const AUDIO = { index: 1, codec_type: 'audio', codec_name: 'aac' };
const BOXES = { brand: 'mp42', tracks: 2, hiddenData: false };
const frames = Array.from({ length: 60 }, (_, k) => ({ time: k / 30, size: 1000, key: k % 30 === 0 }));
const info = (video = {}, more = []) => ({ ...parseProbe({ format: { duration: '2.0' }, streams: [{ ...VIDEO, ...video }, AUDIO, ...more] }), frames, bytes: 60_000 });

test('probe: reads rotation, rates and timescale, and hides packets an edit list drops', () => {
  const { video } = info();
  assert.equal(video.rotation, -90);
  assert.equal(video.declaredRate, 30);
  assert.equal(video.averageRate, 29.97);
  assert.equal(video.timescale, 90000);
  assert.deepEqual(parsePackets('0.1,20,___\n0.0,10,K__\r\n-0.1,5,KD_\nN/A,5,___\n').map(f => [f.time, f.size, f.key]), [[0, 10, true], [0.1, 20, false]]);
  assert.equal(colourLabel(video), 'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709');
  assert.equal(colourLabel({ range: 'unknown', primaries: 'unknown', transfer: 'unknown', matrix: 'unknown' }), 'null');
});

test('classify: a normal phone video passes, and everything untested is blocked with a reason', () => {
  assert.equal(blockReason(info(), BOXES), null);
  assert.equal(blockReason(info(), { ...BOXES, brand: 'qt  ' }), null);
  for (const color_transfer of ['bt709', 'smpte2084', 'arib-std-b67']) assert.equal(blockReason(info({ color_transfer, pix_fmt: 'yuv420p10le' }), BOXES), null);
  assert.equal(blockReason(info({}, [AUDIO, { index: 3, codec_type: 'subtitle', codec_name: 'mov_text' }]), { ...BOXES, tracks: 4 }), null);
  const cases = [
    [info({ side_data_list: [{ side_data_type: 'DOVI configuration record' }] }), BOXES, /Dolby Vision/],
    [info({ pix_fmt: 'yuv422p10le' }), BOXES, /pixel format yuv422p10le/],
    [info({ field_order: 'tt' }), BOXES, /Interlaced/],
    [info({ codec_name: 'mpeg4' }), BOXES, /codec mpeg4/],
    [info({ width: 1921 }), BOXES, /size 1921x1080/],
    [info({}, [{ index: 2, codec_type: 'subtitle', codec_name: 'eia_608' }]), { ...BOXES, tracks: 3 }, /subtitle track/],
    [info(), { ...BOXES, linkedTracks: true }, /links its tracks/],
    [info({}, [{ index: 2, codec_type: 'data' }]), { ...BOXES, tracks: 3 }, /data track/],
    [info({}, [{ index: 2, codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } }]), BOXES, /more than one video or picture/],
    [info(), { ...BOXES, tracks: 3 }, /does not list/],
    [info(), { ...BOXES, hiddenData: true }, /extra data/],
    [{ ...info(), frames: frames.slice(0, 5) }, BOXES, /too short/],
    [{ ...parseProbe({ streams: [AUDIO] }), frames }, BOXES, /no video/],
  ];
  for (const [i, boxes, reason] of cases) assert.match(blockReason(i, boxes), reason);
});

test('encoder settings: a rate hint only where the file declares more than SVT-AV1 takes', () => {
  assert.ok(!encodeArgs(info().video, 30).includes('-svtav1-params'));
  const screen = encodeArgs({ ...info().video, declaredRate: 90000, averageRate: 113.2 }, 30);
  assert.equal(screen[screen.indexOf('-svtav1-params') + 1], 'fps-num=113:fps-denom=1');
});

test('encoder settings: a 10-bit video stays 10-bit', () => {
  const args = encodeArgs({ ...info().video, pixelFormat: 'yuv420p10le' }, 30);
  assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuv420p10le');
  assert.ok(!encodeArgs(info().video, 30).includes('-pix_fmt'));
});

test('HDR data: the same numbers match, whatever fraction they are written as', () => {
  const frame = (max, type = 'Mastering display metadata') => ({ frames: [{ side_data_list: [{ side_data_type: 'H.26[45] User Data Unregistered SEI message' }, { side_data_type: type, max_luminance: max }] }] });
  const same = (a, b) => sameHdrData(parseHdrData(a), parseHdrData(b));
  assert.ok(same(frame('10000000/10000'), frame('1000/1')));
  assert.ok(same(frame('1/10000'), frame('2/16384')), 'the precision of AV1');
  assert.ok(!same(frame('10000000/10000'), frame('600/1')));
  const dynamic = frame('1/1', 'HDR Dynamic Metadata SMPTE2094-40 (HDR10+)');
  assert.ok(!same(dynamic, { frames: [{}] }), 'dynamic data is missing');
  assert.ok(!same({ frames: [{}] }, dynamic));
  assert.ok(!same({ frames: [{}, {}] }, { frames: [{}] }));
});

test('names: the copy of a .mov is an .mp4 and never takes the name of another video', () => {
  const dir = mkdtempSync(join(tmpdir(), 'video-names-'));
  try {
    assert.equal(copyName(join(dir, 'a.mp4')), 'a.mp4');
    assert.equal(copyName(join(dir, 'a.MOV')), 'a.mp4');
    writeFileSync(join(dir, 'a.mp4'), '');
    assert.equal(copyName(join(dir, 'a.MOV')), 'a.MOV.mp4');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('samples: neighbours in pairs, inside the video, all frames when there are few', () => {
  assert.deepEqual(sampleIndexes(60, 4), [15, 16, 45, 46]);
  assert.deepEqual(sampleIndexes(3, 4), [0, 1, 2]);
  for (const n of [5, 7, 61, 1000]) {
    const list = sampleIndexes(n, 4);
    assert.equal(new Set(list).size, 4, `${n}`);
    assert.ok(list.every(i => i >= 0 && i < n));
  }
});

test('segments: a short video whole, a long one where it is dark, moving and detailed', () => {
  assert.deepEqual(pickSegments(3), [{ start: 0, length: 3 }]);
  const looks = Array.from({ length: 60 }, (_, t) => ({ time: t, motion: t === 50 ? 9 : 1, dark: t === 10 ? 0 : -100, detail: t === 30 ? 9 : 1 }));
  assert.deepEqual(pickSegments(60, looks).map(s => s.start), [8.75, 28.75, 48.75]);
  for (const d of [4.1, 6, 6.1, 9, 12.1, 600]) for (const l of [[], looks.filter(x => x.time < d)]) {
    const list = pickSegments(d, l);
    assert.equal(list.length, d <= 6 ? 1 : d <= 12 ? 2 : 3, `${d}`);
    list.forEach((s, i) => assert.ok(s.start >= 0 && s.start + s.length <= d + 1e-9 && (!i || s.start >= list[i - 1].start + 2.5 - 1e-9), `${d}`));
  }
});

test('quality search: finds the smallest passing file, or none, in few tries', async () => {
  const settings = { ...DEFAULTS };
  for (let edge = 10; edge <= 50; edge++) for (const slope of [0.6, 1.3, 2.5]) {
    // The score is exactly 60 at `edge`.
    const r = await searchQuality(async q => ({ score: 60 + (edge - q) * slope }), settings);
    if (edge < settings.best) assert.equal(r.q, null);
    else {
      assert.ok(r.q !== null && r.result.score >= 60, `${edge} ${slope}`);
      assert.ok(Math.min(edge, settings.smallest) - r.q <= 1 || r.result.score < 61.3, `${edge} ${slope}: ${r.q}`);
    }
    assert.ok(r.tried.size <= 7);
  }
  assert.equal(retryQuality(33, 48, settings), 22);
  assert.equal(retryQuality(18, 59, settings), null, 'already the best quality');
});

test('a copy must save 10% and 100 kB', () => {
  assert.ok(worthIt(10e6, 9e6, DEFAULTS));
  assert.ok(!worthIt(10e6, 9.1e6, DEFAULTS));
  assert.ok(!worthIt(150_000, 80_000, DEFAULTS));
});

test('validation: names every difference between the original and the copy', () => {
  const a = info();
  assert.deepEqual(compareVideos(a, { ...info({ codec_name: 'av1' }), frames }), []);
  const check = (b, reason) => assert.match(compareVideos(a, b).join(' '), reason);
  const late = info();
  late.streams[1].start = 0.01;
  check(late, /Track 2 starts at 0.01/);
  check(info({ side_data_list: [] }), /rotation changed from -90 to 0/);
  check(info({ color_primaries: 'smpte170m' }), /primaries changed/);
  check({ ...info(), frames: frames.slice(1) }, /frames changed from 60 to 59/);
  check({ ...info(), frames: frames.map((f, i) => (i === 7 ? { ...f, time: f.time + 0.004 } : f)) }, /moved by 4\.0 ms/);
  check({ ...info(), duration: 1.8 }, /duration/);
  check(info({ pix_fmt: 'yuv420p10le' }), /bit depth/);
  check({ ...info(), streams: [a.streams[0], { ...a.streams[1], sound: '1 channels, 48000 Hz' }] }, /sound changed/);
  check({ ...info(), streams: a.streams.slice(0, 1) }, /tracks differ/);
});

test('metadata comparison: storage tags may differ, all others may not', () => {
  const a = { 'QuickTime:CreateDate': '2025', 'Samsung:SamsungModel': 'X', 'Track1:CompressorID': 'hvc1', 'Track1:TrackDuration': 2, 'QuickTime:Copy1:HandlerType': 'mdta', 'QuickTime:Copy2:HandlerType': 'mdir' };
  const b = { 'QuickTime:CreateDate': '2025', 'Samsung:SamsungModel': 'X', 'Track1:CompressorID': 'av01', 'Track1:TrackDuration': 2.02, 'QuickTime:HandlerType': 'mdir', 'QuickTime:Copy1:HandlerType': 'mdta', 'Track1:New': 1 };
  assert.deepEqual(changedTags(a, b), []);
  assert.deepEqual(changedTags(a, { ...b, 'QuickTime:CreateDate': '2026' }), ['QuickTime:CreateDate']);
  assert.deepEqual(changedTags(a, { ...b, 'Track1:TrackDuration': 2.5 }), ['Track1:TrackDuration']);
  const { 'Samsung:SamsungModel': _, ...without } = b;
  assert.deepEqual(changedTags(a, without), ['Samsung:SamsungModel']);
  const { 'QuickTime:HandlerType': __, ...one } = b;
  assert.deepEqual(changedTags(a, one), ['QuickTime:HandlerType'], 'one of two repeated tags is missing');
});

test('metadata comparison: the second handler of a .mov track may go, but nothing else', () => {
  const mov = { 'Track1:HandlerClass': 'dhlr', 'Track1:Copy1:HandlerClass': 'mhlr', 'Track1:HandlerType': 'url ', 'Track1:Copy1:HandlerType': 'vide', 'Track1:VendorID': 'appl' };
  assert.deepEqual(changedTags(mov, { 'Track1:HandlerClass': 'mhlr', 'Track1:HandlerType': 'vide' }), []);
  assert.deepEqual(changedTags(mov, { 'Track1:HandlerClass': 'mhlr' }), ['Track1:HandlerType']);
  assert.deepEqual(changedTags({ 'Track1:HandlerType': 'url ' }, {}), ['Track1:HandlerType'], 'only next to a data handler');
});

test('boxes: damaged sizes are refused, not followed', () => {
  assert.throws(() => parseBoxes(Buffer.from('00000004667265650000000000000000', 'hex')), BoxError);
  assert.throws(() => parseBoxes(Buffer.from('000000ff66726565', 'hex')), BoxError);
  assert.throws(() => parseBoxes(Buffer.from('0000000166726565', 'hex')), BoxError);
  assert.equal(parseBoxes(Buffer.concat([makeBox('free', Buffer.alloc(3)), Buffer.alloc(4)])).length, 1, 'four zero bytes may end a list');
});

test('boxes: the last frame gets the time that is missing at the end', () => {
  const u32 = (...n) => { const b = Buffer.alloc(4 * n.length); n.forEach((x, i) => b.writeUInt32BE(x, 4 * i)); return b; };
  const trak = makeBox(
    'trak',
    makeBox('tkhd', u32(0, 0, 0, 1, 0, 1000), Buffer.alloc(60)),
    makeBox('edts', makeBox('elst', u32(0, 1, 1000, 0, 0x10000))),
    makeBox('mdia', makeBox('mdhd', u32(0, 0, 0, 90000, 90000, 0)), makeBox('minf', makeBox('stbl', makeBox('stts', u32(0, 1, 30, 3000))))),
  );
  const out = matchLength(trak, 1.1, 1000);
  const at = type => { const i = out.indexOf(type) + 4; return n => out.readUInt32BE(i + 4 * n); };
  assert.equal(at('tkhd')(5), 1100);
  assert.equal(at('mdhd')(4), 99000);
  assert.equal(at('elst')(2), 1100);
  assert.deepEqual([1, 2, 3, 4, 5].map(at('stts')), [2, 29, 3000, 1, 12000]);
  assert.equal(out.readUInt32BE(0), out.length, 'the box sizes add up');
  assert.equal(matchLength(trak, 1, 1000), trak);
  assert.equal(matchLength(trak, 0, 1000), trak, 'an unknown length changes nothing');
  assert.equal(matchLength(trak, 0.9, 1000), trak, 'a frame never gets a negative time');
});

test('tools: unpacked copies are found, and settings win over them', () => {
  const cache = mkdtempSync(join(tmpdir(), 'video-tools-'));
  try {
    assert.deepEqual(withLocalTools({ A: '1' }, cache), { A: '1' });
    const bin = join(cache, 'ffmpeg', 'build', 'bin');
    const exe = process.platform === 'win32' ? '.exe' : '';
    for (const dir of [bin, join(cache, 'exiftool', 'Image-ExifTool-13.9'), join(cache, 'exiftool', 'Image-ExifTool-13.70')]) mkdirSync(dir, { recursive: true });
    for (const file of [join(bin, `ffmpeg${exe}`), join(bin, `ffprobe${exe}`), join(cache, 'exiftool', 'Image-ExifTool-13.9', 'exiftool'), join(cache, 'exiftool', 'Image-ExifTool-13.70', 'exiftool')]) writeFileSync(file, '');
    const found = withLocalTools({}, cache);
    assert.equal(found.FFPROBE_PATH, join(bin, `ffprobe${exe}`));
    assert.equal(found.EXIFTOOL_PATH, join(cache, 'exiftool', 'Image-ExifTool-13.70'));
    assert.deepEqual(withLocalTools({ FFMPEG_PATH: 'x', EXIFTOOL_PATH: 'y' }, cache), { FFMPEG_PATH: 'x', EXIFTOOL_PATH: 'y' });
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

test('tools: on Windows a setting counts in any mix of upper and lower case', { skip: process.platform !== 'win32' && 'only Windows ignores the case' }, () => {
  const cache = mkdtempSync(join(tmpdir(), 'tools-test-'));
  const before = process.env.EXIFTOOL_PATH;
  try {
    delete process.env.EXIFTOOL_PATH;
    process.env.Exiftool_Path = 'C:\\Tools\\exiftool.exe';
    assert.equal(withLocalTools(process.env, cache).EXIFTOOL_PATH, 'C:\\Tools\\exiftool.exe');
  } finally {
    delete process.env.Exiftool_Path;
    if (before !== undefined) process.env.EXIFTOOL_PATH = before;
    rmSync(cache, { recursive: true, force: true });
  }
});

test('tools: a missing program is named with the setting to use', async () => {
  assert.equal(parseFfmpegVersion('ffmpeg version 9.1-full_build-www.gyan.dev Copyright'), '9.1-full_build-www.gyan.dev');
  assert.equal(parseFfmpegVersion('ffprobe version n8.0 Copyright'), '8.0');
  assert.equal(parseFfmpegVersion('hello'), null);
  await assert.rejects(findTools({ FFMPEG_PATH: 'no-such-program-1', FFPROBE_PATH: 'no-such-program-1' }), /was not found.*_PATH/);
  await assert.rejects(findTools({ FFMPEG_PATH: process.execPath, FFPROBE_PATH: process.execPath }), /does not (run|answer)/);
});
