import { at } from './at';
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatPercent, formatPercentCell } from './percent';

describe('formatPercent', () => {
  it('prints one decimal place by default', () => {
    expect(formatPercent(0.1234)).toBe('12.3%');
    expect(formatPercent(1)).toBe('100.0%');
    expect(formatPercent(0)).toBe('0.0%');
  });

  it('names a missing value, and lets the caller name it differently', () => {
    expect(formatPercent(null)).toBe('not available');
    expect(formatPercent(null, { nullText: 'n/a' })).toBe('n/a');
  });

  it('never prints a non-finite number as a percentage', () => {
    expect(formatPercent(Number.NaN)).toBe('not available');
    expect(formatPercent(Number.POSITIVE_INFINITY)).toBe('not available');
    expect(formatPercent(Number.NEGATIVE_INFINITY)).toBe('not available');
    expect(formatPercentCell(Number.NaN)).toBe('—');
  });

  it('prints a tiny positive probability as "<0.1%" rather than "0.0%"', () => {
    expect(formatPercent(0.0004)).toBe('<0.1%');
    // Exactly the rounding boundary is not below it.
    expect(formatPercent(0.0005)).toBe('0.1%');
  });

  it('keeps a probability just below one from reading as certain', () => {
    expect(formatPercent(0.9996)).toBe('>99.9%');
    expect(formatPercent(0.9995)).toBe('>99.9%');
    expect(formatPercent(0.99999, { digits: 2 })).toBe('>99.99%');
    expect(formatPercent(0.995, { digits: 0 })).toBe('>99%');
    // Just below the rounding boundary keeps the ordinary reading.
    expect(formatPercent(0.9994)).toBe('99.9%');
    // Exactly one is certain, and still reads as 100%.
    expect(formatPercent(1)).toBe('100.0%');
    expect(formatPercent(1, { digits: 0 })).toBe('100%');
  });

  it('keeps the plain rounded reading when indicateBelow is false', () => {
    expect(formatPercent(0.0004, { indicateBelow: false })).toBe('0.0%');
    expect(formatPercent(0, { indicateBelow: false })).toBe('0.0%');
    // A QC statistic reads 100% when it rounds there: it is a measurement.
    expect(formatPercent(0.9996, { indicateBelow: false })).toBe('100.0%');
  });

  it('scales the below-threshold label with the requested digits', () => {
    expect(formatPercent(0.000049, { digits: 2 })).toBe('<0.01%');
    expect(formatPercent(0.004, { digits: 0 })).toBe('<1%');
    expect(formatPercent(0.123, { digits: 0 })).toBe('12%');
    expect(formatPercent(0.123456, { digits: 2 })).toBe('12.35%');
  });

  it('trims a trailing zero only when asked', () => {
    expect(formatPercent(0.5, { trimZero: true })).toBe('50%');
    expect(formatPercent(0.123, { trimZero: true })).toBe('12.3%');
    expect(formatPercent(0.5)).toBe('50.0%');
  });
});

describe('formatPercentCell', () => {
  it('uses an em dash for a missing value', () => {
    expect(formatPercentCell(null)).toBe('—');
    expect(formatPercentCell(0.5)).toBe('50.0%');
    expect(formatPercentCell(0.0004)).toBe('<0.1%');
    expect(formatPercentCell(0.0004, { indicateBelow: false })).toBe('0.0%');
  });
});

/**
 * The Rust explanation formatter is checked against this exact grid, because
 * Rust's `{:.1}` rounds ties to even while `toFixed` rounds them away from zero
 * (0.25 → "0.2" vs "0.3"). Written here so the reference values come from the
 * real formatter, never from a hand-typed table.
 *
 * The grid itself is committed at `solver-core/tests/percent-grid.json` and
 * read by the Rust `pct` test. This test only generates it into a temporary
 * directory: rewriting a tracked file in another package dirties the tree and
 * fails on read-only checkouts. Regenerate the committed fixture deliberately
 * when either formatter changes, and keep `pct` in `inference.rs` in step.
 *
 * Like the fixture writer, this is a generator: its length assertion is not
 * coverage. The parity claim is only green when the Rust `pct` test reads the
 * committed grid and matches every entry.
 */
describe('the percentage parity grid', () => {
  it('generates every k/10000 result for the Rust formatter', () => {
    const grid = Array.from({ length: 10_001 }, (_, k) => {
      const value = k / 10_000;
      return { value, expected: formatPercent(value) };
    });
    const directory = mkdtempSync(join(tmpdir(), 'genped-percent-grid-'));
    try {
      const path = join(directory, 'percent-grid.json');
      writeFileSync(path, `${JSON.stringify(grid)}\n`);
      // The Rust side reads the same JSON shape; prove it round-trips.
      expect(JSON.parse(readFileSync(path, 'utf8'))).toHaveLength(10_001);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    // A tie is the case the formatters disagree on: 1/8 is exactly 0.125,
    // which is a tie at one decimal after scaling to 12.5%.
    expect(formatPercent(0.125)).toBe('12.5%');
    expect(at(grid, 1250).expected).toBe('12.5%');
    expect(grid).toHaveLength(10_001);
  });
});
