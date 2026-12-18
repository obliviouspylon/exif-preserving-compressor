// Checks that the SSIM reference data (from tests/reference/ssim_reference.py)
// is present and consistent. Ticket V06 adds the browser SSIM comparison.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const ref = JSON.parse(readFileSync(new URL('tests/reference/ssim_reference.json', root), 'utf8'));

test('reference file describes ssim-luma-v1', () => {
  assert.equal(ref.algorithm, 'ssim-luma-v1');
  assert.equal(ref.tolerance, 1e-6);
  assert.deepEqual(ref.parameters.luma, [0.2126, 0.7152, 0.0722]);
  assert.equal(ref.parameters.windowSize, 11);
  assert.equal(ref.parameters.sigma, 1.5);
});

test('every reference pair has both fixture files and a sane value', () => {
  assert.ok(ref.pairs.length >= 10);
  for (const p of ref.pairs) {
    assert.ok(existsSync(fileURLToPath(new URL(p.a, root))), p.a);
    assert.ok(existsSync(fileURLToPath(new URL(p.b, root))), p.b);
    if (p.width < 11 || p.height < 11) {
      assert.equal(p.ssimRaw, null, `${p.name} is below the window size`);
    } else {
      assert.ok(p.ssimRaw >= -1 && p.ssimRaw <= 1, `${p.name} in [-1, 1]`);
    }
  }
  assert.equal(ref.pairs.find(p => p.name === 'identical').ssimRaw, 1);
});
