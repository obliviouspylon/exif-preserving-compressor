#!/usr/bin/env node
// Compresses video files on this computer:
//
//   node video/compress.mjs [--out folder] [--limit 60] files or folders...
//
// Smaller copies go to a folder named "compressed" next to each original.
// Originals are never changed. See video/README.md.
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { copyName, copyPath, isVideo } from './files.mjs';
import { compressVideo } from './pipeline.mjs';
import { Scorer } from './score.mjs';
import { DEFAULTS } from './search.mjs';
import { withLocalTools } from './local-tools.mjs';
import { findTools } from './tools.mjs';

const WORK_DIR = process.env.VIDEO_WORK_DIR || fileURLToPath(new URL('./.work', import.meta.url));
const mb = n => `${(n / 1e6).toFixed(1)} MB`;

async function listFiles(paths) {
  const files = [];
  for (const path of paths.map(p => resolve(p))) {
    if (!(await stat(path)).isDirectory()) files.push(path);
    else for (const name of (await readdir(path)).sort()) if (isVideo(name)) files.push(join(path, name));
  }
  return [...new Set(files)];
}

function readArgs() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' }, limit: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  const limit = Number(values.limit ?? DEFAULTS.limit);
  if (!(limit >= 30 && limit <= 95)) throw new Error('--limit must be a number from 30 to 95.');
  return { out: values.out, limit, help: values.help, positionals };
}

async function main() {
  const { out, limit, help, positionals } = readArgs();
  if (help || !positionals.length) {
    console.log('Usage: node video/compress.mjs [--out folder] [--limit 60] files or folders...');
    return;
  }
  const files = await listFiles(positionals);
  if (!files.length) return void console.log('No videos found.');
  const tools = await findTools(withLocalTools());
  console.log(`ffmpeg ${tools.versions.ffmpeg}, ExifTool ${tools.versions.exiftool}. Quality limit ${limit}.`);
  tools.warnings.forEach(w => console.log(`Warning: ${w}`));

  const stop = new AbortController();
  process.once('SIGINT', () => { console.log('\nStopping. Press Ctrl+C again to stop at once.'); stop.abort(); });
  const scorer = new Scorer();
  const results = [];
  try {
    for (const [n, input] of files.entries()) {
      const output = out ? join(resolve(out), copyName(input)) : copyPath(input);
      const label = `[${n + 1}/${files.length}] ${basename(input)}`;
      if (output === input) throw new Error('The output folder must not be the folder of the originals.');
      if (await stat(output).catch(() => null)) {
        console.log(`${label}: a copy exists already, skipped.`);
        continue;
      }
      let last = '';
      const began = performance.now();
      const result = await compressVideo({
        tools, scorer, input, output, workDir: WORK_DIR, settings: { limit }, signal: stop.signal,
        onProgress({ step, done }) {
          const text = `${label}: ${step}${done === null ? '' : ` ${Math.floor(done * 100)}%`}`;
          if (process.stdout.isTTY && text !== last) process.stdout.write(`\r\x1b[K${text}`);
          last = text;
        },
      });
      const seconds = Math.round((performance.now() - began) / 1000);
      results.push({ file: input, output: result.status === 'compressed' ? output : null, seconds, versions: tools.versions, limit, ...result });
      if (process.stdout.isTTY) process.stdout.write('\r\x1b[K');
      console.log(result.status === 'compressed'
        ? `${label}: ${mb(result.bytes)} to ${mb(result.newBytes)}, ${Math.round(100 - 100 * result.newBytes / result.bytes)}% smaller. Score ${result.score.toFixed(1)}, quality ${result.quality}, ${seconds} s.`
        : `${label}: ${result.status === 'kept' ? 'original kept' : 'failed, original kept'}. ${result.reason} ${seconds} s.`);
    }
  } catch (e) {
    if (!stop.signal.aborted) throw e;
  } finally {
    await scorer.close();
  }
  const done = results.filter(r => r.status === 'compressed');
  if (done.length) {
    const [a, b] = ['bytes', 'newBytes'].map(k => done.reduce((s, r) => s + r[k], 0));
    console.log(`${done.length} of ${results.length} videos compressed: ${mb(a)} to ${mb(b)}, ${mb(a - b)} saved.`);
  }
  if (results.length) {
    const report = join(out ? resolve(out) : WORK_DIR, `report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    await mkdir(dirname(report), { recursive: true });
    await writeFile(report, JSON.stringify(results, null, 2));
    console.log(`Report: ${report}`);
  }
  if (results.some(r => r.status === 'failed') || stop.signal.aborted) process.exitCode = 1;
}

main().catch(e => { console.error(e.message); process.exitCode = 1; });
