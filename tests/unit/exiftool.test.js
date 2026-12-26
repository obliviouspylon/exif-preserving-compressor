// S04: finding and checking the user's ExifTool (server/exiftool.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { checkExifTool, compareVersions, findLocalExifTool, resolveExifTool, TESTED_VERSION } from '../../server/exiftool.mjs';
import { exifToolText } from '../../static/js/immich/server-status.js';
import { createPhotoServer, statusBody } from '../../server/index.mjs';
import { readConfig } from '../../server/config.mjs';

const fake = fileURLToPath(new URL('../helpers/fake-exiftool.mjs', import.meta.url));
const tool = mode => ({ command: process.execPath, args: [fake, mode], source: 'EXIFTOOL_PATH' });

// The real ExifTool, when it was downloaded into .cache/tools for development.
const realDir = fileURLToPath(new URL(`../../.cache/tools/exiftool/Image-ExifTool-${TESTED_VERSION}`, import.meta.url));
const hasReal = existsSync(join(realDir, 'exiftool'));

test('resolve: EXIFTOOL_PATH takes a program or an unpacked folder, and PATH comes last', () => {
  const dir = mkdtempSync(join(tmpdir(), 'exiftool-test-'));
  const source = 'EXIFTOOL_PATH';
  try {
    assert.match(resolveExifTool({ path: dir }).error, /folder without ExifTool/);
    mkdirSync(join(dir, 'exiftool'));
    assert.match(resolveExifTool({ path: dir }).error, /folder without ExifTool/, 'a folder named exiftool is not the program');
    const exe = join(dir, 'exiftool.exe');
    writeFileSync(exe, '');
    for (const path of [dir, exe]) assert.deepEqual(resolveExifTool({ path }), { command: exe, args: [], source });
    // An unpacked distribution, named by its folder or by the script in it.
    const unpacked = join(dir, 'Image-ExifTool-13.70');
    const script = join(unpacked, 'exiftool');
    mkdirSync(join(unpacked, 'lib'), { recursive: true });
    writeFileSync(script, '');
    for (const path of [unpacked, script]) assert.deepEqual(resolveExifTool({ path }), { command: 'perl', args: [script], source });
  } finally {
    rmSync(dir, { recursive: true });
  }
  assert.deepEqual(resolveExifTool({ path: 'C:\\Tools\\exiftool.exe' }), { command: 'C:\\Tools\\exiftool.exe', args: [], source });
  assert.deepEqual(resolveExifTool({}), { command: 'exiftool', args: [], source: 'PATH' });
});

test('resolve: the newest copy in .cache/tools is used when no setting names one', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'exiftool-test-'));
  try {
    assert.equal(findLocalExifTool(cache), null);
    for (const v of ['13.9', '13.70', '14.00']) mkdirSync(join(cache, 'exiftool', `Image-ExifTool-${v}`), { recursive: true });
    for (const v of ['13.9', '13.70']) writeFileSync(join(cache, 'exiftool', `Image-ExifTool-${v}`, 'exiftool'), '');
    const local = findLocalExifTool(cache);
    assert.equal(local, join(cache, 'exiftool', 'Image-ExifTool-13.70'), '14.00 has no program');
    assert.deepEqual(resolveExifTool({ local }), { command: 'perl', args: [join(local, 'exiftool')], source: '.cache/tools' });
    assert.equal(resolveExifTool({ local, path: 'x' }).source, 'EXIFTOOL_PATH');
    assert.match((await checkExifTool({ local }, { perl: 'no-such-perl' })).message, /folder was found \(\.cache\/tools\), but Perl was not/);
  } finally {
    rmSync(cache, { recursive: true });
  }
});

test('versions compare by number', () => {
  assert.equal(compareVersions('13.70', '13.70'), 0);
  assert.equal(compareVersions('13.9', '13.70'), -1);
  assert.equal(compareVersions('14.01', '13.70'), 1);
});

test('check: the tested version, an older one with a warning, and a newer one', async () => {
  assert.deepEqual(await checkExifTool({}, { tool: tool('ok') }), { available: true, version: '13.70', tested: true, outdated: false, source: 'EXIFTOOL_PATH', message: null });
  const old = await checkExifTool({}, { tool: tool('old') });
  assert.equal(old.available, true);
  assert.equal(old.outdated, true);
  assert.match(old.message, /12\.40 is older than 13\.70/);
  const newer = await checkExifTool({}, { tool: tool('newer') });
  assert.deepEqual([newer.available, newer.tested, newer.outdated, newer.message], [true, false, false, null]);
});

test('check: each failure turns ExifTool off with its own reason', async () => {
  const msg = async mode => (await checkExifTool({}, { tool: tool(mode), timeoutMs: 1500 })).message;
  assert.match(await msg('not-exiftool'), /does not answer -ver as ExifTool does/);
  assert.match(await msg('missing-module'), /Perl lacks a module \(Can't locate Digest\/SHA\.pm.*use the full node image/);
  assert.match(await msg('warning'), /test write failed: Warning: \[minor\] Something odd/);
  assert.match(await msg('wrong-read'), /did not read the same value back/);
  assert.match(await msg('hang'), /did not finish its version check/);
  assert.match((await checkExifTool({ path: join(tmpdir(), 'no-such-exiftool.exe') })).message, /EXIFTOOL_PATH does not name a program/);
  assert.match((await checkExifTool({ path: realDir }, { perl: 'no-such-perl' })).message, hasReal ? /found \(EXIFTOOL_PATH\), but Perl was not/ : /does not name a program/);
  for (const mode of ['not-exiftool', 'warning']) {
    const r = await checkExifTool({}, { tool: tool(mode) });
    assert.deepEqual([r.available, r.version, r.source], [false, null, 'EXIFTOOL_PATH']);
  }
});

test('check: the downloaded ExifTool writes and reads a tag through pipes', { skip: !hasReal && 'ExifTool is not in .cache/tools' }, async () => {
  const r = await checkExifTool({ path: realDir });
  assert.deepEqual(r, { available: true, version: TESTED_VERSION, tested: true, outdated: false, source: 'EXIFTOOL_PATH', message: null });
});

test('status: the check result is reported, with no path', async () => {
  const exiftool = await checkExifTool({}, { tool: tool('old') });
  const config = readConfig({ EXIFTOOL_PATH: 'C:\\secret-folder\\exiftool.exe' });
  assert.deepEqual(statusBody(config, exiftool).exiftool, exiftool);
  const server = createPhotoServer(config, { exiftool });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const text = await (await fetch(`http://127.0.0.1:${server.address().port}/api/status`)).text();
    assert.match(text, /"outdated":true/);
    assert.doesNotMatch(text, /secret-folder/);
  } finally {
    server.close();
  }
  assert.equal(statusBody(config).exiftool.available, false, 'unchecked until the check ran');
});

test('page text: the version, a warning when old, and the reason when missing', () => {
  assert.deepEqual(exifToolText({ available: true, version: '13.70', tested: true }), { text: 'ExifTool 13.70 (tested)', warn: false });
  assert.deepEqual(exifToolText({ available: true, version: '14.01', tested: false }), { text: 'ExifTool 14.01', warn: false });
  const old = exifToolText({ available: true, version: '12.40', outdated: true, message: 'ExifTool 12.40 is older than 13.70.' });
  assert.equal(old.warn, true);
  assert.equal(old.text, 'ExifTool 12.40 is older than 13.70.');
  const missing = exifToolText({ available: false, message: 'ExifTool was not found.' });
  assert.equal(missing.warn, true);
  assert.match(missing.text, /^Not available\. ExifTool was not found\. Metadata editing needs ExifTool/);
  assert.deepEqual(exifToolText(null), { text: '', warn: false });
});
