// Finds copies of ffmpeg and ExifTool unpacked in .cache/tools of this
// repository, so they need not be on PATH:
//   .cache/tools/ffmpeg/<any folder>/bin/ffmpeg
//   .cache/tools/exiftool/Image-ExifTool-<version>/exiftool
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { findLocalExifTool, LOCAL_TOOLS } from '../server/exiftool.mjs';

const SETTINGS = ['FFMPEG_PATH', 'FFPROBE_PATH', 'EXIFTOOL_PATH'];
const list = dir => (existsSync(dir) ? readdirSync(dir) : []);

// `env` with settings added for what is there. Settings the user made win.
export function withLocalTools(env = process.env, cache = LOCAL_TOOLS) {
  const found = {};
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const bin = list(join(cache, 'ffmpeg')).map(d => join(cache, 'ffmpeg', d, 'bin')).find(d => ['ffmpeg', 'ffprobe'].every(name => existsSync(join(d, name + suffix))));
  if (bin && !env.FFMPEG_PATH && !env.FFPROBE_PATH) Object.assign(found, { FFMPEG_PATH: join(bin, `ffmpeg${suffix}`), FFPROBE_PATH: join(bin, `ffprobe${suffix}`) });
  const exiftool = findLocalExifTool(cache);
  if (exiftool && !env.EXIFTOOL_PATH) found.EXIFTOOL_PATH = exiftool;
  // Windows finds Exiftool_Path as EXIFTOOL_PATH, but only in process.env. A
  // copy needs the names as this program writes them.
  const named = Object.fromEntries(SETTINGS.filter(name => env[name]).map(name => [name, env[name]]));
  return { ...env, ...named, ...found };
}
