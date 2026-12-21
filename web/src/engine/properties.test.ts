import { describe, expect, it } from 'vitest';
import { at } from '../utils/at';
import { analyzePedigree } from './genetics';
import {
  DEFAULT_CONFIG,
  type AnalysisReport,
  type InheritanceMode,
  type Person,
  type Sex,
} from '../types/genetics';
import { modeStatusOf } from '../utils/modeStatus';

function person(
  id: string,
  sex: Sex,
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

/** Deterministic PRNG, so a failing generated pedigree is reproducible by seed. */
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, values: T[]): T {
  return at(values, Math.floor(rng() * values.length));
}

/**
 * A small random pedigree: 3–6 people, each later person possibly attached to
 * one or two earlier ones. Roles follow sex only loosely where both parents
 * exist, because the solver reads the recorded parental role, not the sex.
 */
function generatedPedigree(seed: number): Person[] {
  const rng = makeRng(seed);
  const people: Person[] = [];
  const count = 3 + Math.floor(rng() * 4);
  for (let i = 0; i < count; i += 1) {
    const id = `p${i}`;
    const sex: Sex =
      i === 0 ? 'Male' : i === 1 ? 'Female' : pick(rng, ['Male', 'Female', 'Unknown']);
    let mother: string | null = null;
    let father: string | null = null;
    if (i >= 2 && rng() < 0.7) {
      const earlier = people.slice(0, i);
      const couldBeMother = earlier.filter((candidate) => candidate.sex !== 'Male');
      const couldBeFather = earlier.filter((candidate) => candidate.sex !== 'Female');
      if (rng() < 0.6 && couldBeMother.length && couldBeFather.length) {
        mother = pick(rng, couldBeMother).id;
        father = pick(rng, couldBeFather).id;
        if (mother === father) father = null;
      } else {
        const parent = pick(rng, earlier);
        if (parent.sex === 'Male') father = parent.id;
        else mother = parent.id;
      }
    }
    const affected = rng() < 0.5 ? rng() < 0.4 : null;
    people.push(person(id, sex, affected, mother, father));
  }
  return people;
}

function solve(persons: Person[], alleleFreqQ: number): AnalysisReport {
  return analyzePedigree({
    schema_version: 1,
    persons,
    config: { ...DEFAULT_CONFIG, allele_freq_q: alleleFreqQ },
  });
}

const ALL_MODES: InheritanceMode[] = [
  'AutosomalDominant',
  'AutosomalRecessive',
  'XLinkedDominant',
  'XLinkedRecessive',
  'YLinked',
  'Mitochondrial',
];

describe('solver properties', () => {
  it('normalises every individual posterior and the model posterior on generated pedigrees', () => {
    for (let seed = 1; seed <= 12; seed += 1) {
      const persons = generatedPedigree(seed);
      const report = solve(persons, at([0.001, 0.01, 0.05], seed % 3));
      for (const mode of report.modes) {
        if (modeStatusOf(mode) === 'RuledOut') continue;
        for (const individual of mode.individuals) {
          const total = individual.posteriors.reduce((sum, entry) => sum + entry.prob, 0);
          expect(total, `seed ${seed} ${mode.mode} ${individual.id}`).toBeCloseTo(1, 9);
          for (const entry of individual.posteriors) {
            expect(Number.isFinite(entry.prob), `seed ${seed} ${mode.mode}`).toBe(true);
            expect(entry.prob, `seed ${seed} ${mode.mode}`).toBeGreaterThanOrEqual(0);
            expect(entry.prob, `seed ${seed} ${mode.mode}`).toBeLessThanOrEqual(1 + 1e-12);
          }
        }
      }

      const modelTotal = report.modelPosterior.reduce((sum, entry) => sum + entry.weight, 0);
      if (report.modelPosterior.some((entry) => entry.weight > 0)) {
        expect(modelTotal, `seed ${seed}`).toBeCloseTo(1, 9);
      } else {
        expect(modelTotal, `seed ${seed}`).toBe(0);
      }
      for (const entry of report.modelPosterior) {
        expect(entry.weight, `seed ${seed} ${entry.mode}`).toBeGreaterThanOrEqual(0);
        expect(entry.weight, `seed ${seed} ${entry.mode}`).toBeLessThanOrEqual(1);
      }
      for (const mode of report.modes.filter((m) => modeStatusOf(m) === 'RuledOut')) {
        expect(
          report.modelPosterior.find((entry) => entry.mode === mode.mode)!.weight,
          `seed ${seed} ${mode.mode}`,
        ).toBe(0);
      }
    }
  });

  // An unaffected family is less and less likely as the disease allele gets
  // common, so the marginal likelihood is non-increasing in q for every model.
  it('is monotone non-increasing in q for a fixed all-unaffected pedigree', () => {
    const persons = [
      person('f', 'Male', false),
      person('m', 'Female', false),
      person('c1', 'Male', false, 'm', 'f'),
      person('c2', 'Female', false, 'm', 'f'),
    ];
    const qs = [0.001, 0.005, 0.01, 0.05, 0.1, 0.2];
    const reports = qs.map((q) => solve(persons, q));
    for (const mode of ALL_MODES) {
      const logs = reports.map((report) => report.modes.find((m) => m.mode === mode)!.logLikelihood);
      expect(logs.every((value) => Number.isFinite(value)), mode).toBe(true);
      for (let i = 1; i < logs.length; i += 1) {
        expect(at(logs, i), `${mode} q=${at(qs, i)}`).toBeLessThanOrEqual(at(logs, i - 1) + 1e-12);
      }
    }
  });

  // The other direction is the one the data imply for an affected child of
  // unaffected parents: a commoner allele makes carriers commoner, so the
  // observation gets more likely as q grows. Asserting "non-increasing" here
  // would pin a false statement, so the test pins the true direction instead.
  it('is monotone non-decreasing in q for a fixed affected-child pedigree', () => {
    const persons = [
      person('f', 'Male', false),
      person('m', 'Female', false),
      person('c', 'Male', true, 'm', 'f'),
    ];
    const qs = [0.001, 0.005, 0.01, 0.05, 0.1, 0.2];
    const reports = qs.map((q) => solve(persons, q));
    for (const mode of ['AutosomalRecessive', 'XLinkedRecessive'] as const) {
      const logs = reports.map((report) => report.modes.find((m) => m.mode === mode)!.logLikelihood);
      expect(logs.every((value) => Number.isFinite(value)), mode).toBe(true);
      for (let i = 1; i < logs.length; i += 1) {
        expect(at(logs, i), `${mode} q=${at(qs, i)}`).toBeGreaterThanOrEqual(at(logs, i - 1) - 1e-12);
      }
    }
  });
});
