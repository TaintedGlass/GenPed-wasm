/**
 * Marker calls as genotype evidence.
 *
 * These tests pin two things at once: the dosage arithmetic (a call is only
 * evidence once a disease allele is declared, and error mass must not vanish),
 * and the guard that an empty evidence set leaves every previous number
 * untouched — the whole existing suite is the second half of that promise.
 */
import { describe, expect, it } from 'vitest';
import { analyzePedigree } from './genetics';
import {
  diseaseCopiesFor,
  dosageLikelihood,
  dosagesFor,
  evidenceLikelihood,
  logEvidenceLikelihood,
  normaliseErrorRate,
  type MarkerEvidence,
} from './evidence';
import { genotypesFor, sexOfGenotype } from './genetics';
import { DEFAULT_CONFIG, type InheritanceMode, type Person, type SolverConfig } from '../types/genetics';
import { modeStatusOf } from '../utils/modeStatus';

function p(
  id: string,
  sex: Person['sex'],
  affected: boolean | null,
  mother: string | null = null,
  father: string | null = null,
  carrier = false,
): Person {
  return {
    id,
    label: id,
    sex,
    affected,
    obligate_carrier: carrier,
    deceased: false,
    mother_id: mother,
    father_id: father,
  };
}

function run(persons: Person[], config: Partial<SolverConfig> = {}, evidence: MarkerEvidence[] | null = null) {
  return analyzePedigree(
    {
      schema_version: 1,
      persons,
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001, ...config },
      target_individual_id: null,
    },
    { evidence },
  );
}

function evidenceFor(observations: Record<string, number>, errorRate = 0): MarkerEvidence {
  return {
    markerId: 'rs-test',
    diseaseAllele: 'ALT',
    errorRate,
    observations: new Map(Object.entries(observations)),
  };
}

function tableEvidence(
  likelihoods: Record<string, number[]>,
  observations: Record<string, number> = {},
  errorRate = 0,
): MarkerEvidence {
  return {
    markerId: 'rs-haplotype',
    diseaseAllele: 'ALT',
    errorRate,
    observations: new Map(Object.entries(observations)),
    likelihoods: new Map(Object.entries(likelihoods)),
  };
}

function probOf(report: ReturnType<typeof run>, mode: InheritanceMode, id: string, genotype: string): number {
  const entry = report.modes.find((m) => m.mode === mode);
  const person = entry?.individuals.find((i) => i.id === id);
  return person?.posteriors.find((g) => g.genotype === genotype)?.prob ?? 0;
}

describe('dosage arithmetic', () => {
  it('counts disease alleles per genotype space', () => {
    expect(diseaseCopiesFor('AutosomalDominant', 'AA')).toBe(0);
    expect(diseaseCopiesFor('AutosomalRecessive', 'Aa')).toBe(1);
    expect(diseaseCopiesFor('AutosomalRecessive', 'aa')).toBe(2);
    // A male has one X, so a hemizygous call is a 0 or 1, never a 2.
    expect(diseaseCopiesFor('XLinkedRecessive', 'AY')).toBe(0);
    expect(diseaseCopiesFor('XLinkedRecessive', 'aY')).toBe(1);
    expect(diseaseCopiesFor('XLinkedRecessive', 'aa')).toBe(2);
    // No Y locus to observe in a female: the call cannot constrain them.
    expect(diseaseCopiesFor('YLinked', '--')).toBeNull();
    expect(diseaseCopiesFor('Mitochondrial', 'a')).toBe(1);
  });

  it('gives every genotype a likelihood that sums to one over its own dosages', () => {
    const cases: Array<[InheritanceMode, Person['sex']]> = [
      ['AutosomalDominant', 'Female'],
      ['XLinkedRecessive', 'Male'],
      ['XLinkedRecessive', 'Unknown'],
      ['YLinked', 'Male'],
      ['YLinked', 'Unknown'],
      ['Mitochondrial', 'Female'],
    ];
    for (const [mode, sex] of cases) {
      for (const genotype of genotypesFor(mode, sex)) {
        // The genotype can imply its own ploidy (aY is a male, AA a female);
        // an unknown-sex space holds both readings at once.
        const ploidySex = sexOfGenotype(mode, genotype) ?? sex;
        const admissible = dosagesFor(mode, ploidySex);
        if (admissible.length === 0) continue;
        const total = admissible.reduce(
          (sum, observed) => sum + dosageLikelihood(mode, sex, genotype, observed, 0.02),
          0,
        );
        expect(total).toBeCloseTo(1, 10);
      }
    }
  });

  it('treats a zero error rate as a hard constraint and clamps silly rates', () => {
    expect(dosageLikelihood('AutosomalRecessive', 'Female', 'aa', 0, 0)).toBe(0);
    expect(dosageLikelihood('AutosomalRecessive', 'Female', 'Aa', 1, 0)).toBe(1);
    expect(normaliseErrorRate(0.9)).toBe(0.5);
    expect(normaliseErrorRate(-1)).toBe(0);
    expect(normaliseErrorRate(Number.NaN)).toBe(0);
    // A direct call with a NaN rate goes through the same normalisation as
    // `normaliseErrorRate` and Rust's `normalise_error_rate`: a matching call
    // keeps mass 1 - 0 = 1 rather than a third rate in between.
    expect(dosageLikelihood('AutosomalRecessive', 'Female', 'Aa', 1, Number.NaN)).toBe(1);
  });

  it('reads a diploid-written dosage at a hemizygous locus as the max admissible', () => {
    // A male at an X-linked locus carries one copy at most, so a call written
    // as two copies is the same observation, not an impossible one.
    expect(dosageLikelihood('XLinkedRecessive', 'Male', 'aY', 2, 0)).toBe(1);
    expect(dosageLikelihood('XLinkedRecessive', 'Male', 'AY', 2, 0)).toBe(0);
    expect(dosageLikelihood('AutosomalRecessive', 'Male', 'aa', 2, 0)).toBe(1);
  });

  it('lists the dosages a model allows for a person', () => {
    expect(dosagesFor('AutosomalDominant', 'Female')).toEqual([0, 1, 2]);
    expect(dosagesFor('XLinkedRecessive', 'Male')).toEqual([0, 1]);
    expect(dosagesFor('Mitochondrial', 'Female')).toEqual([0, 1]);
  });
});

describe('evidence in the solver', () => {
  it('leaves every number alone when no call is supplied', () => {
    const persons = [
      p('F', 'Male', true),
      p('M', 'Female', false),
      p('C', 'Female', false, 'M', 'F'),
    ];
    const before = run(persons);
    const after = run(persons, {}, null);
    expect(after.modes.map((m) => [m.mode, modeStatusOf(m), m.logLikelihood])).toEqual(
      before.modes.map((m) => [m.mode, modeStatusOf(m), m.logLikelihood]),
    );
  });

  it('rules out dominant inheritance when an unaffected child carries the allele', () => {
    const persons = [
      p('F', 'Male', true),
      p('M', 'Female', false),
      p('C', 'Female', false, 'M', 'F'),
    ];
    const withoutCall = run(persons);
    expect(withoutCall.modes.find((m) => m.mode === 'AutosomalDominant')?.strictFeasible).toBe(true);

    const withCall = run(persons, {}, [evidenceFor({ C: 1 })]);
    const ad = withCall.modes.find((m) => m.mode === 'AutosomalDominant')!;
    expect(ad.strictFeasible).toBe(false);
    expect(modeStatusOf(ad)).toBe('RuledOut');
  });

  it('fixes the genotype of a person whose phenotype was never recorded', () => {
    // Both parents are known carriers, so the child's genotype is 1/4 · 1/2 · 1/4
    // by descent alone until a call says otherwise.
    const persons = [
      p('M', 'Female', false, null, null, true),
      p('F', 'Male', false, null, null, true),
      p('C', 'Female', null, 'M', 'F'),
    ];
    const withoutCall = run(persons);
    expect(probOf(withoutCall, 'AutosomalRecessive', 'C', 'aa')).toBeCloseTo(0.25, 6);

    const withCall = run(persons, {}, [evidenceFor({ C: 2 })]);
    expect(probOf(withCall, 'AutosomalRecessive', 'C', 'aa')).toBeCloseTo(1, 6);
    expect(probOf(withCall, 'AutosomalRecessive', 'C', 'AA')).toBeCloseTo(0, 10);
  });

  it('keeps a model possible under a non-zero error rate, with a weaker verdict', () => {
    const persons = [
      p('F', 'Male', true),
      p('M', 'Female', false),
      p('C', 'Female', false, 'M', 'F'),
    ];
    const perfect = run(persons, {}, [evidenceFor({ C: 1 }, 0)]);
    const noisy = run(persons, {}, [evidenceFor({ C: 1 }, 0.01)]);
    expect(perfect.modes.find((m) => m.mode === 'AutosomalDominant')?.strictFeasible).toBe(false);
    expect(noisy.modes.find((m) => m.mode === 'AutosomalDominant')?.strictFeasible).toBe(true);
  });

  it('reads several markers as independent looks at one genotype', () => {
    const persons = [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')];
    // Two disease alleles in the affected child is what recessive wants, so the
    // model stays feasible and the two readings can be compared.
    const alone = run(persons, {}, [evidenceFor({ C: 2 }, 0.05)]);
    const paired = run(persons, {}, [
      evidenceFor({ C: 2 }, 0.05),
      { ...evidenceFor({ C: 2 }, 0.05), markerId: 'rs-second' },
    ]);
    const arAlone = alone.modes.find((m) => m.mode === 'AutosomalRecessive')!;
    const arPaired = paired.modes.find((m) => m.mode === 'AutosomalRecessive')!;
    expect(arAlone.currentFeasible && arPaired.currentFeasible).toBe(true);
    // Each agreeing marker pays its own error-rate term, so the pair scores lower.
    expect(arPaired.logLikelihood).toBeLessThan(arAlone.logLikelihood);
  });

  it('uses a per-person error rate over the batch rate', () => {
    const persons = [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')];
    const batch = evidenceFor({ F: 2 }, 0);
    const perCall: typeof batch = {
      ...evidenceFor({ F: 2 }, 0),
      errorRates: new Map([['F', 0.4]]),
    };
    const strictReading = run(persons, {}, [batch]);
    const doubtful = run(persons, {}, [perCall]);
    // A perfect call rules the model out; the same call with a poor per-call
    // score must not.
    expect(
      strictReading.modes.find((m) => m.mode === 'AutosomalRecessive')!.currentFeasible,
    ).toBe(false);
    expect(
      doubtful.modes.find((m) => m.mode === 'AutosomalRecessive')!.currentFeasible,
    ).toBe(true);
  });

  it('moves the model comparison, not just one posterior', () => {
    const persons = [
      p('M', 'Female', false),
      p('F', 'Male', false),
      p('C', 'Female', null, 'M', 'F'),
    ];
    const withoutCall = run(persons);
    const withCall = run(persons, {}, [evidenceFor({ C: 2 })]);
    const adBefore = withoutCall.modes.find((m) => m.mode === 'AutosomalDominant')!.logLikelihood;
    const adAfter = withCall.modes.find((m) => m.mode === 'AutosomalDominant')!.logLikelihood;
    // Two disease alleles is unlikely under a dominant model, so its likelihood drops.
    expect(adAfter).toBeLessThan(adBefore);
    const arAfter = withCall.modes.find((m) => m.mode === 'AutosomalRecessive')!.logLikelihood;
    expect(arAfter).toBeGreaterThan(adAfter);
  });
});

describe('direct likelihood tables', () => {
  it('reads the table at the genotype disease-copy count', () => {
    const record = tableEvidence({ C: [0.1, 0.2, 0.9] });
    expect(evidenceLikelihood('AutosomalRecessive', 'Female', 'AA', [record], 'C')).toBe(0.1);
    expect(evidenceLikelihood('AutosomalRecessive', 'Female', 'Aa', [record], 'C')).toBe(0.2);
    expect(evidenceLikelihood('AutosomalRecessive', 'Female', 'aa', [record], 'C')).toBe(0.9);
  });

  it('maps a hemizygous male to one copy', () => {
    const record = tableEvidence({ S: [0.25, 0.75] });
    expect(evidenceLikelihood('XLinkedRecessive', 'Male', 'AY', [record], 'S')).toBe(0.25);
    expect(evidenceLikelihood('XLinkedRecessive', 'Male', 'aY', [record], 'S')).toBe(0.75);
  });

  it('drops a missing index and a non-finite or negative entry at its own index', () => {
    const record = tableEvidence({ C: [0.5, Number.NaN, -1] });
    expect(evidenceLikelihood('AutosomalRecessive', 'Female', 'AA', [record], 'C')).toBe(0.5);
    expect(evidenceLikelihood('AutosomalRecessive', 'Female', 'Aa', [record], 'C')).toBe(1);
    expect(evidenceLikelihood('AutosomalRecessive', 'Female', 'aa', [record], 'C')).toBe(1);
    const short = tableEvidence({ C: [0.5] });
    expect(evidenceLikelihood('AutosomalRecessive', 'Female', 'aa', [short], 'C')).toBe(1);
    // An unusable value must not shift a later one onto a different genotype.
    const hole = tableEvidence({ C: [0.5, Number.NaN, 0.9] });
    expect(evidenceLikelihood('AutosomalRecessive', 'Female', 'aa', [hole], 'C')).toBe(0.9);
  });

  it('does not fall back to the dosage when the table entry is unusable', () => {
    const record = tableEvidence({ C: [Number.NaN] }, { C: 2 });
    expect(evidenceLikelihood('AutosomalRecessive', 'Female', 'aa', [record], 'C')).toBe(1);
  });

  it('keeps the dosage path for people without a table', () => {
    const record = tableEvidence({ C: [0.1, 0.2, 0.9] }, { F: 2 }, 0.1);
    expect(evidenceLikelihood('AutosomalRecessive', 'Female', 'aa', [record], 'F')).toBe(
      dosageLikelihood('AutosomalRecessive', 'Female', 'aa', 2, 0.1),
    );
  });

  it('is identical to the dosage path when no table is supplied', () => {
    const plain = evidenceFor({ C: 2 }, 0.1);
    const emptyTable: MarkerEvidence = { ...plain, likelihoods: new Map() };
    for (const genotype of genotypesFor('AutosomalRecessive', 'Female')) {
      expect(evidenceLikelihood('AutosomalRecessive', 'Female', genotype, [emptyTable], 'C')).toBe(
        evidenceLikelihood('AutosomalRecessive', 'Female', genotype, [plain], 'C'),
      );
      expect(logEvidenceLikelihood('AutosomalRecessive', 'Female', genotype, [emptyTable], 'C')).toBe(
        logEvidenceLikelihood('AutosomalRecessive', 'Female', genotype, [plain], 'C'),
      );
    }
  });

  it('reads and sanitises a table from the input payload', () => {
    const persons = [p('C', 'Female', null)];
    const input = (likelihoods: Record<string, number[]>) => ({
      schema_version: 1,
      persons,
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 },
      target_individual_id: null,
      marker_evidence: [{ observed_dosages: {}, likelihoods }],
    });
    // Index 2 is still read when index 1 is unusable: values are never compacted.
    const hole = analyzePedigree(input({ C: [0, Number.NaN, 100] }), {});
    expect(probOf(hole, 'AutosomalRecessive', 'C', 'aa')).toBeGreaterThan(0.01);
    // The fourth entry is capped away, and [0, 0, 1] still forces two copies.
    const forced = analyzePedigree(input({ C: [0, 0, 1, 99] }), {});
    expect(probOf(forced, 'AutosomalRecessive', 'C', 'aa')).toBeCloseTo(1, 6);
    // A table for someone outside the pedigree is dropped, not applied.
    const unknown = analyzePedigree(input({ nobody: [0, 0, 1] }), {});
    const plain = analyzePedigree(input({}), {});
    expect(unknown.modes.map((m) => m.logLikelihood)).toEqual(plain.modes.map((m) => m.logLikelihood));
  });

  it('keeps an all-unusable table as no observation instead of re-enabling the dosage', () => {
    const persons = [p('C', 'Female', null)];
    const config = { ...DEFAULT_CONFIG, allele_freq_q: 0.001 };
    // The dosage alone constrains C; the declared table has no usable entry,
    // so it is no observation for C - never a fallback to the dosage.
    const withTable = analyzePedigree(
      {
        schema_version: 1,
        persons,
        config,
        marker_evidence: [{ observed_dosages: { C: 2 }, likelihoods: { C: [-1] } }],
      },
      {},
    );
    const plain = analyzePedigree({ schema_version: 1, persons, config }, {});
    expect(withTable.modes.map((m) => m.logLikelihood)).toEqual(
      plain.modes.map((m) => m.logLikelihood),
    );
  });

  it('tolerates malformed marker_evidence like the Wasm boundary sanitises it', () => {
    const persons = [p('C', 'Female', null)];
    const base = {
      schema_version: 1,
      persons,
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 },
      target_individual_id: null,
    };
    for (const bad of [{}, 5, 'abc', [null], [5], [[]]] as unknown[]) {
      const input = { ...base, marker_evidence: bad } as unknown as Parameters<
        typeof analyzePedigree
      >[0];
      expect(() => analyzePedigree(input)).not.toThrow();
    }
  });
});
