// Finds the ExifTool the user installed and checks that it works (spec,
// Phase 4 section 4.2, ticket S04). The repository does not include ExifTool.
//
// Where it looks, in order:
// - EXIFTOOL_PATH: a program, such as the Windows exiftool.exe, or the folder
//   of an unpacked ExifTool distribution from exiftool.org, run as
//   `perl <folder>/exiftool`. Docker uses a folder.
// - the newest .cache/tools/exiftool/Image-ExifTool-<version> of this
//   repository, run with Perl.
// - `exiftool` on PATH.
//
// The check runs -ver, then writes one tag into a small JPEG and reads it
// back, through pipes. The write catches a Perl that lacks modules ExifTool
// needs, such as Debian's reduced perl-base in node:slim.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The version the photo server is tested with. An older one gets a warning.
export const TESTED_VERSION = '13.70';
const TIMEOUT_MS = 20_000;
const OUTPUT_LIMIT = 1024 * 1024;
const CHECK_VALUE = 'Photo server check';

// tests/fixtures/viewer/orient_1.jpg, 869 bytes.
const CHECK_JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAASUkqAAgAAAABABIBAwABAAAAAQAAAAAAAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCABAAGADASIAAhEBAxEB/8QAGAABAQEBAQAAAAAAAAAAAAAAAAkGCAr/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAGQEBAAMBAQAAAAAAAAAAAAAAAAYICQoH/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8Av4AAADzJgK7tIG8AThgWAAAAwYCDt9AAAAG8AThgWAAAA57AauPXAAAAFbAHOOvAAAAAkmA6OFHwAAAFbAHOOvAAAAA//9k=', 'base64');

// The tools unpacked inside this repository. The video tool uses them too.
export const LOCAL_TOOLS = fileURLToPath(new URL('../.cache/tools', import.meta.url));

// The newest ExifTool folder there, or null.
export function findLocalExifTool(cache = LOCAL_TOOLS) {
  const folder = join(cache, 'exiftool');
  if (!existsSync(folder)) return null;
  return readdirSync(folder)
    .map(d => [/^Image-ExifTool-(\d+\.\d+)$/.exec(d)?.[1], join(folder, d)])
    .filter(([version, dir]) => version && existsSync(join(dir, 'exiftool')))
    .sort((a, b) => compareVersions(b[0], a[0]))[0]?.[1] ?? null;
}

// Returns { command, args, source } or { error, source }.
export function resolveExifTool({ path = null, local = null } = {}, { perl = 'perl' } = {}) {
  if (path) {
    const source = 'EXIFTOOL_PATH';
    const isFile = p => statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
    const withPerl = script => ({ command: perl, args: [script], source });
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      if (isFile(join(path, 'exiftool'))) return withPerl(join(path, 'exiftool'));
      if (isFile(join(path, 'exiftool.exe'))) return { command: join(path, 'exiftool.exe'), args: [], source };
      return { source, error: 'EXIFTOOL_PATH names a folder without ExifTool. Set it to the unpacked Image-ExifTool folder from exiftool.org, the one that holds the exiftool file and the lib folder, or to a program such as exiftool.exe.' };
    }
    // The Perl script inside an unpacked distribution. Windows cannot start it.
    if (basename(path) === 'exiftool' && isFile(path) && existsSync(join(dirname(path), 'lib'))) return withPerl(path);
    return { command: path, args: [], source };
  }
  if (local) return { command: perl, args: [join(local, 'exiftool')], source: '.cache/tools' };
  return { command: 'exiftool', args: [], source: 'PATH' };
}

// Runs one ExifTool command with optional stdin. Never uses a shell. Output
// over outputLimit stops the process and resolves { tooLarge: true }, never a
// cut-off result.
export function runExifTool({ command, args }, extra, input = null, timeoutMs = TIMEOUT_MS, { outputLimit = OUTPUT_LIMIT } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, [...args, ...extra], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      return resolve({ spawnError: err });
    }
    const out = [];
    const err = [];
    let size = 0;
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ timedOut: true });
    }, timeoutMs);
    child.on('error', e => finish({ spawnError: e }));
    child.stdout.on('data', d => {
      size += d.length;
      if (size > outputLimit) {
        child.kill();
        return finish({ tooLarge: true });
      }
      out.push(d);
    });
    child.stderr.on('data', d => err.push(d));
    child.on('close', code => finish({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8').trim() }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? undefined);
  });
}

export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

const firstLine = text => String(text || '').split(/\r?\n/)[0].slice(0, 300);

function failure(source, message) {
  return { available: false, version: null, tested: false, outdated: false, source, message };
}

function runFailure(r, { source, args }, what) {
  if (r.spawnError) {
    if (r.spawnError.code === 'ENOENT') {
      // An unpacked distribution is an argument of Perl.
      if (args.length) return failure(source, `The ExifTool folder was found (${source}), but Perl was not. ExifTool from exiftool.org needs Perl.`);
      if (source === 'EXIFTOOL_PATH') return failure(source, 'EXIFTOOL_PATH does not name a program that exists.');
      return failure(source, 'ExifTool was not found. Set EXIFTOOL_PATH, or put exiftool on PATH.');
    }
    return failure(source, `ExifTool could not start (${r.spawnError.code || r.spawnError.message}).`);
  }
  if (r.timedOut) return failure(source, `ExifTool did not finish its ${what} within ${TIMEOUT_MS / 1000} s.`);
  const detail = firstLine(r.stderr);
  // Perl names a missing module as "Can't locate Some/Module.pm".
  if (/Can't locate \S+\.pm/.test(detail)) {
    return failure(source, `ExifTool's ${what} failed because Perl lacks a module (${detail}). In Docker, use the full node image instead of node:slim.`);
  }
  return failure(source, `ExifTool's ${what} failed${detail ? `: ${detail}` : ` with exit code ${r.code}`}.`);
}

// Returns the exiftool part of /api/status:
// { available, version, tested, outdated, source, message }.
export async function checkExifTool(config = {}, { perl, timeoutMs = TIMEOUT_MS, tool } = {}) {
  const found = tool || resolveExifTool(config, { perl });
  const { source } = found;
  if (found.error) return failure(source, found.error);

  const ver = await runExifTool(found, ['-ver'], null, timeoutMs);
  if (ver.spawnError || ver.timedOut || ver.code !== 0) return runFailure(ver, found, 'version check');
  const version = ver.stdout.toString('utf8').trim();
  if (!/^\d+\.\d+$/.test(version)) return failure(source, 'The program found does not answer -ver as ExifTool does.');

  // Warnings fail the check, as they will fail a real write (spec 4.2), so
  // only -q (no information lines) is used, never -q -q.
  const write = await runExifTool(found, ['-q', '-api', 'NoMandatory=1', `-Artist=${CHECK_VALUE}`, '-o', '-', '-'], CHECK_JPEG, timeoutMs);
  if (write.spawnError || write.timedOut || write.code !== 0 || write.stderr) return runFailure({ ...write, code: write.code ?? 1 }, found, 'test write');
  const read = await runExifTool(found, ['-q', '-s3', '-Artist', '-'], write.stdout, timeoutMs);
  if (read.spawnError || read.timedOut || read.code !== 0 || read.stderr) return runFailure({ ...read, code: read.code ?? 1 }, found, 'test read');
  if (read.stdout.toString('utf8').trim() !== CHECK_VALUE) return failure(source, 'ExifTool wrote a test tag but did not read the same value back.');

  const order = compareVersions(version, TESTED_VERSION);
  return {
    available: true,
    version,
    tested: order === 0,
    outdated: order < 0,
    source,
    message: order < 0 ? `ExifTool ${version} is older than ${TESTED_VERSION}, the version this app is tested with. Update it when you can.` : null,
  };
}
