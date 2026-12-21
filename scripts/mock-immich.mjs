// Runs the mock Immich v4.0.0 server (tests/helpers/mock-immich.js).
//
//   node scripts/mock-immich.mjs [port] [--extra 2000] [--damage 3:corrupt,2:truncate]
//
// Run the photo server in front of it to use it from the app:
//   IMMICH_URL=http://127.0.0.1:2283 node server/index.mjs
// The read-only API key is "test-read-key".
import { startMockImmich, defaultLibrary } from '../tests/helpers/mock-immich.js';

const args = process.argv.slice(2);
const option = name => {
  const i = args.indexOf(name);
  return i === -1 ? null : args.splice(i, 2)[1];
};
const extra = Number(option('--extra') || 0);
// Damaged originals by asset number: corrupt, short, truncate or html.
const damage = Object.fromEntries((option('--damage') || '').split(',').filter(Boolean)
  .map(pair => pair.split(':')).map(([n, kind]) => [Number(n), kind]));
const port = Number(args[0] || 2283);

const mock = await startMockImmich({
  port,
  library: defaultLibrary({ extra }),
  damage,
});
console.log(`Mock Immich v4.0.0 API at ${mock.origin}/api`);
