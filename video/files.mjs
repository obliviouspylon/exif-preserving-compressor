// Lists folders and videos of this computer for the page. The server only
// answers this computer (server.mjs).
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, normalize, parse } from 'node:path';

export const VIDEO_TYPES = ['.mp4', '.m4v', '.mov'];
export const isVideo = name => VIDEO_TYPES.includes(extname(name).toLowerCase());

// The name of the copy. It is an MP4 file, so .mov changes to .mp4, or to
// .mov.mp4 when the folder has another video with that name.
export function copyName(input) {
  const { dir, name, ext } = parse(input);
  if (ext.toLowerCase() !== '.mov') return basename(input);
  return existsSync(join(dir, `${name}.mp4`)) ? `${name}${ext}.mp4` : `${name}.mp4`;
}

// The same for a video from Immich, where file names may repeat. Immich takes
// the type from the extension, and .m4v is another type than .mp4 there.
export const uploadName = name => name.replace(/\.(mov|m4v)$/i, '.mp4');

// Where the approved copy of a video goes.
export const copyPath = input => join(dirname(input), 'compressed', copyName(input));

export class FileError extends Error {}

export function places() {
  const home = homedir();
  const list = [['Videos', join(home, 'Videos')], ['Downloads', join(home, 'Downloads')], ['Home', home]];
  if (process.platform === 'win32') for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') list.push([`${letter}:`, `${letter}:\\`]);
  else list.push(['Computer', '/']);
  return list.filter(([, path]) => existsSync(path)).map(([name, path]) => ({ name, path }));
}

export async function listFolder(text) {
  // Explorer's "Copy as path" adds quotes.
  const path = normalize(String(text ?? '').trim().replace(/^"(.*)"$/, '$1'));
  if (!isAbsolute(path)) throw new FileError('Enter the full path of a folder.');
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (e) {
    throw new FileError(e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'There is no such folder.' : 'This folder cannot be opened.');
  }
  const folders = entries.filter(e => e.isDirectory() && !/^[.$]/.test(e.name)).map(e => e.name).sort((a, b) => a.localeCompare(b));
  const videos = (await Promise.all(entries.filter(e => e.isFile() && isVideo(e.name)).map(async e => {
    const file = join(path, e.name);
    const info = await stat(file).catch(() => null);
    return info && { name: e.name, path: file, size: info.size, date: info.mtimeMs, hasCopy: existsSync(copyPath(file)) };
  }))).filter(Boolean);
  return { path, parent: parse(path).root === path ? null : dirname(path), folders, videos };
}
