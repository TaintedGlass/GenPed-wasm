#!/usr/bin/env python3
"""Assemble the frames bun scripts/gif.mjs captured into the README GIF.

Usage (from web/):
  python3 scripts/make-gif.py [frames-dir] [out.gif]
"""
import glob
import sys
from PIL import Image

frames_dir = sys.argv[1] if len(sys.argv) > 1 else '../docs/img/frames'
out = sys.argv[2] if len(sys.argv) > 2 else '../docs/img/conflict-attribution.gif'
files = sorted(glob.glob(f'{frames_dir}/*.png'))
if not files:
    raise SystemExit(f'no frames in {frames_dir}: run bun scripts/gif.mjs first')
images = [Image.open(f).convert('RGB') for f in files]
# hold the last frame longer: it is the one carrying the explanation text
durations = [1500] * (len(images) - 1) + [2600]
width = 998
images = [im.resize((width, round(im.height * width / im.width)), Image.LANCZOS) for im in images]
images[0].save(out, save_all=True, append_images=images[1:], duration=durations, loop=0, optimize=True)
print(f'{out}: {len(images)} frames')
