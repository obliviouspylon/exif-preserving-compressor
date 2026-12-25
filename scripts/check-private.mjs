// Looks for private details in the commits that a push would publish. Git runs
// it before each push (scripts/hooks/pre-push), and a finding stops the push.
//
//   npm run check:private              commits that no remote has yet
//   node scripts/check-private.mjs A..B   any other range
//
// It reads only added lines, commit messages, author addresses, file names,
// and the metadata of new pictures. It never prints a finding in full.
//
// private-words.txt in the root of the repository holds more words to look
// for, one per line. Git ignores that file, because the list is private too.
// A line of text that holds "private-check: ok" is skipped.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';

const KEEP_LOCAL = /(^|\/)(\.env(\..*)?|private-words\.txt|manual-checks\.md|immich-compressor-phase-.*\.md|p0-benchmark\.txt|[^/]+\.(pem|key|pfx|p12|log|sqlite|db))$/i;
const PICTURE = /\.(jpe?g|png|webp)$/i;
const OTHER_MEDIA = /\.(heic|heif|avif|tiff?|dng|gif|mp4|mov|m4v|mkv|webm|avi|zip)$/i;
// Test pictures, page screenshots and the sample. A photo elsewhere is refused.
const PICTURE_FOLDERS = /^(tests\/fixtures\/|tests\/browser\/[^/]+-snapshots\/|static\/samples\/)/;

// Files with long lists of numbers, which look like coordinates.
const NUMBERS = /^(static\/js\/ssimulacra2\.js|tests\/unit\/ssim-reference\.test\.js|tests\/reference\/ssim_reference\.py|tests\/fixtures\/make_orientation_adobe_fixtures\.mjs|tests\/fixtures\/immich\/openapi-[^/]+\.json):/;

const RULES = [
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY/g],
  ['an access token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,}|npm_[A-Za-z0-9]{36}|sk-[\w-]{20,}|xox[abprs]-[\w-]{10,}|A(?:KIA|SIA)[0-9A-Z]{16}|AIza[\w-]{35})/g],
  ['a sign-in token', /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}/g],
  // Immich keys: letters of both cases and digits, 40 or more, on their own.
  ['text that looks like an API key', /(?<![\w+/=-])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{40,60}(?![\w+/=-])/g],
  ['an email address', /[\w.%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, v => /@([\w-]+\.)*(example(\.\w+)?|\w+\.(test|invalid|example))$|@users\.noreply\.github\.com$|^(git|noreply)@|^testuser@email\.com$/i.test(v)],
  ['an address in a home network', /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g, v => ['192.168.1.20', '10.0.0.9'].includes(v)],
  ['a Windows user folder', /\b[A-Z]:[\\/]+Users[\\/]+[\w.-]+/gi],
  ['the name of a camera file', /\b(?:(?:19|20)\d{6}_\d{6}|(?:IMG|PXL|DSC|VID)_?\d{4,})/g],
  ['exact coordinates', /-?\b\d{1,3}\.\d{4,}\s*,\s*-?\d{1,3}\.\d{4,}\b/g, // The tests use the CN Tower.
    v => /^43\.64260?\s*,\s*-79\.38710?$/.test(v) || /^-?\d+\.\d{1,2}0+\s*,\s*-?\d+\.\d{1,2}0+$/.test(v)],
  ['the size of a library', /\b\d{1,3}(?:,\d{3})+ (?:\w+ )?(?:photos|videos)\b/gi],
];

const mask = text => (text.length < 8 ? `${text[0]}***` : `${text.slice(0, 3)}***${text.slice(-2)}`);

// Findings in one line of text, as { what, shown }.
export function findInText(text, words = []) {
  if (text.includes('private-check: ok')) return [];
  const found = [];
  for (const [what, pattern, allowed] of RULES) {
    for (const [value] of text.matchAll(pattern)) if (!allowed?.(value)) found.push({ what, shown: mask(value) });
  }
  const lower = text.toLowerCase();
  for (const word of words) if (lower.includes(word.toLowerCase())) found.push({ what: 'a word from your private list', shown: mask(word) });
  return found;
}

// The EXIF block of a JPEG, PNG or WebP, starting at its byte order mark.
function exifBlock(bytes) {
  for (const [mark, skip] of [['Exif\0\0', 6], ['eXIf', 4], ['EXIF', 8]]) {
    for (let at = bytes.indexOf(mark, 0, 'latin1'); at >= 0; at = bytes.indexOf(mark, at + 1, 'latin1')) {
      const start = bytes.toString('latin1', at + skip, at + skip + 4);
      if (start === 'II*\0' || start === 'MM\0*') return bytes.subarray(at + skip);
    }
  }
  return null;
}

// What the metadata of a picture gives away.
export function findInPicture(bytes) {
  const found = [];
  const text = bytes.toString('latin1');
  if (/GPSL(?:atitude|ongitude)/.test(text)) found.push({ what: 'a location in the picture', shown: 'XMP' });
  const exif = exifBlock(bytes);
  if (!exif) return found;
  try {
    const little = exif[0] === 0x49;
    const u16 = at => (little ? exif.readUInt16LE(at) : exif.readUInt16BE(at));
    const u32 = at => (little ? exif.readUInt32LE(at) : exif.readUInt32BE(at));
    const first = u32(4);
    for (let i = 0; i < u16(first); i++) {
      const at = first + 2 + i * 12;
      const tag = u16(at);
      if (tag === 0x8825) found.push({ what: 'a location in the picture', shown: 'EXIF' });
      if (tag === 0x010f) {
        const length = u32(at + 4);
        const from = length > 4 ? u32(at + 8) : at + 8;
        if (!exif.toString('latin1', from, from + length).startsWith('Fixture')) found.push({ what: 'a camera name in the picture', shown: 'EXIF' });
      }
    }
  } catch {
    found.push({ what: 'EXIF data that this check cannot read', shown: 'EXIF' });
  }
  return found;
}

export function findInName(path) {
  if (KEEP_LOCAL.test(path)) return [{ what: 'a file that stays on your computer', shown: 'file name' }];
  if (OTHER_MEDIA.test(path)) return [{ what: 'a photo, video or archive', shown: 'file type' }];
  if (PICTURE.test(path) && !PICTURE_FOLDERS.test(path)) return [{ what: 'a picture outside the test and sample folders', shown: 'file name' }];
  return [];
}

// This computer's user name and name, the Immich address, and the user's list.
export function privateWords(root, env = process.env) {
  const words = [userInfo().username, hostname()];
  try { words.push(new URL(env.IMMICH_URL).hostname); } catch { /* not set */ }
  const file = `${root}/private-words.txt`;
  if (existsSync(file)) words.push(...readFileSync(file, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')));
  // Short or general words would stop every push.
  return [...new Set(words)].filter(w => w.length >= 4 && !/^(localhost|127\.0\.0\.1|user|root|admin|runner|192\.168\.1\.20)$/i.test(w));
}

// Findings in the commits that `revs` selects, as { commit, where, what, shown }.
export function checkCommits(root, revs, words = privateWords(root)) {
  const git = (...args) => execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: root, maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] });
  const commits = git('rev-list', ...revs).toString().split('\n').filter(Boolean);
  const found = [];
  for (const id of commits) {
    const commit = id.slice(0, 7);
    const add = (where, list) => found.push(...list.map(f => ({ commit, where, ...f })));
    // The author's address is a choice, so only the user's own list refuses it.
    const [who, ...message] = git('show', '-s', '--format=%an %ae %cn %ce%n%B', id).toString().split('\n');
    add('author', findInText(who, words).filter(f => f.what.startsWith('a word')));
    for (const line of message) add('message', findInText(line, words));

    const names = git('diff-tree', '--root', '-m', '-r', '-z', '--no-commit-id', '--name-only', '--no-renames', '--diff-filter=AMT', id).toString().split('\0').filter(Boolean);
    for (const path of new Set(names)) {
      add(path, [...findInName(path), ...findInText(path, words)]);
      if (PICTURE.test(path)) add(path, findInPicture(git('cat-file', 'blob', `${id}:${path}`)));
    }
    let path = '';
    let line = 0;
    let inHunk = false;
    for (const text of git('diff-tree', '--root', '-m', '-p', '-U0', '--no-commit-id', '--no-renames', '--no-ext-diff', '--no-textconv', id).toString().split('\n')) {
      if (text.startsWith('diff --git ')) inHunk = false;
      else if (!inHunk && text.startsWith('+++ ')) path = text.slice(6).replace(/\t$/, '');
      else if (text.startsWith('@@ ')) { inHunk = true; line = Number(/\+(\d+)/.exec(text)[1]); }
      else if (inHunk && text.startsWith('+')) {
        const where = `${path}:${line++}`;
        add(where, findInText(text.slice(1), words).filter(f => !(f.what === 'exact coordinates' && NUMBERS.test(where))));
      }
    }
  }
  return { commits: commits.length, found };
}

// Git lists what it pushes on stdin: local name, local id, remote name, remote id.
export function pushedRevs(input, remote) {
  const ids = input.split('\n').map(l => l.trim().split(/\s+/)[1]).filter(id => id && !/^0+$/.test(id));
  return ids.length ? [...ids, '--not', `--remotes=${remote}`] : null;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel']).toString().trim();
  const args = process.argv.slice(2);
  const push = args[0] === '--push';
  const revs = push ? pushedRevs(readFileSync(0, 'utf8'), args[1]) : args.length ? args : ['HEAD', '--not', '--remotes'];
  if (revs) {
    if (!existsSync(`${root}/private-words.txt`)) console.error('Private details: there is no private-words.txt, so only the general rules apply.');
    const { commits, found } = checkCommits(root, revs);
    for (const f of found) console.error(`  ${f.commit} ${f.where}: ${f.what} (${f.shown})`);
    if (found.length) {
      console.error(`Private details: ${found.length} found in ${commits} commits.${push ? ' Nothing was pushed.' : ''}`);
      console.error('Remove each one from the commit that added it. A later commit leaves it in the history.');
      process.exit(1);
    }
    console.error(`Private details: none found in ${commits} commits.`);
  }
}
