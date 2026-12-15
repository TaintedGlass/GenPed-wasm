/**
 * The contrast of the tokens, read from the stylesheet itself.
 *
 * A colour token is a promise: `--line-control` is documented as the boundary
 * of an interactive control, and WCAG 1.4.11 asks such a boundary for 3:1
 * against the surface behind it. Checking the promise in a test means a later
 * palette tweak cannot quietly lower it.
 *
 * Every colour token is a `light-dark()` pair, so the check runs once per
 * scheme: a value that only clears the bar in the light theme still fails.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COLORS } from '../theme';

const stylesheet = readFileSync(
  fileURLToPath(new URL('../styles.css', import.meta.url)),
  'utf8',
);

interface Pair {
  light: string;
  dark: string;
}

function tokens(block: string): Map<string, Pair> {
  const found = new Map<string, Pair>();
  for (const match of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
    const value = match[2];
    const pair = value.match(
      /light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)/,
    );
    if (pair) found.set(match[1], { light: pair[1], dark: pair[2] });
    else if (/^#[0-9a-fA-F]{6}$/.test(value.trim())) {
      found.set(match[1], { light: value.trim(), dark: value.trim() });
    }
  }
  return found;
}

function luminance(hex: string): number {
  const value = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

/**
 * theme.ts hand-mirrors the tokens for the SVG drawing, which cannot inherit
 * a CSS variable. resolveColors names each key's source token (line ←
 * --ink-soft, grid ← --line); the fallback constant must carry the light
 * value of that source, or the first paint and the tests draw a palette the
 * stylesheet never had.
 */
const COLOR_SOURCES = {
  ink: '--ink',
  inkSoft: '--ink-soft',
  paper: '--paper',
  ground: '--ground',
  line: '--ink-soft',
  grid: '--line',
  accent: '--accent',
  accentSoft: '--accent-soft',
  alert: '--alert',
  alertSoft: '--alert-soft',
  onAlert: '--on-alert',
  warn: '--warn',
  warnSoft: '--warn-soft',
  ok: '--ok',
  okSoft: '--ok-soft',
  muted: '--muted',
} as const;

describe('theme fallback colours', () => {
  it('mirror the light value of their source token in :root', () => {
    const palette = tokens(stylesheet.match(/:root\s*\{([^}]*)\}/)![1]);

    for (const [key, token] of Object.entries(COLOR_SOURCES)) {
      const source = palette.get(token);
      expect(source, `${key} reads ${token}`).toBeDefined();
      expect(COLORS[key as keyof typeof COLORS], `${key} mirrors ${token} light`).toBe(
        source!.light.toLowerCase(),
      );
    }
  });
});

describe('control-boundary contrast', () => {
  it('clears 3:1 on paper and panel in both themes', () => {
    const palette = tokens(stylesheet.match(/:root\s*\{([^}]*)\}/)![1]);

    for (const theme of ['light', 'dark'] as const) {
      const control = palette.get('--line-control');
      expect(control, `${theme} defines --line-control`).toBeDefined();
      for (const surface of ['--paper', '--panel']) {
        const background = palette.get(surface);
        expect(background, `${theme} defines ${surface}`).toBeDefined();
        expect(
          contrast(control![theme], background![theme]),
          `${theme} --line-control on ${surface}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });
});
