import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dropOldCandidates, markShown, setKeepBytes } from '../../static/js/candidate-cache.js';

const photo = (size, decision = 'pending', only = 0) => ({
  decision, compressedBlob: { size }, compressedSize: size, metadataOnly: only ? { blob: { size: only } } : null,
});

beforeEach(() => setKeepBytes(100));

test('photos within the limit keep their compressed files', () => {
  const files = [photo(40), photo(40), photo(20)];
  dropOldCandidates(files, [files[2]]);
  assert.ok(files.every(f => f.compressedBlob));
});

test('above the limit, the photo shown longest ago goes first', () => {
  const files = [photo(40), photo(40), photo(40)];
  for (const i of [1, 0, 2]) markShown(files[i]);
  dropOldCandidates(files, [files[2]]);
  assert.deepEqual(files.map(f => !!f.compressedBlob), [true, false, true]);
  assert.equal(files[1].compressedSize, 0);
});

test('the photos on screen and next stay, whatever their size', () => {
  const files = [photo(500), photo(500), photo(10)];
  markShown(files[2]);
  dropOldCandidates(files, [files[0], files[1]]);
  assert.deepEqual(files.map(f => !!f.compressedBlob), [true, true, false]);
});

test('accepted files are never dropped and do not count', () => {
  const files = [photo(500, 'accepted_compressed'), photo(0, 'accepted_metadata', 500), photo(60)];
  dropOldCandidates(files, []);
  assert.ok(files[0].compressedBlob);
  assert.ok(files[1].metadataOnly);
  assert.ok(files[2].compressedBlob);
});

test('an original with metadata changes counts and is dropped with its photo', () => {
  const files = [photo(10, 'pending', 95)];
  dropOldCandidates(files, []);
  assert.equal(files[0].metadataOnly, null);
  assert.equal(files[0].compressedBlob, null);
});
