/**
 * Transmission tables, written by hand.
 *
 * The brute-force oracle in `oracle.test.ts` imports the solver's own
 * `transmission`, so a bug there would sit on both sides of that comparison
 * and stay invisible. Each case below is derived from Mendel's rules (or the
 * documented mutation/hemizygosity rules), not from the implementation:
 * one parent's allele is drawn from its genotype, a missing parent draws from
 * the population, a de novo rate flips the transmitted allele, and the child's
 * Y chromosome comes only from the father while mitochondria come only from
 * the mother.
 */
import { describe, expect, it } from 'vitest';
import { genotypesFor, transmission } from './genetics';
import {
  DEFAULT_CONFIG,
  type InheritanceMode,
  type Sex,
  type SolverConfig,
} from '../types/genetics';

/** q = 0.3 so a population draw is distinguishable from a certain one; no mutation unless asked. */
const base: SolverConfig = { ...DEFAULT_CONFIG, allele_freq_q: 0.3, de_novo_rate: 0 };

/**
 * Check every genotype of the child's space against the hand-written row and
 * assert the row is a probability distribution.
 */
function expectTable(
  mode: InheritanceMode,
  childSex: Sex,
  mother: string | null,
  father: string | null,
  config: SolverConfig,
  want: Record<string, number>,
): void {
  const space = genotypesFor(mode, childSex);
  let total = 0;
  for (const genotype of space) {
    const got = transmission(mode, genotype, mother, father, config);
    expect(got, `${mode} ${childSex} child ${genotype}`).toBeCloseTo(want[genotype] ?? 0, 12);
    total += got;
  }
  expect(total, `${mode} ${childSex} sums to one`).toBeCloseTo(1, 12);
}

describe('autosomal transmission', () => {
  for (const mode of ['AutosomalDominant', 'AutosomalRecessive'] as const) {
    it(`${mode}: two carriers give 1/4, 1/2, 1/4`, () => {
      expectTable(mode, 'Female', 'Aa', 'Aa', base, { AA: 1 / 4, Aa: 1 / 2, aa: 1 / 4 });
    });

    it(`${mode}: a homozygous pair has one possible child`, () => {
      expectTable(mode, 'Female', 'aa', 'AA', base, { Aa: 1 });
      expectTable(mode, 'Female', 'AA', 'AA', base, { AA: 1 });
    });

    it(`${mode}: a de novo mutation flips the transmitted allele`, () => {
      // Both parents pass A for certain; each allele then flips with mu = 0.1.
      expectTable(mode, 'Female', 'AA', 'AA', { ...base, de_novo_rate: 0.1 }, {
        AA: 0.81,
        Aa: 0.18,
        aa: 0.01,
      });
    });

    it(`${mode}: a missing father draws from the population`, () => {
      expectTable(mode, 'Female', 'AA', null, base, { AA: 0.7, Aa: 0.3 });
    });
  }
});

describe('X-linked transmission', () => {
  for (const mode of ['XLinkedDominant', 'XLinkedRecessive'] as const) {
    it(`${mode}: a son takes his X from his mother only`, () => {
      // The father is hemizygous aY; the son's Y is his, his X is the mother's.
      expectTable(mode, 'Male', 'AA', 'aY', base, { AY: 1, aY: 0 });
      expectTable(mode, 'Male', 'Aa', 'AY', base, { AY: 0.5, aY: 0.5 });
    });

    it(`${mode}: a daughter takes one X from each parent`, () => {
      expectTable(mode, 'Female', 'AA', 'aY', base, { Aa: 1 });
      expectTable(mode, 'Female', 'Aa', 'AA', base, { AA: 0.5, Aa: 0.5 });
    });

    it(`${mode}: a missing father gives the daughter the population allele`, () => {
      expectTable(mode, 'Female', 'AA', null, base, { AA: 0.7, Aa: 0.3 });
    });

    it(`${mode}: a de novo mutation reaches a son through the mother`, () => {
      expectTable(mode, 'Male', 'AA', 'AY', { ...base, de_novo_rate: 0.1 }, { AY: 0.9, aY: 0.1 });
    });
  }
});

describe('Y-linked transmission', () => {
  it('passes the Y from father to son', () => {
    expectTable('YLinked', 'Male', 'AA', 'aY', base, { aY: 1 });
    expectTable('YLinked', 'Male', 'AA', 'AY', base, { AY: 1 });
  });

  it('gives a daughter no Y at all', () => {
    expectTable('YLinked', 'Female', 'AA', 'aY', base, { '--': 1 });
  });

  it('draws the absent father’s Y from the population', () => {
    expectTable('YLinked', 'Male', 'AA', null, base, { AY: 0.7, aY: 0.3 });
  });

  it('ignores the mother’s genotype', () => {
    expectTable('YLinked', 'Male', 'aa', 'AY', base, { AY: 1 });
    expectTable('YLinked', 'Male', 'AY', 'AY', base, { AY: 1 });
  });
});

describe('mitochondrial transmission', () => {
  it('passes the mother’s mitochondrion to every child', () => {
    expectTable('Mitochondrial', 'Female', 'a', 'AY', base, { a: 1 });
    expectTable('Mitochondrial', 'Male', 'A', 'aY', base, { A: 1 });
  });

  it('draws the absent mother’s mitochondrion from the population', () => {
    expectTable('Mitochondrial', 'Female', null, 'AY', base, { A: 0.7, a: 0.3 });
  });

  it('ignores the father and applies mutation to the mother’s copy', () => {
    expectTable('Mitochondrial', 'Female', 'A', 'aY', { ...base, de_novo_rate: 0.1 }, {
      A: 0.9,
      a: 0.1,
    });
  });
});
