// Runs a command with every tool cache pointed inside this repository, so
// development tooling never writes to the user profile or system folders.
//
//   node scripts/local-env.mjs <command> [args...]
//
// Playwright browsers go to node_modules/playwright-core/.local-browsers
// (PLAYWRIGHT_BROWSERS_PATH=0). npm, pip, the Rust toolchain (used only to
// compute SSIMULACRA 2 reference values) and temporary files go to .cache/.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cache = join(root, '.cache');
const tmp = join(cache, 'tmp');
mkdirSync(tmp, { recursive: true });

const cargoHome = join(cache, 'rust', 'cargo');
const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') || 'PATH';

const env = {
  ...process.env,
  [pathKey]: join(cargoHome, 'bin') + delimiter + (process.env[pathKey] || ''),
  RUSTUP_HOME: join(cache, 'rust', 'rustup'),
  CARGO_HOME: cargoHome,
  PLAYWRIGHT_BROWSERS_PATH: '0',
  PLAYWRIGHT_SKIP_BROWSER_GC: '1',
  npm_config_cache: join(cache, 'npm'),
  PIP_CACHE_DIR: join(cache, 'pip'),
  PIP_DISABLE_PIP_VERSION_CHECK: '1',
  PYTHONPYCACHEPREFIX: join(cache, 'pycache'),
  TEMP: tmp,
  TMP: tmp,
  TMPDIR: tmp,
};

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('Usage: node scripts/local-env.mjs <command> [args...]');
  process.exit(2);
}

const result = spawnSync(command, args, {
  cwd: root,
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(result.status ?? 1);
