/**
 * A CSS token audit.
 *
 * The design system is only a system if its tokens hold together: every
 * `var(--x)` must be defined somewhere, every colour must exist in both
 * schemes, and the ramps must actually ramp. This reads the stylesheets as
 * text (no browser needed) so a typo in a token name fails here instead of
 * silently falling back to an inherited colour in one corner of the app.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), 'utf8');
const styles = read('styles.css');
const genomics = read('genomics.css');

function definedTokens(css: string): Set<string> {
  return new Set(Array.from(css.matchAll(/(--[\w-]+)\s*:/g), (match) => match[1]));
}

function usedTokens(css: string): Set<string> {
  return new Set(Array.from(css.matchAll(/var\((--[\w-]+)/g), (match) => match[1]));
}

function rootBlock(): string {
  return styles.match(/:root\s*\{([^}]*)\}/)![1];
}

function declarations(block: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
    found.set(match[1], match[2].trim());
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
    const colourTokens = [
      '--ground',
      '--paper',
      '--panel',
      '--panel-deep',
      '--ink',
      '--ink-soft',
      '--muted',
      '--line',
      '--line-strong',
      '--line-control',
      '--accent',
      '--accent-soft',
      '--accent-line',
      '--accent-deep',
      '--alert',
      '--alert-soft',
      '--alert-line',
      '--warn',
      '--warn-soft',
      '--warn-line',
      '--warn-deep',
      '--ok',
      '--ok-soft',
    ];
    for (const token of colourTokens) {
      expect(root.get(token), `${token} exists`).toMatch(
        /^light-dark\(\s*#[0-9a-f]{6}\s*,\s*#[0-9a-f]{6}\s*\)$/i,
      );
    }
  });

  it('has a strictly increasing type ramp', () => {
    const root = declarations(rootBlock());
    const ramp = ['--fs-2xs', '--fs-xs', '--fs-sm', '--fs-md', '--fs-lg', '--fs-xl'].map(
      (token) => parseFloat(root.get(token)!),
    );
    expect(ramp.every((value) => Number.isFinite(value))).toBe(true);
    for (let i = 1; i < ramp.length; i += 1) expect(ramp[i]).toBeGreaterThan(ramp[i - 1]);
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
