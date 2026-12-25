// The check that stops a push with private details. The examples are put
// together from parts, so that this file passes the check itself.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findInName, findInPicture, findInText, pushedRevs } from '../../scripts/check-private.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'check-private-'));
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const KEY = 'aB3dE6gH9k'.repeat(4) + 'xYz';
const kinds = (text, words) => findInText(text, words).map(f => f.what);

test('keys, addresses, camera files and library sizes are found, and never shown in full', () => {
  for (const [text, what] of [
    [`key: ${KEY}`, 'text that looks like an API key'],
    [`-----BEGIN RSA ${'PRIVATE'} KEY-----`, 'a private key'],
    [`gh${'p_'}${'a1B2'.repeat(9)}`, 'an access token'],
    [`write to someone${'@'}mail.com`, 'an email address'],
    [`http://192.168.${'7'}.31:2283`, 'an address in a home network'],
    [`C:\\${'Users'}\\somebody\\x`, 'a Windows user folder'],
    [`2024${'0102'}_${'030405'}.jpg`, 'the name of a camera file'],
    [`at 12.34${'567'}, -98.76${'543'}`, 'exact coordinates'],
    [`about 12,${'345'} photos`, 'the size of a library'],
  ]) {
    assert.deepEqual(kinds(text), [what], what);
    assert.ok(!findInText(text)[0].shown.includes(text.slice(5, 25)));
  }
  assert.deepEqual(kinds('Lives in Exampletown', ['exampleTOWN']), ['a word from your private list']);
  assert.deepEqual(kinds(`${KEY} private-check: ok`), []);
});

test('test values and checksums pass', () => {
  for (const text of ['owner@example.test', 'noreply@anthropic.com', 'http://192.168.1.20:2283', 'sha256 5ea3e53c0b4fc1b4e8d1511d35b89329d9376bec75a9c4d3c054774487e5f9a3', '43.64260, -79.38710', '"sha512-aQ8wiEp6ztlTMXc+RMt/CG8crU3mEHDU+h+JYkIi6ctMhlh8+Ltj5XwQFfBuyzKYrp8NxaFW80Dp824bqjr+zA=="']) assert.deepEqual(kinds(text), [], text);
});

test('files that stay local, videos, and photos outside the test folders are refused', () => {
  for (const name of ['.env', 'manual-checks.md', 'private-words.txt', 'a/b.pem', 'clip.MP4', 'photo.jpg', 'docs/photo.png']) assert.equal(findInName(name).length, 1, name);
  for (const name of ['README.md', 'tests/fixtures/viewer/scene.jpg', 'static/samples/x.jpg', 'server/index.mjs']) assert.equal(findInName(name).length, 0, name);
});

test('a picture with a location or a real camera name is refused', () => {
  const tiff = (tag, text = '') => {
    const b = Buffer.alloc(26 + text.length);
    b.write('II*\0', 'latin1'); b.writeUInt32LE(8, 4); b.writeUInt16LE(1, 8);
    b.writeUInt16LE(tag, 10); b.writeUInt32LE(text.length, 14); b.writeUInt32LE(26, 18);
    b.write(text, 26, 'latin1');
    return Buffer.concat([Buffer.from('....Exif\0\0', 'latin1'), b]);
  };
  assert.deepEqual(findInPicture(tiff(0x8825)).map(f => f.what), ['a location in the picture']);
  assert.deepEqual(findInPicture(tiff(0x010f, 'SomeBrand')).map(f => f.what), ['a camera name in the picture']);
  assert.deepEqual(findInPicture(tiff(0x010f, 'FixtureCam')), []);
  assert.deepEqual(findInPicture(readFileSync(join(ROOT, 'tests/fixtures/viewer/orient_6.jpg'))), []);
});

test('deleting a branch checks nothing', () => {
  assert.equal(pushedRevs(`(delete) ${'0'.repeat(40)} refs/heads/x ${'a'.repeat(40)}\n`, 'origin'), null);
});

test('Git refuses a push with a private detail, also when a later commit removes it', () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|IMMICH_URL)/.test(k)));
  const work = join(temp, 'work');
  const git = (...args) => spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: work, env, encoding: 'utf8' });
  const put = (name, text) => { mkdirSync(dirname(join(work, name)), { recursive: true }); writeFileSync(join(work, name), text); };
  const commit = message => { git('add', '-A'); assert.equal(git('commit', '-q', '-m', message).status, 0); };
  mkdirSync(work);
  spawnSync('git', ['init', '-q', '--bare', join(temp, 'remote.git')], { env });
  git('init', '-q', '-b', 'main');
  cpSync(join(ROOT, 'scripts/hooks'), join(work, 'scripts/hooks'), { recursive: true });
  cpSync(join(ROOT, 'scripts/check-private.mjs'), join(work, 'scripts/check-private.mjs'));
  put('.gitignore', 'private-words.txt\n');
  put('private-words.txt', '# list\nExampletown\n');
  git('config', 'core.hooksPath', 'scripts/hooks');
  git('remote', 'add', 'origin', join(temp, 'remote.git'));

  commit('start');
  const first = git('push', 'origin', 'main');
  assert.equal(first.status, 0, first.stderr);

  put('notes.md', 'one\nI live in Exampletown.\n');
  commit('notes');
  put('notes.md', 'one\n');
  commit('remove it');
  const refused = git('push', 'origin', 'main');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /notes\.md:2: a word from your private list/);
  assert.doesNotMatch(refused.stderr, /Exampletown/i);

  git('reset', '-q', '--hard', 'origin/main');
  put('notes.md', 'one\n');
  commit('clean notes');
  const passed = git('push', 'origin', 'main');
  assert.equal(passed.status, 0, passed.stderr);
});
