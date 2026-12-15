import { describe, expect, it } from 'vitest';
import type { ModeStatus } from '../types/genetics';
import { modeStatusLabel, modeStatusMeaning, modeStatusSummary } from './modeStatus';

const ALL: ModeStatus[] = [
  'Compatible',
  'RuledOut',
  'PossibleWithIncompletePenetranceOrDeNovo',
  'TooComplex',
];

describe('mode status wording', () => {
  it('names every status, and never calls TooComplex conditional', () => {
    expect(ALL.map(modeStatusLabel)).toEqual([
      'Compatible',
      'Ruled out',
      'Conditional',
      'Too complex',
    ]);
    expect(modeStatusSummary('TooComplex')).toBe('too complex to evaluate');
    expect(modeStatusSummary('TooComplex')).not.toBe(modeStatusSummary('PossibleWithIncompletePenetranceOrDeNovo'));
  });

  it('explains each verdict without printing the raw enum', () => {
    for (const status of ALL) {
      expect(modeStatusMeaning(status)).not.toContain(status);
      expect(modeStatusMeaning(status).length).toBeGreaterThan(10);
    }
  });

  it('has a summary for an unscreened model', () => {
    expect(modeStatusSummary(undefined)).toBe('not screened');
  });
});
