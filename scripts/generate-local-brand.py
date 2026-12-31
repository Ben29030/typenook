#!/usr/bin/env python3
"""Zeichnet das Logo der lokalen Version nach local/client/marke/.

Ein Absatzzeichen, dessen Bogen aus drei Textzeilen besteht. Unter 32 Pixeln gilt die Fassung ohne Zeilen.
Aufruf aus dem Repository-Wurzelverzeichnis, ohne Zusatzabhängigkeiten.
"""
import math
import pathlib
import struct
import zlib

OUT = pathlib.Path("local/client/marke")
BLUE, WHITE, GREY = "#1d5bbf", "#ffffff", "#8b929d"
# Zustände des Browser-Symbols beim Übersetzen
STATES = {"favicon.svg": BLUE, "favicon-compiling.svg": "#7f5300", "favicon-compiled.svg": "#1f6d43", "favicon-error.svg": "#b3261e"}

# Raster 48 x 48. Bogen: Mittelpunkt und Radius, danach die Zeilen als (oben, unten).
CX, CY, R = 21.5, 16.5, 11.5
LINES = [(5, 11), (13.5, 19.5), (22, 28)]
BOWL_RIGHT, STEM, STEM_2, STEM_WIDTH, BOTTOM = 24, 26.5, 34, 4.5, 43


def edge(y):
    return CX - math.sqrt(max(R * R - (y - CY) ** 2, 0))


def number(value):
    return f"{value:.2f}".rstrip("0").rstrip(".")


def lined():
    rows = "".join(
        f"M{number(edge(a))} {number(a)}A{R} {R} 0 0 0 {number(edge(b))} {number(b)}H{BOWL_RIGHT}V{number(a)}Z" for a, b in LINES
    )
    # Die Fuge zwischen Bogen und Stamm gehört zum Zeichen, oben verbindet ein Balken beide Stämme.
    return rows + f"M{STEM} 5H{STEM_2 + STEM_WIDTH + 1.5}V9.5H{STEM_2 + STEM_WIDTH}V{BOTTOM}H{STEM_2}V9.5H{STEM + STEM_WIDTH}V{BOTTOM}H{STEM}Z"


def solid():
    return (
        f"M{CX} 5H{STEM_2 + STEM_WIDTH + 1.5}V9.5H{STEM_2 + STEM_WIDTH}V{BOTTOM}H{STEM_2}V9.5H{STEM + STEM_WIDTH}V{BOTTOM}H{STEM}"
        f"V28H{CX}A{R} {R} 0 0 1 {CX} 5Z"
    )


def svg(body):
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">{body}</svg>\n'


def tile(path, color, scale):
    # Schwerpunkt des Zeichens: x 25, y 24
    return svg(f'<rect width="48" height="48" rx="10" fill="{color}"/><path transform="translate({number(24 - 25 * scale)} {number(24 - 24 * scale)}) scale({scale})" fill="{WHITE}" d="{path}"/>')


def inside(x, y):
    """Liegt der Punkt im Zeichen mit Zeilen?"""
    if 5 <= y <= BOTTOM and (STEM <= x <= STEM + STEM_WIDTH or STEM_2 <= x <= STEM_2 + STEM_WIDTH):
        return True
    if 5 <= y <= 9.5 and STEM <= x <= STEM_2 + STEM_WIDTH + 1.5:
        return True
    return any(a <= y <= b for a, b in LINES) and edge(y) <= x <= BOWL_RIGHT


def png(size, scale=0.74, samples=4):
    """App-Symbol ohne runde Ecken, die schneidet das Betriebssystem zu."""
    blue = [int(BLUE[i : i + 2], 16) for i in (1, 3, 5)]
    rows = []
    for py in range(size):
        row = bytearray([0])
        for px in range(size):
            hits = 0
            for sy in range(samples):
                for sx in range(samples):
                    x = (px + (sx + 0.5) / samples) / size * 48
                    y = (py + (sy + 0.5) / samples) / size * 48
                    hits += inside((x - 24) / scale + 25, (y - 24) / scale + 24)
            share = hits / samples**2
            row += bytes(round(c + (255 - c) * share) for c in blue)
        rows.append(bytes(row))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(b"".join(rows), 9)) + chunk(b"IEND", b"")


OUT.mkdir(parents=True, exist_ok=True)
for name, color in STATES.items():
    (OUT / name).write_text(tile(solid(), color, 0.84))
(OUT / "symbol.svg").write_text(tile(lined(), BLUE, 0.74))
(OUT / "zeichen-grau.svg").write_text(svg(f'<path fill="{GREY}" d="{lined()}"/>'))  # leere Flächen im Editor
for size in (180, 512):
    (OUT / f"symbol-{size}.png").write_bytes(png(size))
print(f"Logo liegt in {OUT}")
