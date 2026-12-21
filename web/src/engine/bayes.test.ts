/**
 * Bayes factors over the solver's per-model likelihoods.
 *
 * The point of these tests: the best model is always 0, an impossible model is
 * `null` rather than `-Infinity`, and the wording never states more than the
 * magnitude supports.
 */
import { at } from '../utils/at';
import { describe, expect, it } from 'vitest';
import {
  bayesSpread,
  describeBayesFactor,
  formatLog10BF,
  isTied,
  log10BayesFactors,
} from './bayes';

const entries = (...values: [string, number][]) =>
  values.map(([mode, logLikelihood]) => ({ mode: mode as never, logLikelihood }));

describe('log10BayesFactors', () => {
  it('puts the best model at zero and expresses the rest in decades', () => {
    const result = log10BayesFactors(entries(['A', -2], ['B', -5], ['C', -2 - Math.LN10 * 2]));
    expect(at(result, 0).log10BF).toBeCloseTo(0, 12);
    expect(at(result, 1).log10BF).toBeCloseTo(-3 / Math.LN10, 12);
    expect(at(result, 2).log10BF).toBeCloseTo(-2, 12);
  });

  it('reports null for a model the data rule out', () => {
    const result = log10BayesFactors(entries(['A', 0], ['B', Number.NEGATIVE_INFINITY]));
    expect(at(result, 0).log10BF).toBe(0);
    expect(at(result, 1).log10BF).toBeNull();
  });

  it('reports null for every model when none is possible', () => {
    const result = log10BayesFactors(
      entries(['A', Number.NEGATIVE_INFINITY], ['B', Number.NEGATIVE_INFINITY]),
    );
    expect(result.map((entry) => entry.log10BF)).toEqual([null, null]);
  });

  it('survives an empty model list', () => {
    expect(log10BayesFactors([])).toEqual([]);
  });

  it('keeps the raw likelihood alongside the factor, so nothing is lost', () => {
    const result = log10BayesFactors(entries(['A', -7]));
    expect(at(result, 0).logLikelihood).toBe(-7);
    expect(at(result, 0).mode).toBe('A');
  });
});

describe('isTied', () => {
  const entry = (mode: string, log10BF: number | null) => ({
    mode: mode as never,
    logLikelihood: 0,
    log10BF,
  });

  it('calls a spread inside the printed precision tied', () => {
    expect(isTied([entry('AD', 0), entry('AR', -0.02)], 6)).toBe(true);
    expect(bayesSpread([entry('AD', 0), entry('AR', -0.02)], 6)).toBeCloseTo(0.02, 6);
  });

  it('does not call a real gap tied', () => {
    expect(isTied([entry('AD', 0), entry('AR', -3.3)], 6)).toBe(false);
  });

  it('counts a ruled-out model as the full span', () => {
    expect(isTied([entry('AD', 0), entry('Y', null)], 6)).toBe(false);
    expect(bayesSpread([entry('AD', 0), entry('Y', null)], 6)).toBe(6);
  });

  it('caps a gap wider than the chart axis', () => {
    // The axis says "0 to 6+", so the number behind it stops at 6.
    expect(bayesSpread([entry('AD', 0), entry('AR', -12)], 6)).toBe(6);
    expect(bayesSpread([entry('AD', 0), entry('AR', -3.5)], 6)).toBe(3.5);
  });
});

describe('formatLog10BF', () => {
  it('prints a tie as zero, never as negative zero', () => {
    expect(formatLog10BF(-0.0004)).toBe('0.00');
    expect(formatLog10BF(0)).toBe('0.00');
    expect(formatLog10BF(-1.99)).toBe('-1.99');
  });

  it('says a ruled-out model is ruled out rather than printing a number', () => {
    expect(formatLog10BF(null)).toBe('ruled out');
  });
});

describe('describeBayesFactor', () => {
  it('never claims certainty', () => {
    expect(describeBayesFactor(0)).toContain('best supported');
    expect(describeBayesFactor(-0.2)).toContain('barely');
    expect(describeBayesFactor(-0.7)).toContain('moderately');
    expect(describeBayesFactor(-1.5)).toContain('strongly');
    expect(describeBayesFactor(-6)).toContain('strongly');
    expect(describeBayesFactor(-6)).not.toContain('decisively');
    expect(describeBayesFactor(null)).toContain('impossible');
  });
});
