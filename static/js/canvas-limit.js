// ---------------------------------
// CANVAS AREA LIMIT (spec 1.7)
// ---------------------------------
// iOS Safari limits total canvas area to 16,777,216 pixels (4096 × 4096).
// Above it, canvas allocation or getImageData fails, so compression and
// comparison both fail. Detect the limit once by drawing one pixel just past
// it and reading it back.
//
// Desktop browsers allow far larger canvases. There the limit is a memory
// budget: two decoded RGBA buffers of 100 MP are already 800 MB.

export const IOS_CANVAS_AREA = 16777216;
export const DESKTOP_AREA_BUDGET = 100_000_000;

// Tests set this key to simulate a small limit. It holds a number, never
// image data.
const TEST_OVERRIDE_KEY = 'compressor-test-area-limit';

let detected = null;

function probe(width, height) {
  let canvas;
  try {
    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(width - 1, height - 1, 1, 1);
    const px = ctx.getImageData(width - 1, height - 1, 1, 1).data;
    return px[0] === 255 && px[3] === 255;
  } catch {
    return false;
  } finally {
    if (canvas) {
      // Release the backing store now rather than at garbage collection.
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

export function canvasAreaLimit() {
  if (detected !== null) return detected;
  const override = Number(localStorage.getItem(TEST_OVERRIDE_KEY));
  if (override > 0) {
    detected = override;
  } else {
    // One pixel more than 4096 × 4096.
    detected = probe(4097, 4096) ? DESKTOP_AREA_BUDGET : IOS_CANVAS_AREA;
  }
  return detected;
}

export function isTooLarge(fileItem) {
  const d = fileItem.dimensions;
  return !!d && d.width * d.height > canvasAreaLimit();
}

export const TOO_LARGE_MESSAGE = 'Too large for this browser';
