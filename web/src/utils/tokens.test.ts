/**
 * A CSS token audit.
 *
 * The design system is only a system if its tokens hold together: every
 * `var(--x)` must be defined somewhere, every colour must exist in both
 * schemes, and the ramps must actually ramp. This reads the stylesheets as
 * text (no browser needed) so a typo in a token name fails here instead of
 * silently falling back to an inherited colour in one corner of the app.
 */
import { at } from './at';
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const readDir = (url: URL): string =>
  readdirSync(fileURLToPath(url), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.css'))
    .map((entry) => readFileSync(join(fileURLToPath(url), entry.name), 'utf8'))
    .join('\n');

const styles = readDir(new URL('../styles/', import.meta.url));
const genomics = readDir(new URL('../styles/genomics/', import.meta.url));
const tokenSheet = readFileSync(
  fileURLToPath(new URL('../styles/tokens.css', import.meta.url)),
  'utf8',
);

function definedTokens(css: string): Set<string> {
  return new Set(Array.from(css.matchAll(/(--[\w-]+)\s*:/g), (match) => at(match, 1)));
}

function usedTokens(css: string): Set<string> {
  return new Set(Array.from(css.matchAll(/var\((--[\w-]+)/g), (match) => at(match, 1)));
}

function rootBlock(): string {
  const block = /:root\s*\{([^}]*)\}/.exec(tokenSheet);
  if (!block) throw new Error('stylesheet has no :root block');
  return at(block, 1);
}

function declarations(block: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
    found.set(at(match, 1), at(match, 2).trim());
  }
  return found;
}

describe('CSS tokens', () => {
  it('defines every custom property that is used', () => {
    const defined = definedTokens(styles);
    const missing = [...usedTokens(styles), ...usedTokens(genomics)].filter(
      (token) => !defined.has(token),
    );
    expect(missing.sort()).toEqual([]);
  });

  it('keeps every colour token as a light/dark pair', () => {
    const root = declarations(rootBlock());
    // Derived from :root, never a hand-kept list: every token whose value is a
    // literal colour expression is audited, so a new colour token is covered
    // the moment it is added and a light-dark() pair that regresses to a
    // single hex fails instead of silently dropping out of the list.
    const colourTokens = [...root].filter(([, value]) =>
      /^(?:light-dark\(|#|rgba?\(|hsla?\(|(?:ok)?lab\(|(?:ok)?lch\()/i.test(value.trim()),
    );
    expect(colourTokens.map(([token]) => token)).toContain('--paper');
    for (const [token, value] of colourTokens) {
      expect(value, `${token} is a light/dark pair`).toMatch(
        /^light-dark\(\s*#[0-9a-f]{6}\s*,\s*#[0-9a-f]{6}\s*\)$/i,
      );
    }
  });

  it('has a strictly increasing type ramp', () => {
    const root = declarations(rootBlock());
    const ramp = ['--fs-2xs', '--fs-xs', '--fs-sm', '--fs-md', '--fs-lg', '--fs-xl'].map(
      (token) => {
        const value = root.get(token);
        if (value === undefined) throw new Error(`${token} is not declared`);
        return parseFloat(value);
      },
    );
    expect(ramp.every((value) => Number.isFinite(value))).toBe(true);
    for (let i = 1; i < ramp.length; i += 1) expect(at(ramp, i)).toBeGreaterThan(at(ramp, i - 1));
  });

  it('has a 4px spacing scale and the documented z-index steps', () => {
    const root = declarations(rootBlock());
    for (const step of [1, 2, 3, 4, 5, 6, 8]) {
      expect(root.get(`--sp-${step}`), `--sp-${step}`).toBe(`${step * 4}px`);
    }
    for (const token of [
      '--z-table-head',
      '--z-panel-head',
      '--z-rail-head',
      '--z-canvas',
      '--z-canvas-prompt',
      '--z-topbar',
      '--z-menu',
      '--z-popover',
      '--z-toast',
      '--z-context',
      '--z-modal',
    ]) {
      expect(root.get(token), token).toMatch(/^\d+$/);
    }
  });

  it('uses rem for text sizes so text-only scaling reaches the UI', () => {
    const offenders = [
      ...styles.matchAll(/font-size:\s*[^;]*\dpx/g),
      ...genomics.matchAll(/font-size:\s*[^;]*\dpx/g),
      ...styles.matchAll(/--fs-[\w-]+:\s*\d+(?:\.\d+)?px/g),
    ].map((match) => match[0].trim());
    expect(offenders).toEqual([]);
  });
});
