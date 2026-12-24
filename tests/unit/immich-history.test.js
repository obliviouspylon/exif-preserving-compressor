// The list of replaced photos: which records it has, its filter and pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterRows, historyRows, isClearable, pageOf } from '../../static/js/immich/history.js';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const job = (name, state, at, more = {}) => ({
  id: name, state, updatedAt: at, source: { name }, snapshot: { localDateTime: '2024-05-18T12:00:00.000Z' },
  events: ['COMPLETE', 'RESTORED'].includes(state) ? [{ state: 'TRASHED', at }] : [], ...more,
});
const JOBS = [
  job('Beach.jpg', 'COMPLETE', '2026-12-01T10:00:00.000Z'),
  job('harbour.jpg', 'RESTORED', '2026-12-20T10:00:00.000Z', { updatedAt: '2026-12-22T10:00:00.000Z' }),
  job('beach2.jpg', 'PAUSED', '2026-12-23T10:00:00.000Z'),
  job('gone.jpg', 'FAILED_SAFE', '2026-10-01T10:00:00.000Z'),
  job('staged.jpg', 'CANDIDATE_STAGED', '2026-12-23T11:00:00.000Z'),
];
const names = rows => rows.map(r => r.name);

test('photos a replacement started for are listed, the latest first', () => {
  const rows = historyRows(JOBS);
  assert.deepEqual(names(rows), ['beach2.jpg', 'harbour.jpg', 'Beach.jpg', 'gone.jpg']);
  assert.deepEqual(rows.map(r => r.status), ['open', 'restored', 'replaced', 'stopped']);
  assert.equal(rows[1].at, '2026-12-20T10:00:00.000Z', 'the time of the replacement, not of the restore');
});

test('the filter takes a part of the name, the status and the time', () => {
  const rows = historyRows(JOBS);
  assert.deepEqual(names(filterRows(rows, { text: ' beach ' }, NOW)), ['beach2.jpg', 'Beach.jpg']);
  assert.deepEqual(names(filterRows(rows, { status: 'restored' }, NOW)), ['harbour.jpg']);
  assert.deepEqual(names(filterRows(rows, { days: 7 }, NOW)), ['beach2.jpg', 'harbour.jpg']);
  assert.deepEqual(names(filterRows(rows, { text: 'beach', days: 7, status: 'open' }, NOW)), ['beach2.jpg']);
  assert.deepEqual(names(filterRows(rows, { status: 'stopped' }, NOW)), ['gone.jpg']);
  assert.equal(filterRows(rows, {}, NOW).length, 4);
});

test('fifteen photos on a page, and a page that does not exist becomes the nearest', () => {
  const rows = Array.from({ length: 31 }, (_, i) => i);
  assert.deepEqual([pageOf(rows, 1).rows.length, pageOf(rows, 1).pages], [15, 3]);
  assert.deepEqual(pageOf(rows, 3).rows, [30]);
  assert.equal(pageOf(rows, 9).page, 3);
  assert.equal(pageOf(rows, 0).page, 1);
  assert.deepEqual(pageOf([], 1), { page: 1, pages: 1, rows: [] });
});

test('only records nothing depends on can be cleared', () => {
  const at = '2026-12-23T10:00:00.000Z';
  assert.equal(isClearable(job('a', 'COMPLETE', at)), false, 'the checksum is not in Immich');
  assert.equal(isClearable(job('a', 'COMPLETE', at, { markedAt: at })), true);
  assert.equal(isClearable(job('a', 'RESTORED', at)), true);
  for (const s of ['PAUSED', 'FAILED_SAFE', 'TRASHED', 'RESTORE_REQUIRED', 'CANDIDATE_STAGED', 'VERIFIED']) assert.equal(isClearable(job('a', s, at, { markedAt: at })), false, s);
});
