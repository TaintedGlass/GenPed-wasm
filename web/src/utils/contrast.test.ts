/**
 * The contrast of the tokens, read from the stylesheet itself.
 *
 * A colour token is a promise: `--line-control` is documented as the boundary
 * of an interactive control, and WCAG 1.4.11 asks such a boundary for 3:1
 * against the surface behind it. Text pairs make a stronger promise - 4.5:1 -
 * and every `color`/`background` pair the stylesheets actually combine is
 * checked, not a hand-kept sample. Checking the promise in a test means a
 * later palette tweak cannot quietly lower it.
 *
 * Every colour token is a `light-dark()` pair, so the checks run once per
 * scheme: a value that only clears the bar in the light theme still fails.
 */
import { at } from './at';
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COLORS, type ThemeColors } from '../theme';

const readDir = (url: URL): string =>
  readdirSync(fileURLToPath(url), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.css'))
    .map((entry) => readFileSync(join(fileURLToPath(url), entry.name), 'utf8'))
    .join('\n');

const stylesheet = readDir(new URL('../styles/', import.meta.url));
const genomics = readDir(new URL('../styles/genomics/', import.meta.url));
const tokenSheet = readFileSync(
  fileURLToPath(new URL('../styles/tokens.css', import.meta.url)),
  'utf8',
);

interface Pair {
  light: string;
  dark: string;
}

/** Narrow a lookup the test has just asserted is present. */
function defined<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`Expected ${what} to be defined`);
  return value;
}

/** The `:root` custom properties of the stylesheet under test. */
function rootTokens(): Map<string, Pair> {
  const block = /:root\s*\{([^}]*)\}/.exec(tokenSheet);
  if (!block) throw new Error('stylesheet has no :root block');
  return tokens(at(block, 1));
}

function tokens(block: string): Map<string, Pair> {
  const found = new Map<string, Pair>();
  for (const match of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
    const value = at(match, 2);
    const pair = value.match(
      /light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)/,
    );
    if (pair) found.set(at(match, 1), { light: at(pair, 1), dark: at(pair, 2) });
    else if (/^#[0-9a-fA-F]{6}$/.test(value.trim())) {
      found.set(at(match, 1), { light: value.trim(), dark: value.trim() });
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
  return 0.2126 * at(linear, 0) + 0.7152 * at(linear, 1) + 0.0722 * at(linear, 2);
}

function contrast(a: string, b: string): number {
  const sorted = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (at(sorted, 0) + 0.05) / (at(sorted, 1) + 0.05);
}

/**
 * theme.ts hand-mirrors the tokens for the SVG drawing, which cannot inherit
 * a CSS variable. resolveColors names each key's source token (line ←
 * --ink-soft, grid ← --line); the fallback constant must carry the light
 * value of that source, or the first paint and the tests draw a palette the
 * stylesheet never had.
 *
 * The `satisfies` makes a new ThemeColors key a compile error here, and the
 * runtime check below closes the other direction: an entry that no longer
 * belongs to ThemeColors is rejected too.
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
} as const satisfies Record<keyof ThemeColors, string>;

describe('theme fallback colours', () => {
  it('mirror the light value of their source token in :root', () => {
    const palette = rootTokens();

    // COLOR_SOURCES is the ThemeColors key set, asserted at runtime because
    // an interface is erased: COLORS is typed as the full ThemeColors, so a
    // key in one and not the other means the mirror list drifted.
    expect(Object.keys(COLOR_SOURCES).sort()).toEqual(Object.keys(COLORS).sort());

    for (const [key, token] of Object.entries(COLOR_SOURCES)) {
      const source = palette.get(token);
      expect(source, `${key} reads ${token}`).toBeDefined();
      expect(COLORS[key as keyof typeof COLORS], `${key} mirrors ${token} light`).toBe(
        defined(source, token).light.toLowerCase(),
      );
    }
  });
});

interface Rule {
  selector: string;
  color?: string;
  background?: string;
}

/**
 * Every declaration block of both stylesheets, as selector plus the colour
 * tokens it sets for text and background. Read as text: the point is to audit
 * the pairings a reader can see in the source, not to render the app.
 */
function rules(css: string): Rule[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const found: Rule[] = [];
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = at(match, 1).trim().replace(/\s+/g, ' ');
    const block = at(match, 2);
    const color = block.match(/(?:^|[;\s])color:\s*var\((--[\w-]+)\)/);
    const background = block.match(/background(?:-color)?:\s*var\((--[\w-]+)\)/);
    found.push({ selector, color: color?.[1], background: background?.[1] });
  }
  return found;
}

/** `ancestor` names an element that can contain `selector` (a prefix, whole). */
function isAncestor(ancestor: string, selector: string): boolean {
  return (
    selector.length > ancestor.length &&
    selector.startsWith(ancestor) &&
    /[\s.>+~:#[]/.test(selector.charAt(ancestor.length))
  );
}

/**
 * The (text, surface) pairs the stylesheets actually combine, derived from the
 * CSS instead of listed by hand: a block that sets both is one pair, and a
 * block that only sets text takes the nearest ancestor block that sets a
 * background. A new rule is covered without touching this test, and a pair
 * whose surface cannot be known from the text alone is not guessed at.
 */
function usedPairs(): Array<[string, string]> {
  const all = [...rules(stylesheet), ...rules(genomics)];
  const pairs = new Set<string>();
  for (const rule of all) {
    if (!rule.color) continue;
    let surface = rule.background;
    if (!surface) {
      const selectors = rule.selector.split(',').map((part) => part.trim());
      let nearest: Rule | undefined;
      for (const candidate of all) {
        if (!candidate.background) continue;
        const names = candidate.selector.split(',').map((part) => part.trim());
        const contains = selectors.some((sel) => names.some((name) => isAncestor(name, sel)));
        if (contains && (!nearest || candidate.selector.length > nearest.selector.length)) {
          nearest = candidate;
        }
      }
      surface = nearest?.background;
    }
    if (surface && surface !== rule.color) pairs.add(`${rule.color} ${surface}`);
  }
  return [...pairs].sort().map((pair) => pair.split(' ') as [string, string]);
}

describe('control-boundary contrast', () => {
  it('clears 3:1 on paper and panel in both themes', () => {
    const palette = rootTokens();

    for (const theme of ['light', 'dark'] as const) {
      const control = palette.get('--line-control');
      expect(control, `${theme} defines --line-control`).toBeDefined();
      for (const surface of ['--paper', '--panel']) {
        const background = palette.get(surface);
        expect(background, `${theme} defines ${surface}`).toBeDefined();
        expect(
          contrast(defined(control, '--line-control')[theme], defined(background, surface)[theme]),
          `${theme} --line-control on ${surface}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });
});

describe('text contrast', () => {
  it('clears 4.5:1 for every text/surface pair the stylesheets use', () => {
    const palette = rootTokens();
    const pairs = usedPairs();
    expect(pairs.length).toBeGreaterThan(0);

    for (const [text, surface] of pairs) {
      const ink = palette.get(text);
      const behind = palette.get(surface);
      expect(ink, `${text} is a colour token`).toBeDefined();
      expect(behind, `${surface} is a colour token`).toBeDefined();
      for (const theme of ['light', 'dark'] as const) {
        expect(
          contrast(defined(ink, text)[theme], defined(behind, surface)[theme]),
          `${theme} ${text} on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
