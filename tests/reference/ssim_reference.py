"""Reference SSIM values for the ssim-luma-v1 contract (spec section 1.5).

Writes fixture image pairs to tests/fixtures/ssim/ and the scikit-image results
to tests/reference/ssim_reference.json. The browser implementation (ticket V06)
must match these values within 1e-6.

ssim-luma-v1, as configured here:
  - inputs are 8-bit sRGB arrays of equal size
  - luma Y = 0.2126 R + 0.7152 G + 0.0722 B on gamma-encoded values, float64
  - 11x11 Gaussian window, sigma 1.5 (scikit-image derives 11 taps from
    sigma 1.5 with truncate 3.5)
  - population covariance (use_sample_covariance=False)
  - K1 0.01, K2 0.03, L = data_range = 255
  - mean over valid interior windows only (scikit-image crops 5 px per edge)
  - images smaller than 11 px in either dimension: SSIM unavailable

Run with the repository's virtual environment:
    npm run reference:ssim
"""
import json
import platform
from pathlib import Path

import numpy as np
import scipy
import skimage
from PIL import Image
from skimage.metrics import structural_similarity

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "tests" / "fixtures" / "ssim"
OUTPUT = Path(__file__).parent / "ssim_reference.json"
WINDOW = 11


def luma(rgb):
    rgb = rgb.astype(np.float64)
    return 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]


def ssim_luma_v1(a, b):
    if a.shape != b.shape:
        raise ValueError("shape mismatch")
    h, w = a.shape[:2]
    if h < WINDOW or w < WINDOW:
        return None
    return float(structural_similarity(
        luma(a), luma(b),
        data_range=255.0,
        gaussian_weights=True,
        sigma=1.5,
        use_sample_covariance=False,
        K1=0.01,
        K2=0.03,
    ))


def textured(width, height, seed):
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:height, 0:width]
    base = np.dstack([
        (x * 255 // (width - 1)),
        (y * 255 // (height - 1)),
        ((x + y) * 127 // (width + height - 2)),
    ]).astype(np.float64)
    noise = rng.normal(0, 20, size=(height, width, 3))
    return np.clip(base + noise, 0, 255).astype(np.uint8)


def box_blur(img):
    padded = np.pad(img.astype(np.float64), ((1, 1), (1, 1), (0, 0)), mode="edge")
    acc = sum(padded[dy:dy + img.shape[0], dx:dx + img.shape[1]]
              for dy in range(3) for dx in range(3))
    return np.clip(np.round(acc / 9), 0, 255).astype(np.uint8)


def make_pairs():
    pairs = {}
    rng = np.random.default_rng(1234)

    a = textured(64, 48, 1)
    pairs["identical"] = (a, a.copy())

    b = a.copy()
    b[20, 30] = np.clip(b[20, 30].astype(int) + 40, 0, 255)
    pairs["one_pixel_plus"] = (a, b)
    c = a.copy()
    c[20, 30] = np.clip(c[20, 30].astype(int) - 40, 0, 255)
    pairs["one_pixel_minus"] = (a, c)

    noisy = np.clip(a.astype(np.float64) + rng.normal(0, 5, a.shape), 0, 255).astype(np.uint8)
    pairs["gaussian_noise_5"] = (a, noisy)

    pairs["box_blur_3x3"] = (a, box_blur(a))

    # Chroma shift that leaves luma almost unchanged: dR and dB chosen so that
    # 0.2126 dR + 0.0722 dB is close to zero.
    shift = np.array([17, 0, -50])
    pairs["equal_luma_colour_shift"] = (
        a, np.clip(a.astype(int) + shift, 0, 255).astype(np.uint8))

    flat_a = np.full((32, 32, 3), 100, np.uint8)
    flat_b = np.full((32, 32, 3), 140, np.uint8)
    pairs["constant_vs_constant"] = (flat_a, flat_b)

    inverted = (255 - a)
    pairs["inverted"] = (a, inverted)

    big = textured(300, 200, 9)
    blocky = big.copy()
    for yy in range(0, 200, 8):
        for xx in range(0, 300, 8):
            block = blocky[yy:yy + 8, xx:xx + 8].astype(np.float64)
            blocky[yy:yy + 8, xx:xx + 8] = np.round(block.mean(axis=(0, 1)))
    pairs["large_blocky_300x200"] = (big, blocky)

    exact11 = textured(11, 11, 3)
    pairs["exactly_11x11"] = (exact11, box_blur(exact11))

    tiny = textured(16, 10, 4)
    pairs["too_small_16x10"] = (tiny, box_blur(tiny))
    return pairs


def main():
    FIXTURES.mkdir(parents=True, exist_ok=True)
    results = []
    for name, (a, b) in make_pairs().items():
        a_file = FIXTURES / f"{name}_a.png"
        b_file = FIXTURES / f"{name}_b.png"
        Image.fromarray(a, "RGB").save(a_file)
        Image.fromarray(b, "RGB").save(b_file)
        value = ssim_luma_v1(a, b)
        results.append({
            "name": name,
            "a": a_file.relative_to(ROOT).as_posix(),
            "b": b_file.relative_to(ROOT).as_posix(),
            "width": int(a.shape[1]),
            "height": int(a.shape[0]),
            "ssimRaw": value,
        })
        print(f"{name:28s} {value if value is None else f'{value:.10f}'}")

    OUTPUT.write_text(json.dumps({
        "algorithm": "ssim-luma-v1",
        "tolerance": 1e-6,
        "generator": {
            "python": platform.python_version(),
            "scikit-image": skimage.__version__,
            "numpy": np.__version__,
            "scipy": scipy.__version__,
        },
        "parameters": {
            "luma": [0.2126, 0.7152, 0.0722],
            "window": "gaussian", "windowSize": WINDOW, "sigma": 1.5,
            "K1": 0.01, "K2": 0.03, "L": 255,
            "covariance": "population", "edges": "valid interior only",
        },
        "pairs": results,
    }, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {OUTPUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
