"""Generate the deterministic test fixtures in tests/fixtures/phase0/ and
tests/fixtures/viewer/.

All images are synthetic (gradients and seeded noise), so the repository holds
no personal photos. Run with the repository's virtual environment:

    node scripts/local-env.mjs .venv\\Scripts\\python.exe tests/fixtures/make_fixtures.py
"""
import io
import struct
import zlib
from pathlib import Path

import numpy as np
from PIL import Image, ImageCms

OUT = Path(__file__).parent / "phase0"
OUT.mkdir(parents=True, exist_ok=True)
VIEWER = Path(__file__).parent / "viewer"
VIEWER.mkdir(parents=True, exist_ok=True)

XMP_HEADER = b"http://ns.adobe.com/xap/1.0/\x00"


def gradient(width, height, seed=1):
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:height, 0:width]
    r = (x * 255 // max(width - 1, 1)).astype(np.uint8)
    g = (y * 255 // max(height - 1, 1)).astype(np.uint8)
    b = rng.integers(0, 256, size=(height, width), dtype=np.uint8)
    return np.dstack([r, g, b])


def exif_bytes(orientation=None, make="FixtureCam", model="Model 1"):
    exif = Image.Exif()
    exif[0x010F] = make
    exif[0x0110] = model
    if orientation is not None:
        exif[0x0112] = orientation
    return exif.tobytes()


def xmp_packet(body):
    return (
        '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>'
        '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        f"{body}"
        "</rdf:RDF></x:xmpmeta>"
        '<?xpacket end="w"?>'
    ).encode("utf-8")


XMP_ATTR_6 = xmp_packet(
    '<rdf:Description rdf:about="" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" '
    'tiff:Orientation="6"/>'
)
XMP_ELEM_6 = xmp_packet(
    '<rdf:Description rdf:about="" xmlns:tiff="http://ns.adobe.com/tiff/1.0/">'
    "<tiff:Orientation>6</tiff:Orientation></rdf:Description>"
)


def insert_app1_xmp(jpeg, packet):
    """Insert an APP1 XMP segment after the SOI and any APP0/APP1 segments."""
    data = XMP_HEADER + packet
    segment = b"\xff\xe1" + struct.pack(">H", len(data) + 2) + data
    pos = 2
    while jpeg[pos] == 0xFF and jpeg[pos + 1] in (0xE0, 0xE1):
        length = struct.unpack(">H", jpeg[pos + 2:pos + 4])[0]
        pos += 2 + length
    return jpeg[:pos] + segment + jpeg[pos:]


def save_jpeg(name, pixels, *, exif=None, icc=None, xmp=None, quality=92):
    buf = io.BytesIO()
    kwargs = {"quality": quality}
    if exif is not None:
        kwargs["exif"] = exif
    if icc is not None:
        kwargs["icc_profile"] = icc
    Image.fromarray(pixels, "RGB").save(buf, "JPEG", **kwargs)
    data = buf.getvalue()
    if xmp is not None:
        data = insert_app1_xmp(data, xmp)
    (OUT / name).write_bytes(data)
    return data


def png_chunk(kind, payload):
    crc = zlib.crc32(kind + payload) & 0xFFFFFFFF
    return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", crc)


def insert_png_chunks(png, chunks):
    """Insert chunks right after IHDR."""
    ihdr_len = struct.unpack(">I", png[8:12])[0]
    end = 8 + 12 + ihdr_len
    return png[:end] + b"".join(chunks) + png[end:]


def main():
    srgb_icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()

    # JPEG with an sRGB ICC profile and plain EXIF, no orientation.
    save_jpeg("jpeg_srgb_icc.jpg", gradient(64, 48, 1), exif=exif_bytes(), icc=srgb_icc)

    # JPEG stored sideways: EXIF orientation 6 plus XMP orientation 6.
    # Pixels are 64 wide x 32 high; the upright image is 32 x 64.
    save_jpeg("jpeg_orient6_xmp_attr.jpg", gradient(64, 32, 2),
              exif=exif_bytes(orientation=6), xmp=XMP_ATTR_6)
    save_jpeg("jpeg_orient6_xmp_elem.jpg", gradient(64, 32, 3),
              exif=exif_bytes(orientation=6), xmp=XMP_ELEM_6)

    # XMP orientation only: the browser does not rotate, so XMP must stay 6.
    save_jpeg("jpeg_xmp_only_orient6.jpg", gradient(64, 32, 4),
              exif=exif_bytes(), xmp=XMP_ATTR_6)

    # PNG with alpha and a gAMA chunk of 0.45455.
    rgba = np.dstack([gradient(40, 30, 5), np.full((30, 40), 255, np.uint8)])
    buf = io.BytesIO()
    Image.fromarray(rgba, "RGBA").save(buf, "PNG")
    gama = png_chunk(b"gAMA", struct.pack(">I", 45455))
    text = png_chunk(b"tEXt", b"Comment\x00phase0 fixture")
    (OUT / "png_rgba_gama.png").write_bytes(insert_png_chunks(buf.getvalue(), [gama, text]))

    # PNG with an ICC profile.
    buf = io.BytesIO()
    Image.fromarray(gradient(40, 30, 6), "RGB").save(buf, "PNG", icc_profile=srgb_icc)
    (OUT / "png_icc.png").write_bytes(buf.getvalue())

    # WebP files: one with a .jpg name, one with its real extension.
    buf = io.BytesIO()
    Image.fromarray(gradient(32, 32, 7), "RGB").save(buf, "WEBP", quality=80)
    (OUT / "webp_renamed.jpg").write_bytes(buf.getvalue())
    (OUT / "real.webp").write_bytes(buf.getvalue())

    make_viewer_fixtures(srgb_icc)

    for folder in (OUT, VIEWER):
        for path in sorted(folder.iterdir()):
            print(f"{folder.name}/{path.name}: {path.stat().st_size} bytes")


def scene(width, height):
    """A synthetic photo-like scene: smooth sky, sharp edges, fine lines and
    saturated discs, so compression changes are visible in screenshots."""
    y, x = np.mgrid[0:height, 0:width]
    img = np.zeros((height, width, 3), np.float64)
    img[..., 0] = 40 + 80 * y / height
    img[..., 1] = 90 + 100 * y / height
    img[..., 2] = 200 - 60 * y / height
    ground = y > height * 0.62
    img[ground] = [70, 110, 50]
    # Checkerboard block with hard edges.
    block = (x > width * 0.06) & (x < width * 0.30) & (y > height * 0.12) & (y < height * 0.48)
    checker = ((x // 8 + y // 8) % 2).astype(bool)
    img[block & checker] = [250, 250, 250]
    img[block & ~checker] = [10, 10, 10]
    # One-pixel lines with growing spacing.
    for i, col in enumerate(range(int(width * 0.36), int(width * 0.58), 1)):
        if (col - int(width * 0.36)) % (2 + i // 12) == 0:
            img[int(height * 0.12):int(height * 0.48), col] = [255, 230, 0]
    # Saturated discs.
    for cx, cy, r, colour in [(0.72, 0.3, 0.12, [220, 30, 40]), (0.86, 0.48, 0.08, [30, 60, 220]),
                              (0.66, 0.78, 0.1, [240, 140, 20])]:
        disc = (x - cx * width) ** 2 + (y - cy * height) ** 2 < (r * height) ** 2
        img[disc] = colour
    rng = np.random.default_rng(11)
    img[ground] += rng.normal(0, 12, size=(int(ground.sum()), 3))
    return np.clip(np.rint(img), 0, 255).astype(np.uint8)


def make_viewer_fixtures(srgb_icc):
    # Photo-sized JPEG for viewer and screenshot tests.
    buf = io.BytesIO()
    Image.fromarray(scene(960, 640), "RGB").save(buf, "JPEG", quality=95, exif=exif_bytes())
    (VIEWER / "scene.jpg").write_bytes(buf.getvalue())

    # PNG with an alpha ramp, a fully transparent hole and opaque areas, for
    # the slider and difference-map transparency tests.
    w, h = 480, 320
    y, x = np.mgrid[0:h, 0:w]
    alpha = np.full((h, w), 255, np.uint8)
    alpha[:, w // 3:2 * w // 3] = (255 * (y[:, w // 3:2 * w // 3] / (h - 1))).astype(np.uint8)
    hole = (x - 0.83 * w) ** 2 + (y - 0.5 * h) ** 2 < (0.12 * h) ** 2
    alpha[hole] = 0
    rgba = np.dstack([scene(w, h), alpha])
    buf = io.BytesIO()
    Image.fromarray(rgba, "RGBA").save(buf, "PNG")
    (VIEWER / "alpha_scene.png").write_bytes(buf.getvalue())


if __name__ == "__main__":
    main()
