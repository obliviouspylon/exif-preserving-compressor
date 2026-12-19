// Generates two V08 fixture sets in tests/fixtures/viewer:
//
// - orient_upright.png and orient_1.jpg to orient_8.jpg. Each JPEG stores the
//   upright scene transformed by the inverse of its EXIF orientation, so every
//   one of them displays the same upright 96 x 64 image. A decoder that
//   ignores the tag, or applies it twice, shows a different image.
// - adobe_rgb_scene.jpg: raw Adobe RGB (1998) values with an embedded ICC
//   profile. The profile is built here from the published Adobe RGB primaries
//   and gamma 563/256, because Pillow cannot create one.
//
//   node scripts/local-env.mjs node tests/fixtures/make_orientation_adobe_fixtures.mjs
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const out = name => fileURLToPath(new URL(`./viewer/${name}`, import.meta.url));
const W = 96;
const H = 64;

const browser = await chromium.launch();
const page = await browser.newPage();

// Upright scene: four solid quadrants of different colours and a white bar
// along the top-left edge, so every flip and rotation looks different. Edges
// sit on 16 px boundaries to keep JPEG error small in every orientation.
const encoded = await page.evaluate(async ({ W, H }) => {
  const up = new OffscreenCanvas(W, H);
  const c = up.getContext('2d');
  c.fillStyle = '#c83c28'; c.fillRect(0, 0, 48, 32);
  c.fillStyle = '#28a050'; c.fillRect(48, 0, 48, 32);
  c.fillStyle = '#2850c8'; c.fillRect(0, 32, 48, 32);
  c.fillStyle = '#d2b428'; c.fillRect(48, 32, 48, 32);
  c.fillStyle = '#ffffff'; c.fillRect(0, 0, 32, 16);
  const upright = c.getImageData(0, 0, W, H);

  const toBase64 = async blob => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  };

  // For display pixel (x, y), the stored pixel that orientation k shows there.
  const swaps = k => k >= 5;
  const storedAt = (k, x, y, sw, sh) => {
    switch (k) {
      case 1: return [x, y];
      case 2: return [sw - 1 - x, y];
      case 3: return [sw - 1 - x, sh - 1 - y];
      case 4: return [x, sh - 1 - y];
      case 5: return [y, x];
      case 6: return [y, sh - 1 - x];
      case 7: return [sw - 1 - y, sh - 1 - x];
      case 8: return [sw - 1 - y, x];
    }
  };
  const jpegs = {};
  for (let k = 1; k <= 8; k++) {
    const sw = swaps(k) ? H : W;
    const sh = swaps(k) ? W : H;
    const stored = new ImageData(sw, sh);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const [sx, sy] = storedAt(k, x, y, sw, sh);
        const from = (y * W + x) * 4;
        const to = (sy * sw + sx) * 4;
        for (let i = 0; i < 4; i++) stored.data[to + i] = upright.data[from + i];
      }
    }
    const canvas = new OffscreenCanvas(sw, sh);
    canvas.getContext('2d').putImageData(stored, 0, 0);
    jpegs[k] = await toBase64(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 }));
  }
  const png = await toBase64(await up.convertToBlob({ type: 'image/png' }));

  // Adobe RGB scene: three mid-saturation bands, full green, and a grey
  // ramp. The canvas stores these numbers as they are; the ICC profile added
  // afterwards says they are Adobe RGB.
  const a = new OffscreenCanvas(320, 200);
  const ac = a.getContext('2d');
  const bands = [[204, 102, 51], [77, 179, 102], [51, 102, 204], [0, 255, 0]];
  bands.forEach(([r, g, b], i) => {
    ac.fillStyle = `rgb(${r} ${g} ${b})`;
    ac.fillRect(i * 80, 0, 80, 140);
  });
  for (let x = 0; x < 320; x++) {
    const v = Math.round((x / 319) * 255);
    ac.fillStyle = `rgb(${v} ${v} ${v})`;
    ac.fillRect(x, 140, 1, 60);
  }
  const adobe = await toBase64(await a.convertToBlob({ type: 'image/jpeg', quality: 0.95 }));
  return { jpegs, png, adobe };
}, { W, H });
await browser.close();

// Inserts a marker segment after SOI and after a JFIF APP0, if there is one.
function insertSegment(jpeg, segment) {
  let at = 2;
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) at = 4 + jpeg.readUInt16BE(4);
  return Buffer.concat([jpeg.subarray(0, at), segment, jpeg.subarray(at)]);
}

// Removes APP2 ICC_PROFILE segments. Chromium embeds its own sRGB profile in
// every JPEG it encodes, and a second profile would make the file invalid.
function stripIcc(jpeg) {
  const parts = [jpeg.subarray(0, 2)];
  let i = 2;
  while (jpeg[i] === 0xff && jpeg[i + 1] !== 0xda) {
    const len = jpeg.readUInt16BE(i + 2);
    const isIcc = jpeg[i + 1] === 0xe2 && jpeg.subarray(i + 4, i + 16).toString('latin1') === 'ICC_PROFILE\0';
    if (!isIcc) parts.push(jpeg.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  parts.push(jpeg.subarray(i));
  return Buffer.concat(parts);
}

function segment(marker, payload) {
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = marker;
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

// APP1 Exif with one IFD0 entry: Orientation (0x0112), SHORT, value k.
function exifOrientation(k) {
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(k, 18);
  tiff.writeUInt32LE(0, 22);
  return segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]));
}

// ICC v2 display profile: matrix and three gamma curves.
function adobeRgbProfile() {
  const s15 = v => Math.round(v * 65536);
  const xyz = (x, y, z) => {
    const b = Buffer.alloc(20);
    b.write('XYZ ', 0, 'latin1');
    b.writeInt32BE(s15(x), 8);
    b.writeInt32BE(s15(y), 12);
    b.writeInt32BE(s15(z), 16);
    return b;
  };
  const curv = Buffer.alloc(14);
  curv.write('curv', 0, 'latin1');
  curv.writeUInt32BE(1, 8);
  curv.writeUInt16BE(563, 12); // gamma 563/256 = 2.19921875
  const name = 'Adobe RGB (1998) compatible, test fixture';
  const desc = Buffer.alloc(12 + name.length + 1 + 4 + 4 + 2 + 1 + 67);
  desc.write('desc', 0, 'latin1');
  desc.writeUInt32BE(name.length + 1, 8);
  desc.write(name, 12, 'latin1');
  const cprtText = 'No copyright, test fixture';
  const cprt = Buffer.alloc(8 + cprtText.length + 1);
  cprt.write('text', 0, 'latin1');
  cprt.write(cprtText, 8, 'latin1');

  // Primaries adapted to D50, from the Adobe RGB (1998) specification.
  const tags = [
    ['desc', desc],
    ['cprt', cprt],
    ['wtpt', xyz(0.9642, 1.0, 0.8249)],
    ['rXYZ', xyz(0.60974, 0.31111, 0.01947)],
    ['gXYZ', xyz(0.20528, 0.62567, 0.06087)],
    ['bXYZ', xyz(0.14919, 0.06322, 0.74457)],
    ['rTRC', curv],
    ['gTRC', curv],
    ['bTRC', curv],
  ];
  const pad4 = n => (n + 3) & ~3;
  let offset = 128 + 4 + tags.length * 12;
  const table = Buffer.alloc(4 + tags.length * 12);
  table.writeUInt32BE(tags.length, 0);
  const bodies = [];
  tags.forEach(([sig, data], i) => {
    table.write(sig, 4 + i * 12, 'latin1');
    table.writeUInt32BE(offset, 8 + i * 12);
    table.writeUInt32BE(data.length, 12 + i * 12);
    const padded = Buffer.alloc(pad4(data.length));
    data.copy(padded);
    bodies.push(padded);
    offset += padded.length;
  });
  const header = Buffer.alloc(128);
  header.writeUInt32BE(offset, 0);
  header.writeUInt32BE(0x02100000, 8);
  header.write('mntr', 12, 'latin1');
  header.write('RGB ', 16, 'latin1');
  header.write('XYZ ', 20, 'latin1');
  header.writeUInt16BE(2026, 24);
  header.writeUInt16BE(1, 26);
  header.writeUInt16BE(1, 28);
  header.write('acsp', 36, 'latin1');
  header.writeInt32BE(s15(0.9642), 68);
  header.writeInt32BE(s15(1.0), 72);
  header.writeInt32BE(s15(0.8249), 76);
  return Buffer.concat([header, table, ...bodies]);
}

function iccSegment(profile) {
  const payload = Buffer.concat([Buffer.from('ICC_PROFILE\0', 'latin1'), Buffer.from([1, 1]), profile]);
  return segment(0xe2, payload);
}

writeFileSync(out('orient_upright.png'), Buffer.from(encoded.png, 'base64'));
for (let k = 1; k <= 8; k++) {
  const jpeg = insertSegment(Buffer.from(encoded.jpegs[k], 'base64'), exifOrientation(k));
  writeFileSync(out(`orient_${k}.jpg`), jpeg);
}
const adobe = insertSegment(stripIcc(Buffer.from(encoded.adobe, 'base64')), iccSegment(adobeRgbProfile()));
writeFileSync(out('adobe_rgb_scene.jpg'), adobe);
console.log('orient_upright.png, orient_1.jpg to orient_8.jpg, adobe_rgb_scene.jpg written');
