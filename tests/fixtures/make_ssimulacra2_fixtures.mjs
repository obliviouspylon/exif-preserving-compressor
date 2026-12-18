// Generates the image pairs in tests/fixtures/ssimulacra2/ that the Rust
// reference (tests/reference/ssimulacra2) and the JavaScript port
// (static/js/ssimulacra2.js) both score. Each pair is NAME_a.png (original)
// and NAME_b.png (distorted), 8-bit RGB. A fixed seed makes it repeatable.
//
//   node tests/fixtures/make_ssimulacra2_fixtures.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('./ssimulacra2/', import.meta.url));
mkdirSync(dir, { recursive: true });

function chunk(type, body) {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'latin1');
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

function writePng(path, { width, height, rgb }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let i = 0; i < width * 3; i++) raw[y * (width * 3 + 1) + 1 + i] = rgb[y * width * 3 + i];
  }
  writeFileSync(path, Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

let seed = 12345;
function random() {
  seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
  return (seed >>> 0) / 4294967296;
}
function gaussian() {
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}
const clamp = v => Math.max(0, Math.min(255, Math.round(v)));

function image(width, height, fn) {
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = fn(x, y);
      const i = (y * width + x) * 3;
      rgb[i] = clamp(r); rgb[i + 1] = clamp(g); rgb[i + 2] = clamp(b);
    }
  }
  return { width, height, rgb };
}
function map(img, fn) {
  return image(img.width, img.height, (x, y) => {
    const i = (y * img.width + x) * 3;
    return fn(img.rgb[i], img.rgb[i + 1], img.rgb[i + 2], x, y);
  });
}

// A smooth two-axis colour gradient, like a sky or the mesh gradient sample.
const gradient = image(256, 160, (x, y) => [
  60 + 150 * (x / 255), 90 + 120 * (y / 159), 200 - 120 * (x / 255) * (y / 159),
]);
// A detailed scene: soft shapes, edges and texture.
const scene = image(192, 128, (x, y) => {
  const t = 40 * Math.sin(x / 7) * Math.cos(y / 5);
  const disc = (x - 60) ** 2 + (y - 50) ** 2 < 900 ? 70 : 0;
  return [110 + t + disc, 120 + 0.5 * x - 0.3 * y, 90 + (x % 16 < 8 ? 30 : -30) + t];
});

const pairs = {
  identical: [scene, scene],
  gradient_banding_16: [gradient, map(gradient, (r, g, b) => [r, g, b].map(v => Math.round(v / 16) * 16))],
  gradient_banding_4: [gradient, map(gradient, (r, g, b) => [r, g, b].map(v => Math.round(v / 4) * 4))],
  gradient_blocks_8x8: [gradient, image(gradient.width, gradient.height, (x, y) => {
    const bx = x - (x % 8) + 3.5;
    const by = y - (y % 8) + 3.5;
    return [60 + 150 * (bx / 255), 90 + 120 * (by / 159), 200 - 120 * (bx / 255) * (by / 159)];
  })],
  scene_noise_5: [scene, map(scene, (r, g, b) => [r + 5 * gaussian(), g + 5 * gaussian(), b + 5 * gaussian()])],
  scene_box_blur_3x3: [scene, image(scene.width, scene.height, (x, y) => {
    const s = [0, 0, 0];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = Math.min(scene.width - 1, Math.max(0, x + dx));
      const yy = Math.min(scene.height - 1, Math.max(0, y + dy));
      for (let c = 0; c < 3; c++) s[c] += scene.rgb[(yy * scene.width + xx) * 3 + c] / 9;
    }
    return s;
  })],
  // Same luma (0.2126 R + 0.7152 G + 0.0722 B), different colour: luma SSIM is blind to it.
  scene_equal_luma_colour_shift: [scene, map(scene, (r, g, b) => [r + 20, g - 20 * 0.2126 / 0.7152 + 0, b])],
  scene_inverted: [scene, map(scene, (r, g, b) => [255 - r, 255 - g, 255 - b])],
  scene_one_pixel: [scene, map(scene, (r, g, b, x, y) => (x === 50 && y === 40 ? [r + 40, g, b] : [r, g, b]))],
  odd_size_37x23: [image(37, 23, (x, y) => [x * 6, y * 9, 128]), image(37, 23, (x, y) => [x * 6 + 3, y * 9, 120])],
  exactly_8x8: [image(8, 8, (x, y) => [x * 30, y * 30, 100]), image(8, 8, (x, y) => [x * 30, y * 30, 110])],
  too_small_7x12: [image(7, 12, () => [100, 100, 100]), image(7, 12, () => [110, 100, 100])],
};

for (const [name, [a, b]] of Object.entries(pairs)) {
  writePng(`${dir}${name}_a.png`, a);
  writePng(`${dir}${name}_b.png`, b);
}
console.log(`${Object.keys(pairs).length} pairs written to ${dir}`);
