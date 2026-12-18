"""Generate the deterministic test fixtures in tests/fixtures/phase0/.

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

    for path in sorted(OUT.iterdir()):
        print(f"{path.name}: {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()
