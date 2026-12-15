import { describe, expect, it } from 'vitest';
import { HAPLOTYPE_MODE_ADVANCED, offersHaplotypeGrouping } from './advancedFlags';

describe('offersHaplotypeGrouping', () => {
  it('never offers a group for fewer than two markers', () => {
    expect(offersHaplotypeGrouping(0, true)).toBe(false);
    expect(offersHaplotypeGrouping(1, true)).toBe(false);
    expect(offersHaplotypeGrouping(0)).toBe(false);
    expect(offersHaplotypeGrouping(1)).toBe(false);
  });

  it('requires both the flag and at least two markers', () => {
    expect(offersHaplotypeGrouping(2, true)).toBe(true);
    expect(offersHaplotypeGrouping(5, true)).toBe(true);
    expect(offersHaplotypeGrouping(5, false)).toBe(false);
    // The shipped flag gates the whole Advanced block.
    expect(offersHaplotypeGrouping(5)).toBe(HAPLOTYPE_MODE_ADVANCED);
  });
});
