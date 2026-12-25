// Finds copies of ffmpeg and ExifTool unpacked in .cache/tools of this
// repository, so they need not be on PATH:
//   .cache/tools/ffmpeg/<any folder>/bin/ffmpeg
//   .cache/tools/exiftool/Image-ExifTool-<version>/exiftool
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions } from '../server/exiftool.mjs';

const CACHE = fileURLToPath(new URL('../.cache/tools', import.meta.url));
const list = dir => (existsSync(dir) ? readdirSync(dir) : []);

// `env` with settings added for what is there. Settings the user made win.
export function withLocalTools(env = process.env, cache = CACHE) {
  const found = {};
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const bin = list(join(cache, 'ffmpeg')).map(d => join(cache, 'ffmpeg', d, 'bin')).find(d => ['ffmpeg', 'ffprobe'].every(name => existsSync(join(d, name + suffix))));
  if (bin && !env.FFMPEG_PATH && !env.FFPROBE_PATH) Object.assign(found, { FFMPEG_PATH: join(bin, `ffmpeg${suffix}`), FFPROBE_PATH: join(bin, `ffprobe${suffix}`) });
  const newest = list(join(cache, 'exiftool'))
    .map(d => [/^Image-ExifTool-(\d+\.\d+)$/.exec(d)?.[1], join(cache, 'exiftool', d)])
    .filter(([version, dir]) => version && existsSync(join(dir, 'exiftool')))
    .sort((a, b) => compareVersions(b[0], a[0]))[0];
  if (newest && !env.EXIFTOOL_DIR && !env.EXIFTOOL_PATH) found.EXIFTOOL_DIR = newest[1];
  return { ...env, ...found };
}
