/**
 * Extreme evidence must not read as impossible.
 *
 * The likelihood is a product over every call, so 1100 markers at error 0.5
 * multiply below the smallest double. Before the log-space fallback that made
 * `z` exactly zero and every model was reported RuledOut.
 */
import { describe, expect, it } from 'vitest';
import { analyzePedigree, founderPrior, genotypesFor, transmission } from './genetics';
import { peel, type PeelModel } from './peeling';
import { DEFAULT_CONFIG, type MarkerEvidenceRecord, type Person } from '../types/genetics';
import { modeStatusOf } from '../utils/modeStatus';

function person(
  id: string,
  sex: Person['sex'],
  affected: boolean | null,
  mother: string | null = null,
  father: string | null = null,
): Person {
  return {
    id,
    label: id,
    sex,
    affected,
    obligate_carrier: false,
    deceased: false,
    mother_id: mother,
    father_id: father,
  };
}

describe('underflowing evidence', () => {
  it('keeps 1100 markers at error 0.5 feasible with finite likelihoods', () => {
    const persons = [
      person('F', 'Male', false),
      person('M', 'Female', false),
      person('C', 'Male', true),
    ];
    const marker_evidence: MarkerEvidenceRecord[] = Array.from(
      { length: 1100 },
      (_, index) => ({
        marker_id: `rs${index}`,
        observed_dosages: { F: 1, M: 1, C: 1 },
        error_rate: 0.5,
      }),
    );
    const report = analyzePedigree({
      schema_version: 1,
      persons,
      config: { ...DEFAULT_CONFIG, penetrance: 0.8 },
      target_individual_id: 'C',
      marker_evidence,
    });

    for (const mode of report.modes) {
      expect(modeStatusOf(mode), `${mode.mode} status`).not.toBe('RuledOut');
      expect(Number.isFinite(mode.logLikelihood), `${mode.mode} logLikelihood`).toBe(true);
      // The support count must come from the log factors too: the linear
      // evidence factors underflowed to zero, and counting them would report
      // no valid assignment at all.
      expect(mode.validAssignments, `${mode.mode} validAssignments`).toBeGreaterThan(0);
      for (const individual of mode.individuals) {
        const total = individual.posteriors.reduce((sum, entry) => sum + entry.prob, 0);
        expect(total, `${mode.mode}/${individual.id} posterior total`).toBeCloseTo(1, 6);
      }
    }
  });
});

describe('overflowing evidence', () => {
  it('keeps an overflowing likelihood table finite in log space, never RuledOut with NaN', () => {
    // 1e308 per person multiplies past the largest double in linear space:
    // z is Infinity, and every posterior would be Infinity/Infinity = NaN.
    // The log-space fallback must keep the model usable instead.
    const persons = [
      person('F', 'Male', false),
      person('M', 'Female', false),
      person('C', 'Male', true),
    ];
    const report = analyzePedigree({
      schema_version: 1,
      persons,
      config: { ...DEFAULT_CONFIG },
      marker_evidence: [
        {
          marker_id: 'rs-overflow',
          observed_dosages: {},
          likelihoods: { F: [1e308, 1e308, 1e308], M: [1e308, 1e308, 1e308] },
        },
      ],
    });

    for (const mode of report.modes) {
      expect(modeStatusOf(mode), `${mode.mode} status`).not.toBe('RuledOut');
      expect(Number.isFinite(mode.logLikelihood), `${mode.mode} logLikelihood`).toBe(true);
      for (const individual of mode.individuals) {
        const total = individual.posteriors.reduce((sum, entry) => sum + entry.prob, 0);
        expect(total, `${mode.mode}/${individual.id} total`).toBeCloseTo(1, 6);
        for (const entry of individual.posteriors) {
          expect(Number.isNaN(entry.prob), `${mode.mode}/${individual.id}/${entry.genotype}`).toBe(
            false,
          );
        }
      }
    }
  });
});

describe('the factor memory cap', () => {
  const loopPersons: Person[] = [
    person('A', 'Male', null),
    person('B', 'Female', null),
    person('C', 'Female', null, 'B', 'A'),
    person('D', 'Male', null, 'B', 'A'),
    person('E', 'Female', null, 'D', 'C'),
    person('F', 'Male', null, 'D', 'C'),
  ];
  const treePersons: Person[] = [
    person('A', 'Male', null),
    person('B', 'Female', null),
    person('C', 'Female', null, 'B', 'A'),
    person('D', 'Male', null, 'B', 'A'),
    person('E', 'Female', null, 'B', 'A'),
    person('F', 'Male', null, 'B', 'A'),
  ];
  const model: PeelModel = {
    stateSpace: (sex) => genotypesFor('AutosomalDominant', sex),
    baseWeight: (sex, genotype, mother, father, hasParent) =>
      hasParent
        ? transmission('AutosomalDominant', genotype, mother, father, DEFAULT_CONFIG)
        : founderPrior('AutosomalDominant', sex, genotype, DEFAULT_CONFIG.allele_freq_q),
    phenotypeWeight: () => 1,
  };

  it('refuses a pathological loop before allocating past the cap', () => {
    const refused = peel(loopPersons, model, { maxFactorEntries: 30 });
    expect(refused.tooComplex).toBe(true);
    expect(refused.truncated).toBe(true);
    expect(refused.truncationReason).toMatch(/memory cap/);
    expect(refused.validAssignments).toBe(0);

    // The same number of people without the loop peels under the same cap:
    // it is the loop's intermediate factor, not the pedigree size, that is
    // refused.
    const tree = peel(treePersons, model, { maxFactorEntries: 30 });
    expect(tree.tooComplex).toBeFalsy();
    expect(tree.truncated).toBe(false);
    expect(tree.logZ).toBeLessThan(0);
  });

  it('never throws from a base factor under a tiny custom cap', () => {
    // Base factors are bounded by the pedigree structure (a person plus two
    // parents), so a cap below them must refuse the elimination, not escape as
    // an exception while the factors are built.
    expect(() => peel(treePersons, model, { maxFactorEntries: 1 })).not.toThrow();
    const refused = peel(treePersons, model, { maxFactorEntries: 1 });
    expect(refused.tooComplex).toBe(true);
    expect(refused.validAssignments).toBe(0);
  });
});
