/**
 * Colours for the drawings.
 *
 * The SVG is painted from JavaScript, so it cannot inherit a CSS variable
 * directly. These values are read from the same tokens the stylesheet uses, at
 * call time, so a theme change moves the pedigree drawing with the rest of the
 * interface instead of leaving a sheet of white paper in a dark room.
 *
 * The tokens are `light-dark()` pairs: `getComputedStyle` on the root would
 * return the unresolved function text for a custom property, not a colour. A
 * throwaway probe element therefore sets `color: var(--token)` and reports the
 * *resolved* colour the browser computed for the current scheme.
 */
import { useEffect, useState } from 'react';

export interface ThemeColors {
  ink: string;
  inkSoft: string;
  paper: string;
  ground: string;
  line: string;
  grid: string;
  accent: string;
  accentSoft: string;
  alert: string;
  alertSoft: string;
  onAlert: string;
  warn: string;
  warnSoft: string;
  ok: string;
  okSoft: string;
  muted: string;
}

/**
 * The light theme, used before the tokens can be read and in tests.
 *
 * Each value mirrors its source token's light value (`resolveColors` below
 * names the source), so the fallback never disagrees with the stylesheet by
 * more than the probe's own read. Two keys have no token of their own:
 * `line` is drawn from `--ink-soft` and `grid` from `--line`, so their
 * fallbacks are those tokens' light values. contrast.test.ts locks every
 * key against styles.css.
 */
export const COLORS: ThemeColors = {
  ink: '#17261f',
  inkSoft: '#3a4c43',
  paper: '#fbfcf8',
  ground: '#e5eae4',
  line: '#3a4c43',
  grid: '#c9d2ca',
  accent: '#0d5f4c',
  accentSoft: '#d3e6e2',
  alert: '#a51b33',
  alertSoft: '#f4dfe2',
  onAlert: '#fbfcf8',
  warn: '#8a5a00',
  warnSoft: '#f3e8cf',
  ok: '#146b4f',
  okSoft: '#dcecd7',
  muted: '#526358',
};

/**
 * Read the tokens the stylesheet is currently using, resolved for the current
 * colour scheme. Each token is a colour, so one probe and the `color` property
 * is enough to ask the browser what it actually computed.
 */
export function resolveColors(): ThemeColors {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) {
    return COLORS;
  }
  const probe = document.createElement('span');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText =
    'position:absolute;left:-9999px;top:0;width:0;height:0;overflow:hidden;pointer-events:none;';
  document.body.appendChild(probe);
  try {
    // A missing token makes `var(--x)` invalid at computed-value time, and the
    // browser then resolves it to the inherited colour (the body's), not to
    // ''. So a non-empty value does not mean the token exists: the fallback is
    // read through a sentinel and recognised by its resolved colour.
    const SENTINEL = 'rgb(1, 2, 3)';
    const read = (token: string, fallback: string) => {
      probe.style.color = `var(${token}, ${SENTINEL})`;
      const value = getComputedStyle(probe).color.trim();
      const unresolved = value.replace(/\s+/g, '') === 'rgb(1,2,3)';
      return !value || unresolved ? fallback : value;
    };
    return {
      ink: read('--ink', COLORS.ink),
      inkSoft: read('--ink-soft', COLORS.inkSoft),
      paper: read('--paper', COLORS.paper),
      ground: read('--ground', COLORS.ground),
      // Descent lines are drawn as ink strokes, so they follow the text, not the
      // hairline colour a CSS border uses.
      line: read('--ink-soft', COLORS.line),
      grid: read('--line', COLORS.grid),
      accent: read('--accent', COLORS.accent),
      accentSoft: read('--accent-soft', COLORS.accentSoft),
      alert: read('--alert', COLORS.alert),
      alertSoft: read('--alert-soft', COLORS.alertSoft),
      onAlert: read('--on-alert', COLORS.onAlert),
      warn: read('--warn', COLORS.warn),
      warnSoft: read('--warn-soft', COLORS.warnSoft),
      ok: read('--ok', COLORS.ok),
      okSoft: read('--ok-soft', COLORS.okSoft),
      muted: read('--muted', COLORS.muted),
    };
  } finally {
    probe.remove();
  }
}

/** Keep the browser chrome's colour in step with the paper the app is using. */
export function syncThemeColor(): void {
  if (typeof document === 'undefined') return;
  const paper = resolveColors().paper;
  document
    .querySelectorAll('meta[name="theme-color"]')
    .forEach((meta) => meta.setAttribute('content', paper));
}

/** Colours that follow the operating system's setting or the user's choice. */
export function useThemeColors(): ThemeColors {
  const [colors, setColors] = useState<ThemeColors>(() => resolveColors());

  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setColors(resolveColors());
    update();
    query.addEventListener('change', update);
    // Print forces `color-scheme: light` (styles.css) without touching the
    // media query or any root attribute, so every light-dark() pair flips and
    // the drawing must re-resolve around the print; afterprint restores it.
    window.addEventListener('beforeprint', update);
    window.addEventListener('afterprint', update);
    // An explicit Light/Dark choice flips `data-theme` instead of the media
    // query, so the drawing has to watch the document as well as the OS.
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class', 'style'],
    });
    return () => {
      query.removeEventListener('change', update);
      window.removeEventListener('beforeprint', update);
      window.removeEventListener('afterprint', update);
      observer.disconnect();
    };
  }, []);

  return colors;
}
