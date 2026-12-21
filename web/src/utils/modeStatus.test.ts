import { describe, expect, it } from 'vitest';
import { modeFactsFromStatus, modeStatusOf } from './modeStatus';

describe('modeStatusOf', () => {
  it('derives the verdict from the feasibility facts', () => {
    expect(modeStatusOf({ tooComplex: true, strictFeasible: false, currentFeasible: false })).toBe(
      'TooComplex',
    );
    expect(modeStatusOf({ tooComplex: false, strictFeasible: false, currentFeasible: false })).toBe(
      'RuledOut',
    );
    expect(modeStatusOf({ tooComplex: false, strictFeasible: true, currentFeasible: true })).toBe(
      'Compatible',
    );
    expect(modeStatusOf({ tooComplex: false, strictFeasible: false, currentFeasible: true })).toBe(
      'PossibleWithIncompletePenetranceOrDeNovo',
    );
  });

  it('never calls a model compatible while it is infeasible', () => {
    // The contradiction the independent fields allowed: a status saying
    // Compatible next to currentFeasible: false. The derivation cannot make it.
    for (const tooComplex of [false, true]) {
      for (const strictFeasible of [false, true]) {
        for (const currentFeasible of [false, true]) {
          const status = modeStatusOf({ tooComplex, strictFeasible, currentFeasible });
          if (status === 'Compatible') {
            expect(strictFeasible && currentFeasible).toBe(true);
          }
        }
      }
    }
  });
});

describe('modeFactsFromStatus', () => {
  it('round-trips every definite verdict', () => {
    for (const status of [
      'Compatible',
      'RuledOut',
      'PossibleWithIncompletePenetranceOrDeNovo',
    ] as const) {
      const facts = modeFactsFromStatus(status, {
        tooComplex: true,
        strictFeasible: true,
        currentFeasible: true,
      });
      expect(modeStatusOf(facts)).toBe(status);
    }
  });

  it('keeps the previous feasibility for a too-complex answer', () => {
    // TooComplex says only that the answer is partial: it is no claim about
    // whether a model would have been feasible.
    expect(
      modeFactsFromStatus('TooComplex', {
        tooComplex: false,
        strictFeasible: false,
        currentFeasible: true,
      }),
    ).toEqual({ tooComplex: true, strictFeasible: false, currentFeasible: true });
  });
});
