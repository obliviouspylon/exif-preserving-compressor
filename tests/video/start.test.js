// `npm run server` starts the photo server and the video tool together.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { videoTools } from '../helpers/video-tools.js';

const START = fileURLToPath(new URL('../../scripts/start.mjs', import.meta.url));
const tools = await videoTools();
const work = mkdtempSync(join(tmpdir(), 'video-start-'));
const started = [];
after(async () => {
  for (const child of started) child.kill();
  await new Promise(r => { setTimeout(r, 300); });
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const listen = (port = 0) => new Promise(resolve => {
  const server = createServer().listen(port, '127.0.0.1', () => resolve(server));
});
const status = port => fetch(`http://127.0.0.1:${port}/api/status`).then(r => r.json()).then(b => b.app, () => null);
const until = async (check, what) => {
  for (const end = Date.now() + 20_000; !(await check());) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise(r => { setTimeout(r, 50); });
  }
};

// Starts both on free ports. `use` changes the environment, given the ports.
async function start(use = () => ({})) {
  const holders = [await listen(), await listen()];
  const [photo, video] = holders.map(s => s.address().port);
  await Promise.all(holders.map(s => new Promise(r => { s.close(r); })));
  const extra = await use({ photo, video });
  const child = spawn(process.execPath, [START], {
    env: { ...process.env, PORT: String(photo), VIDEO_PORT: String(video), HOST: '127.0.0.1', IMMICH_URL: '', VIDEO_WORK_DIR: work, ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  started.push(child);
  let text = '';
  child.stdout.on('data', d => { text += d; });
  child.stderr.on('data', d => { text += d; });
  return { child, photo, video, text: () => text };
}

test('one command starts both, and both stop with it', { skip: tools.missing }, async () => {
  const { child, photo, video } = await start();
  await until(async () => await status(photo) === 'exif-preserving-compressor' && await status(video) === 'exif-preserving-compressor-video', 'both answer');
  child.kill('SIGKILL');
  await until(async () => await status(photo) === null && await status(video) === null, 'both stopped');
});

test('without ffmpeg the photo server runs alone and the reason is shown', async () => {
  const missing = join(work, 'no-such-ffmpeg');
  const { photo, video, text } = await start(() => ({ FFMPEG_PATH: missing, FFPROBE_PATH: missing }));
  await until(() => text().includes('The video tool is not running. The photo page works without it.'), 'the message');
  assert.match(text(), /was not found\. Install ffmpeg/);
  await until(async () => await status(photo) === 'exif-preserving-compressor', 'the photo server answers');
  assert.equal(await status(video), null);
});

test('when the port of the photo server is taken, the video tool runs alone', { skip: tools.missing }, async () => {
  let holder;
  const { video, text } = await start(async ({ photo }) => { holder = await listen(photo); return {}; });
  try {
    await until(() => text().includes('The photo server is not running. The video page works without it.'), 'the message');
    await until(async () => await status(video) === 'exif-preserving-compressor-video', 'the video tool answers');
  } finally {
    holder.close();
  }
});
