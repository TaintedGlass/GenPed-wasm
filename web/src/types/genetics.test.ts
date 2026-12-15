import { describe, expect, it } from 'vitest';
import { topGenotype, type GenotypeProbability } from './genetics';

const genotype = (label: string, prob: number): GenotypeProbability => ({
  genotype: label,
  label,
  prob,
  atRisk: false,
  carrier: false,
});

describe('topGenotype', () => {
  it('picks the largest posterior, not the first one listed', () => {
    const posteriors = [genotype('A/A', 0.004), genotype('A/G', 0.9), genotype('G/G', 0.096)];
    expect(topGenotype(posteriors)?.label).toBe('A/G');
  });

  it('reports nothing when every genotype is impossible', () => {
    expect(topGenotype([genotype('A/A', 0), genotype('A/G', 0)])).toBeNull();
  });

  it('reports nothing when the best genotype is below the printed floor', () => {
    expect(topGenotype([genotype('A/A', 0.0004)])).toBeNull();
  });

  it('handles an empty posterior list', () => {
    expect(topGenotype([])).toBeNull();
  });
});
