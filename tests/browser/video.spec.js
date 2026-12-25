// The page of the video tool, on its own server. The compression itself is
// tested in tests/video; here a prepared copy takes its place.
import { test as base, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { READ_ONLY_PERMISSIONS, startMockImmich } from '../helpers/mock-immich.js';
import { videoTools } from '../helpers/video-tools.js';
import { parseImmichUrl } from '../../server/config.mjs';
import { COPY_PERMISSIONS } from '../../static/js/immich/permissions.js';
import { Sessions } from '../../video/immich.mjs';
import { Replacements } from '../../video/replace.mjs';
import { Queue } from '../../video/queue.mjs';
import { createStills, createVideoServer, immichDownloads } from '../../video/server.mjs';
import { run } from '../../video/tools.mjs';

const test = base.extend({
  clips: [async ({}, use) => {
    const tools = await videoTools();
    const dir = mkdtempSync(join(tmpdir(), 'video-page-'));
    if (!tools.missing) {
      const make = (file, args) => run(tools.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=2,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv', '-pix_fmt', 'yuv420p', ...args, join(dir, file)]);
      await make('original.mp4', ['-c:v', 'libx264', '-crf', '4']);
      await make('copy.mp4', ['-c:v', 'libx264', '-crf', '40']);
    }
    await use({ tools, dir });
    rmSync(dir, { recursive: true, force: true });
  }, { scope: 'worker' }],
  // names: the videos in the folder. gate: compressing waits for it.
  tool: async ({ clips, page }, use) => {
    test.skip(!!clips.tools.missing, clips.tools.missing);
    const dir = mkdtempSync(join(tmpdir(), 'video-page-case-'));
    const folder = join(dir, 'videos');
    mkdirSync(join(folder, 'more'), { recursive: true });
    for (const name of ['a.mp4', 'b.mp4', 'c.mp4']) copyFileSync(join(clips.dir, 'original.mp4'), join(folder, name));
    const tool = { folder, gate: Promise.resolve() };
    const clip = readFileSync(join(clips.dir, 'original.mp4'));
    const mock = tool.mock = await startMockImmich({
      uploads: true,
      keys: { 'page-key': { name: 'Page', permissions: READ_ONLY_PERMISSIONS }, 'full-key': { name: 'Full', permissions: [...READ_ONLY_PERMISSIONS, 'asset.upload', ...COPY_PERMISSIONS, 'asset.delete', 'stack.read', 'stack.update', 'activity.read'] } },
      // More than one page of 60. The files differ, as Immich has no doubles.
      library: { albums: [], tags: [], stacks: [], assets: Array.from({ length: 65 }, (_, i) => ({ n: i + 1, name: i === 64 ? 'edited.mp4' : `trip-${i + 1}.mp4`, bytes: Buffer.concat([clip, Buffer.alloc(8 * (i + 1))]), mime: 'video/mp4', type: 'VIDEO', duration: 2000, isEdited: i === 64, taken: `2024-05-01T12:${String(i % 60).padStart(2, '0')}:00.000Z` })) },
    });
    let queue;
    const sessions = tool.sessions = new Sessions({ immich: parseImmichUrl(mock.origin), isBusy: user => queue.isBusy(user), onChange: () => queue.usersChanged() });
    queue = tool.queue = new Queue({
      ...immichDownloads(sessions),
      dir: join(dir, 'work'),
      async compress({ input, output, onProgress }) {
        onProgress({ step: 'Encoding at quality 30', done: 0.5 });
        await tool.gate;
        if (basename(input) === 'c.mp4') return { status: 'kept', reason: 'A copy of the same quality would not be smaller enough.' };
        // Different videos have different copies.
        writeFileSync(output, Buffer.concat([readFileSync(join(clips.dir, 'copy.mp4')), Buffer.alloc(statSync(input).size % 1000)]));
        return { status: 'compressed', bytes: statSync(input).size, newBytes: statSync(output).size, score: 61.2, codec: 'h264', frames: 60, samples: [{ frame: 10, score: 70 }, { frame: 40, score: 61.2 }] };
      },
    });
    await queue.load();
    const replacements = new Replacements({ queue, sessions, wait: async () => {} });
    const server = createVideoServer({ queue, sessions, replacements, still: createStills(clips.tools), warnings: [] });
    await new Promise(r => { server.listen(0, '127.0.0.1', r); });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await use(tool);
    server.closeAllConnections();
    server.close();
    await queue.close();
    sessions.close();
    await mock.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  },
});

async function addAll(page, tool) {
  await page.getByRole('button', { name: 'Add videos' }).click();
  await page.getByLabel('Folder', { exact: true }).fill(tool.folder);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.locator('#files li')).toHaveCount(3);
  await page.getByLabel('Select all', { exact: true }).check();
  await page.getByRole('button', { name: /^Add 3 videos/ }).click();
}

const axe = async page => (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(' ')).join(', ')}`);

test('choose videos, follow the progress, approve and reject', async ({ page, tool }) => {
  let release;
  tool.gate = new Promise(r => { release = r; });
  await expect(page.locator('#empty')).toBeVisible();
  await page.getByRole('button', { name: 'Add videos' }).click();
  await page.getByLabel('Folder', { exact: true }).fill(join(tool.folder, 'none'));
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.locator('#picker-problem')).toHaveText('There is no such folder.');
  await page.locator('#picker [data-close]').click();
  await addAll(page, tool);
  await expect(page.locator('#now')).toHaveText('a.mp4: Encoding at quality 30, 50%');
  await expect(page.locator('#summary')).toContainText('2 videos waiting.');
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.locator('#summary')).toContainText('The list pauses after this video.');
  await page.getByRole('button', { name: 'Continue' }).click();
  release();
  await expect(page.locator('#now')).toHaveText('All videos in the list are done.');
  await expect(page.locator('[data-status="kept"]')).toContainText('Original kept. A copy of the same quality');
  await expect(page.locator('[data-status="ready"]')).toHaveCount(2);
  expect(existsSync(join(tool.folder, 'compressed'))).toBe(false);

  await page.getByRole('button', { name: 'Approve: a.mp4' }).click();
  await expect(page.locator('[data-status="approved"]')).toContainText('a.mp4');
  expect(existsSync(join(tool.folder, 'compressed', 'a.mp4'))).toBe(true);
  await page.getByRole('button', { name: 'Reject: b.mp4' }).click();
  await expect(page.locator('[data-status="rejected"]')).toContainText('The copy was removed');
  await page.getByRole('button', { name: 'Compress again: b.mp4' }).click();
  await expect(page.locator('[data-status="ready"]')).toContainText('b.mp4');
  page.once('dialog', d => d.accept());
  await page.getByRole('button', { name: 'Approve all 1 to review' }).click();
  await expect(page.locator('[data-status="approved"]')).toHaveCount(2);
  await page.getByRole('button', { name: 'Original kept (1)' }).click();
  await expect(page.locator('.job')).toHaveCount(1);
});

test('a path typed while the first folder still loads is not replaced', async ({ page, tool }) => {
  let release;
  const held = new Promise(r => { release = r; });
  let first = true;
  await page.route('**/api/folder?*', async route => {
    if (first) { first = false; await held; }
    await route.continue();
  });
  const started = page.waitForRequest('**/api/folder?*');
  await page.getByRole('button', { name: 'Add videos' }).click();
  await started;
  const path = page.getByLabel('Folder', { exact: true });
  await path.focus();
  const answered = page.waitForResponse('**/api/folder?*');
  release();
  await (await answered).finished();
  await page.waitForTimeout(200);
  await expect(path).toHaveValue('');
  await path.pressSequentially(tool.folder.slice(0, 5));
  await path.fill(tool.folder);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.locator('#files li')).toHaveCount(3);
});

test('compare: switch, step through frames, full size, and go to the next video', async ({ page, tool }) => {
  await addAll(page, tool);
  await expect(page.locator('[data-status="ready"]')).toHaveCount(2);
  await page.getByRole('button', { name: 'Compare: a.mp4' }).click();
  await expect(page.locator('#compare-title')).toHaveText('a.mp4');
  await expect(page.getByRole('button', { name: 'Slider' })).toHaveAttribute('aria-pressed', 'true');
  // Not every test browser plays H.264. Those go to single frames by themselves.
  await page.getByRole('button', { name: 'Single frames' }).click();
  await expect(page.locator('#frame-label')).toHaveText('Frame 41 of 60, score 61.2');
  await expect(page.locator('#still-copy')).toHaveJSProperty('naturalWidth', 320);

  // The slider: the original left of the divider, the copy right of it.
  const shownTo = () => page.evaluate(() => {
    const at = x => { const s = document.getElementById('stage').getBoundingClientRect(); return document.elementsFromPoint(s.left + s.width * x, s.top + s.height / 2).find(n => n.tagName === 'IMG').id; };
    return [0.1, 0.3, 0.6, 0.9].map(at).map(id => id.replace('still-', '')).join(' ');
  });
  const divider = page.getByRole('slider', { name: 'Divider between original and copy' });
  expect(await shownTo()).toBe('original original copy copy');
  const box = await divider.boundingBox();
  const stage = await page.locator('#stage').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(stage.x + stage.width * 0.2, box.y + 60, { steps: 4 });
  await page.mouse.up();
  await expect(divider).toHaveAttribute('aria-valuenow', '20');
  expect(await shownTo()).toBe('original copy copy copy');
  await page.keyboard.press('End');
  expect(await shownTo()).toBe('original original original original');
  await divider.dblclick();
  await expect(divider).toHaveAttribute('aria-valuenow', '50');
  await expect(page.locator('#label-original')).toBeVisible();
  await expect(page.locator('#label-copy')).toBeVisible();

  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(divider).toBeHidden();
  await expect(page.locator('#label-original')).toBeHidden();
  expect(await shownTo()).toBe('copy copy copy copy');
  await page.locator('#stage').focus();
  await page.keyboard.press('Space');
  await expect(page.locator('#label-original')).toBeVisible();
  await expect(page.locator('#label-copy')).toBeHidden();
  await expect(page.locator('#still-original')).toHaveCSS('visibility', 'visible');
  await expect(page.locator('#still-copy')).toHaveCSS('visibility', 'hidden');
  await page.getByRole('button', { name: 'Next frame' }).click();
  await expect(page.locator('#frame-label')).toHaveText('Frame 42 of 60');
  await expect(page.locator('#still-original')).toHaveAttribute('src', /frame=41$/);
  await expect(page.locator('#still-copy')).toHaveAttribute('src', /frame=41$/);
  await page.getByLabel('Checked frames').selectOption({ label: 'Frame 11, score 70.0' });
  await expect(page.locator('#frame-label')).toHaveText('Frame 11 of 60, score 70.0');

  await page.getByRole('button', { name: 'Full size' }).click();
  await expect.poll(() => page.locator('#still-original').evaluate(n => Math.round(n.getBoundingClientRect().width * devicePixelRatio))).toBe(320);
  // The picture is narrower than the window now, and the divider still fits.
  await page.getByRole('button', { name: 'Slider' }).click();
  expect(await page.evaluate(() => { const d = document.getElementById('divider').getBoundingClientRect(); const i = document.getElementById('still-copy'); return Math.abs(i.getBoundingClientRect().left + parseFloat(i.style.clipPath.match(/([\d.]+)px\)$/)[1]) - (d.left + d.width / 2)); })).toBeLessThan(1);

  await page.getByRole('button', { name: 'Approve and save' }).click();
  await expect(page.locator('#compare-title')).toHaveText('b.mp4');
  await page.locator('#compare').getByRole('button', { name: 'Reject' }).click();
  await expect(page.locator('#compare')).toBeHidden();
  await expect(page.locator('[data-status="approved"]')).toContainText('a.mp4');
  await expect(page.locator('[data-status="rejected"]')).toContainText('b.mp4');
});

test('no accessibility problems, and nothing wider than a narrow screen', async ({ page, tool }) => {
  const problems = await axe(page);
  await addAll(page, tool);
  await expect(page.locator('[data-status="ready"]')).toHaveCount(2);
  problems.push(...await axe(page));
  await page.getByRole('button', { name: 'Add videos' }).click();
  await expect(page.locator('#files li')).toHaveCount(3);
  problems.push(...await axe(page));
  await page.locator('#picker [data-close]').click();
  await page.getByRole('button', { name: 'Compare: a.mp4' }).click();
  await page.getByRole('button', { name: 'Single frames' }).click();
  await expect(page.locator('#still-copy')).toHaveJSProperty('naturalWidth', 320);
  problems.push(...await axe(page));
  await page.locator('#compare [data-close]').click();
  expect(problems).toEqual([]);
  await page.setViewportSize({ width: 360, height: 700 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test('Immich: sign in, choose videos, compare, approve, save and sign out', async ({ page, tool }) => {
  await expect(page.getByRole('button', { name: 'Add from Immich' })).toBeHidden();
  await page.getByRole('button', { name: 'Replace videos in Immich', exact: true }).click();
  await expect(page.locator('#sign-in-server')).toHaveText(`Immich server: ${tool.mock.origin}`);
  expect(await axe(page)).toEqual([]);
  const key = page.getByLabel('API key');
  await key.fill('wrong');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.locator('#sign-in-problem')).toContainText('did not accept the API key');
  await expect(key).toHaveValue('');
  await key.fill('page-key');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.locator('#account-name')).toHaveText('Test Owner on Immich 4.0.0');
  await expect(page.locator('#sign-in-dialog')).toBeHidden();
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.cookie, document.documentElement.outerHTML]))).not.toMatch(/page-key|video_session/);

  // The library opens by itself after signing in.
  await expect(page.locator('#library-files li')).toHaveCount(60);
  await expect(page.locator('#library-files li').first()).toContainText('Has edits in Immich');
  await expect(page.locator('#library-files li input').first()).toBeDisabled();
  await page.getByRole('button', { name: 'Show more' }).click();
  await expect(page.locator('#library-status')).toHaveText('65 videos shown.');
  expect(await axe(page)).toEqual([]);
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('.library-scroll').scrollWidth <= document.querySelector('.library-scroll').clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByLabel(/trip-3\.mp4/).check();
  await page.getByLabel(/trip-4\.mp4/).check();
  await page.getByRole('button', { name: /^Add 2 videos/ }).click();
  await expect(page.locator('[data-status="ready"]')).toHaveCount(2);

  await page.getByRole('button', { name: 'Compare: trip-3.mp4' }).click();
  await expect(page.locator('#compare-title')).toHaveText('trip-3.mp4');
  await page.locator('#compare [data-close]').click();
  await page.getByRole('button', { name: 'Approve: trip-3.mp4' }).click();
  const downloading = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Save copy: trip-3.mp4' }).click();
  expect((await downloading).suggestedFilename()).toBe('trip-3.mp4');

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('.job')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Replace videos in Immich', exact: true })).toBeVisible();
  expect(tool.sessions.sessions.size).toBe(0);
  expect(tool.mock.writes).toEqual([]);
});

test('Immich: replace approved videos, finish one that stopped, and restore an original', async ({ page, tool }) => {
  await page.getByRole('button', { name: 'Replace videos in Immich', exact: true }).click();
  await page.getByLabel('API key').fill('full-key');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel(/trip-60\.mp4/).check();
  await page.getByLabel(/trip-61\.mp4/).check();
  await page.getByRole('button', { name: /^Add 2 videos/ }).click();
  await expect(page.locator('[data-status="ready"]')).toHaveCount(2);
  page.once('dialog', d => d.accept());
  await page.getByRole('button', { name: 'Approve all 2 to review' }).click();
  await expect(page.locator('[data-status="approved"]')).toHaveCount(2);

  await page.getByRole('button', { name: 'Replace 2 approved videos in Immich' }).click();
  await expect(page.locator('#replace-trash')).toContainText('after 30 days');
  expect(await axe(page)).toEqual([]);
  await page.locator('#replace-dialog [data-close]').click();
  expect(tool.mock.writes).toEqual([]);

  tool.mock.setFault('DELETE /assets', { status: 500 });
  await page.getByRole('button', { name: 'Replace 2 approved videos in Immich' }).click();
  await page.getByRole('button', { name: 'Replace 2 videos', exact: true }).click();
  const [first, second] = [page.locator('.job').filter({ hasText: 'trip-' }).first(), page.locator('.job').nth(1)];
  await expect(first).toContainText('Replacement not finished');
  await expect(second).toContainText('Not replaced, Immich is unchanged');
  expect(await axe(page)).toEqual([]);
  tool.mock.clearFaults();
  await first.getByRole('button', { name: /^Finish replacing/ }).click();
  await expect(first).toContainText('Replaced. The original is in the Immich trash.');
  await second.getByRole('button', { name: /^Replace/ }).click();
  await page.getByRole('button', { name: 'Replace 1 video', exact: true }).click();
  await expect(page.locator('[data-status="replaced"]')).toHaveCount(2);

  await page.getByRole('button', { name: 'Replaced (2)' }).click();
  page.once('dialog', d => d.accept());
  await first.getByRole('button', { name: /^Restore original/ }).click();
  await expect(first).toContainText('back from the trash');
  await expect(first.getByRole('button')).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('Immich: filter by codec, and find an original that came back', async ({ page, tool }) => {
  await page.getByRole('button', { name: 'Replace videos in Immich', exact: true }).click();
  await page.getByLabel('API key').fill('full-key');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel('Codec').selectOption('AV1');
  await expect(page.locator('#library-status')).toHaveText('No videos match.');
  await page.getByLabel('Codec').selectOption('H.264');
  await expect(page.locator('#library-status')).toContainText('64 videos shown');
  await expect(page.locator('#library-files li').first()).toContainText('H.264');
  await page.getByLabel(/trip-60\.mp4/).check();
  await page.getByRole('button', { name: /^Add 1 video/ }).click();
  await page.getByRole('button', { name: /^Approve: / }).click();
  await page.getByRole('button', { name: /^Replace: / }).click();
  await page.getByRole('button', { name: 'Replace 1 video', exact: true }).click();
  await expect(page.locator('[data-status="replaced"]')).toHaveCount(1);

  // Immich empties its trash, and the phone uploads the original again.
  const { state } = tool.mock;
  const at = state.assets.findIndex(a => a.dto.originalFileName === 'trip-60.mp4' && a.dto.isTrashed);
  const [old] = state.assets.splice(at, 1);
  const back = state.makeAsset({ n: 500, name: 'trip-60.mp4', bytes: old.bytes, mime: 'video/mp4', type: 'VIDEO', duration: 2000, taken: old.dto.fileCreatedAt });
  state.assets.push(back);
  await page.getByRole('button', { name: 'Find returned originals' }).click();
  await page.getByRole('button', { name: 'Search the library' }).click();
  await expect(page.locator('#returned-status')).toContainText('1 returned original found in');
  const row = page.locator('#returned-files li');
  await expect(row).toContainText('trip-60.mp4');
  expect(await axe(page)).toEqual([]);
  const move = page.locator('#returned-move');
  await row.getByRole('checkbox').uncheck();
  await expect(move).toBeDisabled();
  await row.getByRole('checkbox').check();
  page.once('dialog', d => d.accept());
  await move.click();
  await expect(page.locator('#returned-status')).toContainText('1 returned original moved to the Immich trash. You can restore it in Immich.');
  await expect(row).toHaveCount(0);
  expect(back.dto.isTrashed).toBe(true);
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('Immich: the link from the photo page asks for the key, and a lost original can be saved @chromium', async ({ page, tool }) => {
  await page.goto(`${page.url().split('#')[0]}#immich`);
  await page.reload();
  await expect(page.locator('#sign-in-dialog')).toBeVisible();
  await page.getByLabel('API key').fill('full-key');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel(/trip-60\.mp4/).check();
  await page.getByRole('button', { name: /^Add 1 video/ }).click();
  await page.getByRole('button', { name: /^Approve: / }).click();
  tool.mock.setFault('GET /assets/{id}/thumbnail', { status: 404 });
  await page.getByRole('button', { name: /^Replace: / }).click();
  await page.getByRole('button', { name: 'Replace 1 video', exact: true }).click();
  const row = page.locator('.job');
  await expect(row.getByRole('button', { name: /^Give up/ })).toBeVisible();
  tool.mock.clearFaults();
  const { assets } = tool.mock.state;
  assets.splice(assets.findIndex(a => a.dto.originalFileName === 'trip-60.mp4'), 1);
  await row.getByRole('button', { name: /^Finish replacing/ }).click();
  await expect(row).toContainText('The working folder still has a copy');
  const downloading = page.waitForEvent('download');
  await row.getByRole('link', { name: /^Save original/ }).click();
  expect((await downloading).suggestedFilename()).toBe('trip-60.mp4');
  page.once('dialog', d => d.dismiss());
  await row.getByRole('button', { name: /^Remove from list/ }).click();
  await expect(row).toHaveCount(1);
  let asked = '';
  page.once('dialog', d => { asked = d.message(); d.accept(); });
  await row.getByRole('button', { name: /^Remove from list/ }).click();
  await expect(row).toHaveCount(0);
  expect(asked).toContain('may be the last copy');
});
