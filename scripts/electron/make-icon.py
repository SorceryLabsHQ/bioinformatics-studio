#!/usr/bin/env python3
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Prepare the app-icon SVG from the b_icon artwork.

The b_icon_*.svg files are glyph strips: the logo mark lives inside the
declared viewBox and a wordmark sits just under it. This script:

  1. keeps only the subpaths fully inside the viewBox's top ~93% — the
     neighbouring glyphs and the wordmark drop out entirely
  2. square-pads the viewBox around the surviving artwork's bbox
     (~70% artwork / tile ratio)
  3. injects a cream tile backdrop — squircle for macOS (superellipse
     n=4.7, matching the dock tile shape), plain roundrect elsewhere
  4. forces a 1024x1024 viewport with preserveAspectRatio so resizes
     scale instead of cropping

Usage: make-icon.py <src.svg> <out.svg> [--tile squircle|roundrect]
"""

import math
import re
import sys


def main() -> int:
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    src_path, out_path = sys.argv[1], sys.argv[2]
    tile = "squircle"
    if "--tile" in sys.argv:
        tile = sys.argv[sys.argv.index("--tile") + 1]
    if tile not in ("squircle", "roundrect"):
        print(f"unknown --tile {tile!r} (squircle|roundrect)", file=sys.stderr)
        return 2

    src = open(src_path).read()
    m = re.search(r'viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"', src)

    if m:
        vx, vy, vw, vh = map(float, m.groups())
        cut = vy + 0.93 * vh

        def keep_paths(pm):
            keep = []
            for s in [x for x in re.split(r'(?=M)', pm.group(1)) if x.strip()]:
                nums = [float(n) for n in re.findall(r'-?\d+\.?\d*', s)]
                xs, ys = nums[0::2], nums[1::2]
                if not xs:
                    continue
                if (max(ys) <= cut and min(xs) >= vx - 15
                        and max(xs) <= vx + vw + 15):
                    keep.append(s)
            return '<path d="' + ''.join(keep) + '"'

        src = re.sub(r'<path d="([^"]+)"', keep_paths, src)

        # artwork bbox over what survived → square-pad the viewBox around it
        xs_all, ys_all = [], []
        for p in re.findall(r'<path d="([^"]+)"', src):
            nums = [float(n) for n in re.findall(r'-?\d+\.?\d*', p)]
            xs_all += nums[0::2]
            ys_all += nums[1::2]
        if xs_all:
            ax0, ax1 = min(xs_all), max(xs_all)
            ay0, ay1 = min(ys_all), max(ys_all)
            cx, cy = (ax0 + ax1) / 2, (ay0 + ay1) / 2
            side = max(ax1 - ax0, ay1 - ay0) * 1.42   # artwork ~70% of tile
            ox, oy = cx - side / 2, cy - side / 2
            src = src.replace(m.group(0),
                              f'viewBox="{ox:g} {oy:g} {side:g} {side:g}"', 1)
            if tile == "squircle":
                # macOS squircle tile — superellipse n=4.7, not a roundrect
                a = side / 2
                e = 2.0 / 4.7
                pts = []
                for i in range(96):
                    t = 2 * math.pi * i / 96
                    c, s_ = math.cos(t), math.sin(t)
                    pts.append((a * math.copysign(abs(c) ** e, c),
                                a * math.copysign(abs(s_) ** e, s_)))
                d = 'M' + 'L'.join(f'{cx + px:.2f} {cy + py:.2f}'
                                   for px, py in pts) + 'Z'
            else:
                r = side * 0.22
                d = (f'M{ox + r:.2f} {oy:.2f} h{side - 2 * r:.2f}'
                     f' a{r:.2f} {r:.2f} 0 0 1 {r:.2f} {r:.2f}'
                     f' v{side - 2 * r:.2f} a{r:.2f} {r:.2f} 0 0 1 {-r:.2f} {r:.2f}'
                     f' h{-side + 2 * r:.2f} a{r:.2f} {r:.2f} 0 0 1 {-r:.2f} {-r:.2f}'
                     f' v{-side + 2 * r:.2f} a{r:.2f} {r:.2f} 0 0 1 {r:.2f} {-r:.2f}Z')
            i = src.index("<svg")
            j = src.index(">", i)
            src = src[:j + 1] + f'<path d="{d}" fill="#f4f0e6"/>' + src[j + 1:]
    else:
        # No viewBox → user units are px; without one the resized viewport
        # crops instead of scaling. Synthesize it from width/height.
        dim = re.search(r'<svg[^>]*width="([\d.]+)"[^>]*height="([\d.]+)"', src)
        if dim:
            w, h = map(float, dim.groups())
            src = re.sub(r'<svg', f'<svg viewBox="0 0 {w:g} {h:g}"', src, count=1)

    src = re.sub(r'width="[\d.]+" height="[\d.]+"',
                 'width="1024" height="1024" preserveAspectRatio="xMidYMid meet"',
                 src, count=1)
    open(out_path, "w").write(src)
    return 0


if __name__ == "__main__":
    sys.exit(main())
