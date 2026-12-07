#!/usr/bin/env python3
"""Export the Relay page's mark as its favicon, a 32x32 ICO (public/favicon.ico).

    scripts/relay-favicon.py           write public/favicon.ico
    scripts/relay-favicon.py --check   exit 1 if the committed icon differs from what the mark gives

The mark is the page header's SVG in public/index.html (`<svg class="mark" ...>`): four squares
of a board in the Tool's two square shades (public/board.js SHADES, LIGHT_SQUARE and
DARK_SQUARE). This reads its <rect>s, so the icon follows the mark if the mark changes. The rects are
axis-aligned and land on whole pixels at 32x32, so painting them in order is an exact rendering: no
SVG library and no download. The file is one 32-bit BMP image inside an ICO container, which every
browser reads. Workers Static Assets serves it, so a browser's automatic /favicon.ico request never
runs the Worker.
"""

import re
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAGE = ROOT / "public" / "index.html"
OUT = ROOT / "public" / "favicon.ico"
SIZE = 32


def mark_rects():
    html = PAGE.read_text(encoding="utf-8")
    m = re.search(r'<svg class="mark" viewBox="0 0 (\d+) (\d+)"[^>]*>(.*?)</svg>', html, re.S)
    if not m:
        sys.exit("relay-favicon: no <svg class=\"mark\" viewBox=\"0 0 w h\"> in public/index.html")
    w, h, body = int(m.group(1)), int(m.group(2)), m.group(3)
    if w != h or SIZE % w:
        sys.exit(f"relay-favicon: the mark's viewBox must be square and divide {SIZE}, got {w}x{h}")
    rects = []
    for attrs in re.findall(r"<rect\b([^>]*)/>", body):
        a = dict(re.findall(r'([a-z]+)="([^"]*)"', attrs))
        fill = a.get("fill", "")
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", fill):
            sys.exit(f"relay-favicon: a mark rect's fill must be #rrggbb, got {fill!r}")
        rect = [int(a.get(k, d)) for k, d in (("x", "0"), ("y", "0"), ("width", None), ("height", None))]
        rects.append((*rect, tuple(int(fill[i:i + 2], 16) for i in (1, 3, 5))))
    if not rects:
        sys.exit("relay-favicon: the mark has no <rect>")
    return SIZE // w, rects


def render():
    scale, rects = mark_rects()
    pixels = [[(0, 0, 0, 0)] * SIZE for _ in range(SIZE)]  # (r, g, b, a), top row first
    for x, y, w, h, (r, g, b) in rects:
        for py in range(y * scale, (y + h) * scale):
            for px in range(x * scale, (x + w) * scale):
                pixels[py][px] = (r, g, b, 255)
    # BITMAPINFOHEADER: an ICO's image is twice as tall (the colour rows, then a 1-bit AND mask).
    header = struct.pack("<IiiHHIIiiII", 40, SIZE, SIZE * 2, 1, 32, 0, 0, 0, 0, 0, 0)
    colour = b"".join(bytes((b, g, r, a)) for row in reversed(pixels) for (r, g, b, a) in row)
    mask_row = (SIZE + 31) // 32 * 4
    mask = b"".join(
        bytes(
            sum(0x80 >> bit for bit in range(8) if 8 * i + bit < SIZE and row[8 * i + bit][3] == 0)
            for i in range(mask_row)
        )
        for row in reversed(pixels)
    )
    image = header + colour + mask
    icondir = struct.pack("<HHH", 0, 1, 1)
    entry = struct.pack("<BBBBHHII", SIZE, SIZE, 0, 0, 1, 32, len(image), 6 + 16)
    return icondir + entry + image


def main():
    data = render()
    if "--check" in sys.argv[1:]:
        if not OUT.exists() or OUT.read_bytes() != data:
            print(f"relay-favicon: {OUT.relative_to(ROOT)} is stale; run scripts/relay-favicon.py", file=sys.stderr)
            sys.exit(1)
        print("relay-favicon: up to date")
        return
    OUT.write_bytes(data)
    print(f"relay-favicon: wrote {OUT.relative_to(ROOT)} ({len(data)} bytes)")


if __name__ == "__main__":
    main()
