#!/usr/bin/env python3
"""Überschreibt die Overleaf-Logodateien mit einem neutralen Zeichen.

Dateinamen bleiben gleich, damit der Upstream-Code unverändert darauf verweist.
Aufruf aus dem Repository-Wurzelverzeichnis; ohne Zusatzabhängigkeiten.
"""
import pathlib
import struct
import zlib

GREEN = (6, 134, 102)
WHITE = (255, 255, 255)
DARK = (27, 34, 44)
COLORS = {"green": GREEN, "white": WHITE, "black": DARK, "grey": (120, 128, 138), "error": (193, 49, 49), "compiling": (43, 108, 176)}
PUBLIC = pathlib.Path("services/web/public")
SVGS = pathlib.Path("services/web/frontend/js/shared/svgs")


def hex_color(color):
    return "#%02x%02x%02x" % color


def mark_svg(color=GREEN, glyph=WHITE):
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" role="img" aria-label="Ultraleaf">'
        f'<rect width="100" height="100" rx="22" fill="{hex_color(color)}"/>'
        f'<path d="M30 24v32a20 20 0 0 0 40 0V24" fill="none" stroke="{hex_color(glyph)}" stroke-width="13" stroke-linecap="round"/>'
        "</svg>\n"
    )


def word_svg(color=GREEN):
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 330 80" role="img" aria-label="Ultraleaf">'
        f'<text x="0" y="60" font-family="Noto Sans, Helvetica, Arial, sans-serif" font-size="64" font-weight="600" fill="{hex_color(color)}">Ultraleaf</text>'
        "</svg>\n"
    )


def inside_mark(u, v):
    """Liefert True, wenn der Punkt (0..1) zum U-Zeichen gehört."""
    x, y = u * 100, v * 100
    half = 6.5
    if y <= 56:
        return abs(x - 30) <= half or abs(x - 70) <= half if y >= 24 - half else False
    return abs(((x - 50) ** 2 + (y - 56) ** 2) ** 0.5 - 20) <= half


def inside_box(u, v, radius=0.22):
    dx = max(radius - u, u - (1 - radius), 0)
    dy = max(radius - v, v - (1 - radius), 0)
    return dx * dx + dy * dy <= radius * radius


def png_bytes(width, height, background=None):
    """Zeichnet das Zeichen zentriert. Ohne background ist der Rand transparent."""
    side = min(width, height)
    size = int(side * (0.5 if background else 1))
    left, top = (width - size) // 2, (height - size) // 2
    rows = []
    for y in range(height):
        row = bytearray([0])
        for x in range(width):
            u, v = (x - left + 0.5) / size, (y - top + 0.5) / size
            if 0 <= u <= 1 and 0 <= v <= 1 and inside_box(u, v):
                pixel = WHITE if inside_mark(u, v) else GREEN
                row += bytes(pixel) + b"\xff"
            elif background:
                row += bytes(background) + b"\xff"
            else:
                row += b"\0\0\0\0"
        rows.append(bytes(row))

    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(b"".join(rows), 9)) + chunk(b"IEND", b"")


def png_size(path):
    data = path.read_bytes()[:24]
    return struct.unpack(">II", data[16:24])


def ico_bytes(size=32):
    image = png_bytes(size, size)
    return struct.pack("<HHH", 0, 1, 1) + struct.pack("<BBBBHHII", size, size, 0, 0, 1, 32, len(image), 22) + image


def main():
    for folder in (PUBLIC / "img/ol-brand", SVGS):
        for path in sorted(folder.glob("overleaf*.svg")):
            name = path.name
            if "-o" in name or name == "overleaf-logo.svg":
                glyph = next((c for key, c in COLORS.items() if key in name), GREEN)
                path.write_text(mark_svg(GREEN if glyph == WHITE else glyph))
            else:
                color = next((c for key, c in COLORS.items() if key in name), GREEN)
                path.write_text(word_svg(color))
    (PUBLIC / "overleaf-logo.svg").write_text(mark_svg())
    for name in ("favicon.svg", "mask-favicon.svg", "sl-mask-favicon.svg", "favicon-compiled.svg"):
        (PUBLIC / name).write_text(mark_svg())
    (PUBLIC / "favicon-compiling.svg").write_text(mark_svg(COLORS["compiling"]))
    (PUBLIC / "favicon-error.svg").write_text(mark_svg(COLORS["error"]))
    pngs = list((PUBLIC / "img/ol-brand").glob("*.png")) + list((PUBLIC / "img/overleaf-partner").glob("*.png"))
    pngs += [PUBLIC / n for n in ("apple-touch-icon.png", "favicon-16x16.png", "favicon-32x32.png", "sl-apple-touch-icon-precomposed.png", "sl-touch-icon-192x192.png")]
    for path in pngs:
        width, height = png_size(path)
        background = WHITE if width != height and "og_logo" in path.name else None
        path.write_bytes(png_bytes(width, height, background))
    for name in ("favicon.ico", "sl-favicon.ico"):
        (PUBLIC / name).write_bytes(ico_bytes())
    print(f"{len(pngs)} PNG-Dateien und alle SVG-Logos ersetzt")


if __name__ == "__main__":
    main()
