import { describe, expect, it } from 'vitest';
import { formatProbability, formatProbabilityInput } from './probability';

describe('probability formatting', () => {
  it('formats ordinary percentages with at most two decimals', () => {
    expect(formatProbability(0)).toBe('0%');
    expect(formatProbability(0.9)).toBe('90%');
    expect(formatProbability(0.003)).toBe('0.3%');
    expect(formatProbability(0.5)).toBe('50%');
  });

  it('does not round a probability below one up to a full 100%', () => {
    expect(formatProbability(0.99995)).toBe('>99.99%');
    expect(formatProbability(0.99999)).toBe('>99.99%');
    expect(formatProbability(1)).toBe('100%');
  });

  it('does not round small genetic rates away to zero', () => {
    expect(formatProbability(1e-4)).toBe('0.01%');
    expect(formatProbability(1e-5)).toBe('1.0×10⁻³%');
    expect(formatProbability(1e-6)).toBe('1.0×10⁻⁴%');
    expect(formatProbability(5e-4)).toBe('0.05%');
  });

  it('handles missing values and produces compact input strings', () => {
    expect(formatProbability(null)).toBe('—');
    expect(formatProbability(Number.NaN)).toBe('—');
    expect(formatProbabilityInput(0)).toBe('0');
    expect(formatProbabilityInput(0.25)).toBe('0.25');
    expect(formatProbabilityInput(1e-5)).toBe('1e-5');
  });
});
