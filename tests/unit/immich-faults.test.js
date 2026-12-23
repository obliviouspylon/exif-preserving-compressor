// A12: a fault at each request of one replacement in turn. Whatever breaks,
// the original stays until its replacement is complete, the file is stored
// once, and a later try ends the replacement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atEveryRequest, replacementWorld } from '../helpers/replacement-world.js';

const answer = (status, message) => async () => Response.json({ message }, { status });
const FAULTS = {
  'does not reach the photo server': () => { throw new TypeError('Failed to fetch'); },
  'reaches Immich, and the answer is lost': async send => {
    await (await send()).arrayBuffer();
    throw new TypeError('Failed to fetch');
  },
  'gets a server error': answer(500, 'Injected'),
  'gets a refused key': answer(401, 'Invalid API key'),
  'gets a wrong "not found"': answer(404, 'Not found'),
};

test('the run these tests repeat sends every kind of change', async () => {
  const w = await replacementWorld();
  const sent = (await w.requestsOfOneRun()).map(r => r.route.replace(/[0-9a-f-]{36}/, '{id}'));
  await w.close();
  for (const route of ['POST /assets', 'PUT /assets/copy', 'PATCH /assets/{id}', 'PUT /tags/assets', 'PATCH /albums/{id}', 'POST /faces', 'PUT /assets/{id}/metadata', 'DELETE /assets']) {
    assert.ok(sent.includes(route), route);
  }
});

for (const [name, fault] of Object.entries(FAULTS)) {
  test(`any one request ${name}: the original is safe, and a later try ends the replacement`, async () => {
    assert.deepEqual(await atEveryRequest(fault, (w, { store, problems }) => w.expectComplete(store, problems)), []);
  });
}
