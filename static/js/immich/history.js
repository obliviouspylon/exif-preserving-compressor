// The history of replaced photos, made from the journal: rows, filters and
// pages. Pure functions, so Node tests can run them.
import { isUncommitted } from './replace-plan.js';

export const PAGE_SIZE = 15;
const DAY_MS = 24 * 60 * 60 * 1000;

// FAILED_SAFE is the end of a record, so nothing is left to finish.
const STATUS = { COMPLETE: 'replaced', RESTORED: 'restored', FAILED_SAFE: 'stopped' };
export const STATUS_TEXT = { replaced: 'Replaced', restored: 'Original restored', open: 'Not finished', stopped: 'Stopped, not replaced' };

// When the original went to the trash, or the last step for a photo that did
// not get there.
const replacedAt = job => job.events.findLast(e => e.state === 'TRASHED')?.at ?? job.updatedAt;

// Every photo a replacement started for, the latest first.
export function historyRows(jobs) {
  return jobs.filter(j => !isUncommitted(j.state)).map(job => ({
    job,
    name: job.source.name,
    status: STATUS[job.state] ?? 'open',
    // The local time of the photo, written as if it were UTC.
    taken: job.snapshot.localDateTime ?? null,
    at: replacedAt(job),
  })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

// text: part of the file name. status: 'any' or one of STATUS_TEXT. days: 0
// for any time.
export function filterRows(rows, { text = '', status = 'any', days = 0 } = {}, now = Date.now()) {
  const wanted = text.trim().toLowerCase();
  return rows.filter(r => (!wanted || r.name.toLowerCase().includes(wanted))
    && (status === 'any' || r.status === status)
    && (!days || now - Date.parse(r.at) <= days * DAY_MS));
}

export function pageOf(rows, page, size = PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const at = Math.min(Math.max(1, page), pages);
  return { page: at, pages, rows: rows.slice((at - 1) * size, at * size) };
}

// Records nothing depends on any more. The checksum of a replaced original
// has to be in Immich first, or the app could not recognise the original when
// a phone uploads it again.
export const isClearable = job => job.state === 'RESTORED' || (job.state === 'COMPLETE' && !!job.markedAt);
