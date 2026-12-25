// Finds and runs the ffmpeg, ffprobe and ExifTool the user installed (spec,
// Phase 5 section 5.4). The repository includes none of them.
import { spawn } from 'node:child_process';
import { constants, setPriority } from 'node:os';
import { checkExifTool, compareVersions, resolveExifTool } from '../server/exiftool.mjs';

// The trial VC01 used 9.1. Older versions get a warning, not a refusal.
export const TESTED_FFMPEG = '9.1';
export const ENCODER = 'libsvtav1';

export class ToolError extends Error {}

// Runs one program without a shell. onData receives stdout as it comes;
// without it, stdout is returned. Rejects on a non-zero exit code.
export function run(command, args, { onData, signal, input, lowPriority = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args.map(String), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, signal });
    const out = [];
    let err = '';
    let failed = null;
    child.on('spawn', () => {
      // The computer stays usable during a long encode.
      if (lowPriority) try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here */ }
    });
    child.stdout.on('data', chunk => {
      if (!onData) return out.push(chunk);
      try { onData(chunk); } catch (e) { failed = e; child.kill(); }
    });
    child.stderr.on('data', d => { if (err.length < 20_000) err += d; });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', e => { failed ??= e; if (child.pid === undefined) reject(e); });
    child.on('close', code => {
      if (failed) return reject(failed);
      if (code !== 0) return reject(new ToolError(`The program stopped with code ${code}: ${err.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 500)}`));
      resolve({ stdout: Buffer.concat(out), stderr: err.trim() });
    });
  });
}

export function parseFfmpegVersion(text) {
  return /^ff\w+ version n?(\S+)/.exec(text)?.[1] ?? null;
}

// Returns { ffmpeg, ffprobe, exiftool, versions, warnings } or throws a
// ToolError that says what to install.
export async function findTools(env = process.env) {
  const paths = { ffmpeg: env.FFMPEG_PATH || 'ffmpeg', ffprobe: env.FFPROBE_PATH || 'ffprobe' };
  const versions = {};
  const warnings = [];
  await Promise.all(Object.entries(paths).map(async ([name, path]) => {
    let text;
    try {
      text = (await run(path, ['-hide_banner', '-version'])).stdout.toString();
    } catch (e) {
      if (e.code === 'ENOENT') throw new ToolError(`${name} was not found. Install ffmpeg, or set ${name.toUpperCase()}_PATH. See video/README.md.`);
      throw new ToolError(`${name} does not run: ${e.message}`);
    }
    const version = parseFfmpegVersion(text);
    if (!version) throw new ToolError(`The program at ${path} does not answer as ${name} does.`);
    versions[name] = version;
    if (/^\d+(\.\d+)*/.test(version) && compareVersions(version.match(/^\d+(\.\d+)*/)[0], TESTED_FFMPEG) < 0) warnings.push(`${name} ${version} is older than ${TESTED_FFMPEG}, the version this tool is tested with.`);
  }));
  const encoders = (await run(paths.ffmpeg, ['-hide_banner', '-encoders'])).stdout.toString();
  if (!new RegExp(`\\b${ENCODER}\\b`).test(encoders)) throw new ToolError(`This ffmpeg has no ${ENCODER} encoder. Install a full build. See video/README.md.`);
  const config = { dir: env.EXIFTOOL_DIR || null, path: env.EXIFTOOL_PATH || null };
  const check = await checkExifTool(config);
  if (!check.available) throw new ToolError(check.message);
  if (check.message) warnings.push(check.message);
  versions.exiftool = check.version;
  return { ...paths, exiftool: resolveExifTool(config), versions, warnings };
}
