// PL02: a PNG converted to JPEG or WebP, opt-in per image or for the
// pending PNGs, after the user confirms what the new format keeps and loses.
// All tests carry @compress: they need OffscreenCanvas in a worker.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fixturePath, waitForQueueReady, openSummaryDetails } from '../helpers/browser.js';
import { chunk, makePng, rowsOf } from '../helpers/png-writer.js';
import { jpegSegments, exifIfd0, xmpText } from '../helpers/image-meta.js';
import { readZip } from '../helpers/zip.js';

test.describe.configure({ timeout: 120_000 });

const alphaScene = fixturePath('viewer', 'alpha_scene.png'); // 480 x 320, partial alpha
const iccPng = readFileSync(fixturePath('phase0', 'png_icc.png'));

test.beforeEach(({ page }) => {
  page.on('pageerror', err => console.log('[pageerror]', err.message));
});

// A big-endian TIFF with IFD0 Orientation 1 and Make "TestCam".
function tiff() {
  const b = Buffer.alloc(46);
  b.write('MM', 0, 'latin1');
  b.writeUInt16BE(42, 2);
  b.writeUInt32BE(8, 4);
  b.writeUInt16BE(2, 8);
  b.writeUInt16BE(0x010f, 10); b.writeUInt16BE(2, 12); b.writeUInt32BE(8, 14); b.writeUInt32BE(38, 18);
  b.writeUInt16BE(0x0112, 22); b.writeUInt16BE(3, 24); b.writeUInt32BE(1, 26); b.writeUInt16BE(1, 30);
  b.writeUInt32BE(0, 34);
  b.write('TestCam\0', 38, 'latin1');
  return b;
}

const XMP = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta>';

function iccpChunk() {
  let i = 8;
  while (iccPng.toString('latin1', i + 4, i + 8) !== 'iCCP') i += 12 + iccPng.readUInt32BE(i);
  return iccPng.subarray(i, i + 12 + iccPng.readUInt32BE(i));
}

// 160 x 120 opaque gradient with EXIF, XMP, an ICC profile, 72 dpi and a comment.
function screenshotPng() {
  return Buffer.from(makePng(160, 120, 2, 8, rowsOf(160, 120, (x, y) => [x, y * 2, (x + y) & 255]), {
    before: [
      iccpChunk(),
      chunk('pHYs', Buffer.from([0, 0, 0x0b, 0x13, 0, 0, 0x0b, 0x13, 1])),
      chunk('eXIf', tiff()),
      chunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0', 'latin1'), Buffer.from(XMP)])),
    ],
    after: [chunk('tEXt', Buffer.from('Comment\0from a test', 'latin1'))],
  }));
}

function animatedPng() {
  return Buffer.from(makePng(32, 32, 2, 8, rowsOf(32, 32, () => [1, 2, 3]), { before: [chunk('acTL', Buffer.alloc(8))] }));
}

async function addFiles(page, files) {
  await page.goto('/');
  for (const [i, f] of files.entries()) {
    await page.setInputFiles('#files-input', typeof f === 'string' ? f : { name: f.name, mimeType: 'image/png', buffer: f.buffer });
    await expect(page.locator('#queue-count')).toHaveText(`${i + 1} Photo${i > 0 ? 's' : ''}`);
  }
  await waitForQueueReady(page);
  await page.click('#start-wizard-btn');
  await expect(page.locator('#view-wizard')).toHaveClass(/active/);
}

const container = page => page.locator('#comparison-container');
const dialog = page => page.locator('#convert-dialog');

async function readDownload(page, selector) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.click(selector)]);
  return Buffer.concat(await (await download.createReadStream()).toArray());
}

// The report as one object per row. Cells may be quoted and contain commas.
function parseCsv(text) {
  const rows = text.trim().split('\r\n').map(line => {
    const cells = [];
    for (let i = 0; i <= line.length;) {
      if (line[i] === '"') {
        let v = '';
        for (i++; i < line.length; i++) {
          if (line[i] === '"' && line[i + 1] === '"') { v += '"'; i++; } else if (line[i] === '"') break; else v += line[i];
        }
        cells.push(v);
        i += 2;
      } else {
        const end = line.indexOf(',', i) === -1 ? line.length : line.indexOf(',', i);
        cells.push(line.slice(i, end));
        i = end + 1;
      }
    }
    return cells;
  });
  const [header, ...body] = rows;
  return body.map(r => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

test('a PNG converted to JPEG keeps its EXIF, XMP, ICC profile and density, and the ZIP names it .jpg @compress', async ({ page }) => {
  const png = screenshotPng();
  await addFiles(page, [{ name: 'shot.png', buffer: png }]);
  await expect(page.locator('#format-group')).toBeVisible();
  await expect(page.locator('#quality-control-group')).toBeHidden();

  await page.selectOption('#output-format', 'image/jpeg');
  await expect(dialog(page)).toBeVisible();
  await expect(page.locator('#convert-list')).toContainText('Keeps: EXIF, XMP, Text "Comment" in the XMP, ICC profile');
  await expect(page.locator('#convert-list')).toContainText('Text "Comment" in the XMP');
  await expect(page.locator('#convert-text-row')).toBeHidden(); // no ExifTool here
  await expect(page.locator('#convert-text-note')).toBeVisible();
  await expect(page.locator('#convert-background-row')).toBeHidden(); // opaque
  await page.click('#convert-confirm-btn');
  await expect(dialog(page)).toBeHidden();

  await expect(page.locator('#quality-control-group')).toBeVisible();
  await expect(page.locator('#quality-label')).toHaveText('JPEG quality');
  await expect(page.locator('#format-note')).toHaveText(/Saved as shot\.jpg/);
  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  expect(parseFloat(await page.locator('#analysis-score strong').textContent())).toBeGreaterThan(70);

  await page.click('#accept-compressed-btn');
  await page.click('#complete-wizard-btn');
  await expect(page.locator('#summary-table-body')).toContainText('Converted to JPEG');
  await expect(page.locator('#summary-table-body')).toContainText('Saved as shot.jpg');

  const zip = readZip(await readDownload(page, '#download-zip-btn'));
  expect(zip.map(e => e.name)).toEqual(['shot.jpg']);
  const jpg = zip[0].data;
  expect(jpg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  const segs = jpegSegments(jpg);
  const jfif = segs.find(s => s.marker === 0xe0).data;
  expect([jfif[7], jfif.readUInt16BE(8)]).toEqual([2, 28]);
  expect(exifIfd0(jpg).get(0x010f)).toBe('TestCam');
  expect(xmpText(jpg)).toContain('from a test');
  expect(segs.filter(s => s.marker === 0xe2).length).toBe(1);

  await openSummaryDetails(page);
  const [row] = parseCsv((await readDownload(page, '#download-report-btn')).toString('utf8'));
  expect(row.zipName).toBe('shot.jpg');
});

test('a transparent PNG needs a background colour for JPEG and is scored against the flattened original @compress', async ({ page }) => {
  await addFiles(page, [alphaScene]);
  await page.selectOption('#output-format', 'image/jpeg');
  await expect(page.locator('#convert-background-row')).toBeVisible();
  await expect(page.locator('#convert-list')).toContainText('Transparency: JPEG has none');
  await page.locator('#convert-background').fill('#ffffff');
  await page.click('#convert-confirm-btn');
  await expect(page.locator('#format-note')).toContainText('flattened onto #ffffff');
  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  // Measured in Chromium at quality 82: 58 against the flattened original,
  // -255 against the original with its transparency.
  expect(parseFloat(await page.locator('#analysis-score strong').textContent())).toBeGreaterThan(50);
});

test('Cancel keeps the PNG, and going back to PNG drops an accepted conversion @compress @chromium', async ({ page }) => {
  await addFiles(page, [{ name: 'shot.png', buffer: screenshotPng() }]);
  await page.selectOption('#output-format', 'image/jpeg');
  await expect(page.locator('#convert-confirm-btn')).toBeEnabled();
  await page.click('#convert-cancel-btn');
  await expect(page.locator('#output-format')).toHaveValue('image/png');
  await expect(page.locator('#png-info-group')).toBeVisible();

  await page.selectOption('#output-format', 'image/jpeg');
  await page.click('#convert-confirm-btn');
  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  await page.click('#accept-compressed-btn');
  await expect(page.locator('#accept-compressed-btn')).toHaveClass(/selected/);
  await page.selectOption('#output-format', 'image/png');
  await expect(page.locator('#accept-compressed-btn')).not.toHaveClass(/selected/);
  await expect(page.locator('#quality-control-group')).toBeHidden();
});

test('WebP: offered only where the canvas encodes it, with metadata chunks and density listed as lost @compress', async ({ page }) => {
  await addFiles(page, [{ name: 'shot.png', buffer: screenshotPng() }]);
  const encodable = await page.evaluate(() => {
    const c = document.createElement('canvas');
    return c.toDataURL('image/webp').startsWith('data:image/webp');
  });
  const option = page.locator('#output-format option[value="image/webp"]');
  if (!encodable) {
    await expect(option).toBeDisabled();
    return;
  }
  await page.selectOption('#output-format', 'image/webp');
  await expect(page.locator('#convert-list')).toContainText('Pixel density (pHYs): WebP has no field for it');
  await page.click('#convert-confirm-btn');
  await expect(page.locator('#quality-label')).toHaveText('WebP quality');
  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  await page.click('#accept-compressed-btn');
  await page.click('#complete-wizard-btn');
  const zip = readZip(await readDownload(page, '#download-zip-btn'));
  expect(zip[0].name).toBe('shot.webp');
  const webp = zip[0].data;
  expect(webp.toString('latin1', 0, 4) + webp.toString('latin1', 8, 16)).toBe('RIFFWEBPVP8X');
  for (const fourcc of ['ICCP', 'EXIF', 'XMP ']) expect(webp.includes(Buffer.from(fourcc, 'latin1'))).toBe(true);
});

test('the batch converts the pending PNGs it can and lists the one it cannot @compress @chromium', async ({ page }) => {
  await addFiles(page, [
    fixturePath('viewer', 'scene.jpg'),
    { name: 'shot.png', buffer: screenshotPng() },
    { name: 'moving.png', buffer: animatedPng() },
  ]);
  await expect(page.locator('#batch-convert-btn')).toBeVisible();
  await page.click('#batch-convert-btn');
  await expect(page.locator('#convert-dialog-title')).toHaveText('Convert 2 pending PNGs');
  await expect(page.locator('#convert-list li[data-refused="true"]')).toContainText('moving.png');
  await expect(page.locator('#convert-list li[data-refused="true"]')).toContainText('Not converted: Animated PNG');
  await page.click('#convert-confirm-btn');

  await page.click('#next-btn');
  await expect(page.locator('#wizard-file-name')).toHaveText('shot.png');
  await expect(page.locator('#output-format')).toHaveValue('image/jpeg');
  await page.click('#next-btn');
  await expect(page.locator('#wizard-file-name')).toHaveText('moving.png');
  await expect(page.locator('#output-format')).toHaveValue('image/png');
});

test('the optimizer searches JPEG qualities for a converted PNG and the report shows the format change @compress', async ({ page }) => {
  const smooth = Buffer.from(makePng(320, 240, 2, 8, rowsOf(320, 240, (x, y) => [x >> 1, y, 128])));
  await addFiles(page, [{ name: 'gradient.png', buffer: smooth }]);
  await expect(page.locator('#optimizer-estimate')).toHaveText('Lossless PNG: one check');
  await page.selectOption('#output-format', 'image/jpeg');
  await page.click('#convert-confirm-btn');
  await expect(page.locator('#optimizer-estimate')).toHaveText(/^Balanced: about \d+ s/);
  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });

  await page.click('#optimize-btn');
  await expect(page.locator('#optimizer-group')).toHaveAttribute('data-status', 'recommended', { timeout: 60_000 });
  const quality = Number(/Recommended: quality (\d+)/.exec(await page.locator('#optimizer-status').textContent())[1]);
  await expect(page.locator('#wizard-quality-slider')).toHaveValue(String(quality));
  await page.click('#optimizer-candidates summary');
  expect(await page.locator('#optimizer-candidates-body tr').count()).toBeGreaterThan(1);

  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  await page.click('#accept-compressed-btn');
  await page.click('#complete-wizard-btn');
  await openSummaryDetails(page);
  const [row] = parseCsv((await readDownload(page, '#download-report-btn')).toString('utf8'));
  expect([row.format, row.outputFormat, row.zipName]).toEqual(['PNG', 'JPEG', 'gradient.jpg']);
  expect(row.candidateFromOptimizer).toBe('true');
  expect(row.optimizerEncoder).toContain('|convert image/jpeg|background none');
});
