// Downloads a video from Immich into the working folder and checks it, as the
// photo app does for photos (static/js/immich/verify-original.js). The file is
// written as it arrives, so its size does not matter.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { checksumToHex, sniffType } from '../static/js/immich/verify-original.js';
import { videoReason } from './immich.mjs';

export class DownloadError extends Error {}
// Not a fault of this video, so the next ones would fail too: the list waits.
export class WaitError extends Error {}
// The kinds of the shared client's errors that mean Immich does not answer. A
// status below 500 is about this one video, such as one that was deleted.
const DOWN = ['no-server', 'network', 'timeout', 'tls', 'redirect', 'unavailable', 'not-immich', 'busy'];

const STALL_MS = 60_000;
// The first box of an MP4 or MOV file. Old MOV files have no ftyp.
const FIRST_BOXES = ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'];

const isMovie = head => FIRST_BOXES.includes(head.toString('latin1', 4, 8));

// Returns { bytes, sha1 }. `output` appears only when every check passed.
export async function downloadOriginal(client, options) {
  try {
    return await download(client, options);
  } catch (e) {
    if (!options.signal?.aborted && DOWN.includes(e?.kind) && !(e.status < 500)) throw new WaitError(e.message);
    throw e;
  }
}

// Reads a video back from Immich and compares it with the file that was sent.
// The answer has the form of verifyOriginal() in the photo app.
export async function compareStored(client, assetId, { sha1, bytes }, { signal, stallMs = STALL_MS } = {}) {
  const stall = new AbortController();
  let timer;
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(), stallMs); };
  const fail = (code, message) => ({ ok: false, code, message });
  try {
    alive();
    const { body, contentType } = await client.originalStream(assetId, { signal: AbortSignal.any([stall.signal, ...(signal ? [signal] : [])]) });
    if (/^text\/html/i.test(contentType) || !body) {
      body?.cancel().catch(() => {});
      return fail('http', 'The server sent a web page instead of the video.');
    }
    const hash = createHash('sha1');
    let done = 0;
    for await (const chunk of body) {
      alive();
      hash.update(chunk);
      done += chunk.length;
    }
    if (done < bytes) return fail('truncated', `The download stopped early: ${done} of ${bytes} bytes.`);
    if (done !== bytes || hash.digest('hex') !== sha1) return fail('checksum', 'The SHA-1 differs.');
    return { ok: true };
  } catch (e) {
    if (signal?.aborted) throw e;
    if (e?.name === 'AbortError' && !stall.signal.aborted) throw e;
    return fail(stall.signal.aborted ? 'timeout' : 'truncated', stall.signal.aborted ? 'Immich stopped sending.' : e.message);
  } finally {
    clearTimeout(timer);
  }
}

async function download(client, { assetId, userId, output, signal, onProgress = () => {}, stallMs = STALL_MS, freeBytes }) {
  const asset = await client.asset(assetId, { signal });
  const reason = videoReason(asset, userId);
  if (reason) throw new DownloadError(`${reason}.`);
  const size = asset.exifInfo.fileSizeInByte;
  const wanted = checksumToHex(asset.checksum);
  if (!wanted) throw new DownloadError('Immich gave no usable checksum, so the download cannot be verified.');

  await mkdir(dirname(output), { recursive: true });
  const free = freeBytes ?? await statfs(dirname(output)).then(d => d.bavail * d.bsize);
  // The original, and twice its size while it is compressed.
  if (free < size * 3) throw new WaitError('There is not enough free disk space for the next video. Decide on the finished videos to free some.');

  const part = `${output}.part`;
  const stall = new AbortController();
  let timer;
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(), stallMs); };
  const stop = AbortSignal.any([stall.signal, ...(signal ? [signal] : [])]);
  const hash = createHash('sha1');
  let head = Buffer.alloc(0);
  let done = 0;
  try {
    alive();
    const { body, contentType, contentLength } = await client.originalStream(assetId, { signal: stop });
    if (/^text\/html/i.test(contentType) || !body) {
      body?.cancel().catch(() => {});
      throw new DownloadError('The server sent a web page instead of the video. A proxy error page is the usual cause.');
    }
    await pipeline(Readable.fromWeb(body), async function* check(chunks) {
      for await (const chunk of chunks) {
        alive();
        if (head.length < 64) head = Buffer.concat([head, chunk.subarray(0, 64)]);
        done += chunk.length;
        if (done > size) throw new DownloadError(`The file is larger than the ${size} bytes Immich records.`);
        hash.update(chunk);
        onProgress(done / size);
        yield chunk;
      }
    }, createWriteStream(part), { signal: stop });
    if (contentLength !== null && contentLength !== done) throw new DownloadError(`The download stopped early: ${done} of ${contentLength} bytes.`);
    if (done !== size) throw new DownloadError(`The file has ${done} bytes, but Immich records ${size}.`);
    if (!isMovie(head)) throw new DownloadError(sniffType(head) === 'text' ? 'The server sent text instead of the video.' : 'The file is not an MP4 or MOV video.');
    if (hash.digest('hex') !== wanted) throw new DownloadError('The SHA-1 of the downloaded bytes differs from the checksum Immich records.');
    await rename(part, output);
    return { bytes: done, sha1: wanted };
  } catch (e) {
    await rm(part, { force: true, maxRetries: 5, retryDelay: 100 });
    if (signal?.aborted) throw e;
    if (stall.signal.aborted) throw new DownloadError(`Immich sent nothing for ${Math.round(stallMs / 1000)} seconds.`);
    if (['UND_ERR_SOCKET', 'ECONNRESET', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH'].includes(e?.cause?.code ?? e?.code) || e?.message === 'terminated') throw new DownloadError('The connection dropped before the download finished.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
