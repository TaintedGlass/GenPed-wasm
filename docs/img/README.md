# Documentation images

Both images are referenced from the root README.

- `workbench.png` — the workbench screenshot: the "Consanguinity plus a de novo allele" teaching case with the Models rail open. Retake it from the running app.
- `conflict-attribution.gif` — the hero animation: the model matrix, focusing a ruled-out model so the conflict ring appears, then its conflict call.

## Regenerate the gif

The gif is three captured keyframes assembled by two scripts. Run both from `web/`:

```bash
bun scripts/gif.mjs http://127.0.0.1:5173/   # records docs/img/frames/*.png
python3 scripts/make-gif.py                   # assembles docs/img/conflict-attribution.gif
```

`gif.mjs` drives a headless Chrome over the DevTools protocol (set `CHROME_PATH` if Chrome is not on a standard path) and needs the dev server or a preview server running. `make-gif.py` needs Pillow. The frames in `docs/img/frames/` are intermediate and gitignored; only the `.gif` is committed.
