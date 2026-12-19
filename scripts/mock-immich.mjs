// Runs the mock Immich v4.0.0 server (tests/helpers/mock-immich.js).
//
//   node scripts/mock-immich.mjs [port] [--static /compressor/] [--cors-origin http://localhost:4173] [--extra 2000] [--damage 3:corrupt,2:truncate]
//
// With --static it also serves static/ under that path with the deployment
// mode B headers, so http://127.0.0.1:<port>/compressor/ is the app on the same
// origin as the API. --cors-origin adds the mode C CORS headers for that one
// origin. The read-only API key is "test-read-key".
import { startMockImmich, defaultLibrary } from '../tests/helpers/mock-immich.js';

const args = process.argv.slice(2);
const option = name => {
  const i = args.indexOf(name);
  return i === -1 ? null : args.splice(i, 2)[1];
};
const staticPrefix = option('--static');
const corsOrigin = option('--cors-origin');
const extra = Number(option('--extra') || 0);
// Damaged originals by asset number: corrupt, short, truncate or html.
const damage = Object.fromEntries((option('--damage') || '').split(',').filter(Boolean)
  .map(pair => pair.split(':')).map(([n, kind]) => [Number(n), kind]));
const port = Number(args[0] || 2283);

const mock = await startMockImmich({
  port,
  staticPrefix,
  corsOrigins: corsOrigin ? [corsOrigin] : [],
  library: defaultLibrary({ extra }),
  damage,
});
console.log(`Mock Immich v4.0.0 API at ${mock.origin}/api`);
if (staticPrefix) console.log(`App on the same origin at ${mock.origin}${staticPrefix}`);
