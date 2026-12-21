/**
 * Marker calls as evidence, carried by the payload itself.
 *
 * `solver-core/tests/marker_evidence.rs` pins the same family and the same
 * numbers on the Rust side. These tests exist so the Wasm backend and the
 * TypeScript fallback cannot drift apart on what a call means.
 */
import { describe, expect, it } from 'vitest';
import { analyzePedigree } from './genetics';
import type { InheritanceMode, ModeReport, PedigreeInput, Person } from '../types/genetics';
import { DEFAULT_CONFIG } from '../types/genetics';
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

const PERSONS: Person[] = [
  person('F', 'Male', false),
  person('M', 'Female', false),
  person('C', 'Male', true, 'M', 'F'),
];

function solve(overrides: Partial<PedigreeInput> = {}): ModeReport[] {
  const input: PedigreeInput = {
    schema_version: 1,
    persons: PERSONS,
    config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
    target_modes: ['AutosomalRecessive', 'AutosomalDominant'],
    couples: [['F', 'M']],
    ...overrides,
  };
  return analyzePedigree(input).modes;
}

const modeOf = (reports: ModeReport[], want: InheritanceMode): ModeReport => {
  const found = reports.find((report) => report.mode === want);
  if (!found) throw new Error(`missing model ${want}`);
  return found;
};

describe('a declared marker as evidence', () => {
  it('leaves the phenotype-only reading untouched when no dosages are set', () => {
    const modes = solve();
    expect(modeStatusOf(modeOf(modes, 'AutosomalRecessive'))).toBe('Compatible');
    expect(modeStatusOf(modeOf(modes, 'AutosomalDominant'))).toBe('RuledOut');
  });

  it('rules out recessive when an unaffected parent is homozygous for the disease allele', () => {
    const modes = solve({ marker_evidence: [{ observed_dosages: { F: 2 }, error_rate: 0 }] });
    const ar = modeOf(modes, 'AutosomalRecessive');
    expect(modeStatusOf(ar)).toBe('RuledOut');
    expect(ar.strictFeasible).toBe(false);
    expect(ar.currentFeasible).toBe(false);
    // Exactly impossible, not merely non-finite: a NaN likelihood is the
    // failure the report normaliser exists to reject, and it would satisfy a
    // bare isFinite check.
    expect(ar.logLikelihood).toBe(Number.NEGATIVE_INFINITY);
  });

  it('lets a per-call error rate soften the call instead of flipping the model', () => {
    const modes = solve({ marker_evidence: [{ observed_dosages: { F: 2 }, error_rate: 0.05 }] });
    const ar = modeOf(modes, 'AutosomalRecessive');
    expect(ar.currentFeasible).toBe(true);
    expect(Number.isFinite(ar.logLikelihood)).toBe(true);
  });

  it('charges a consistent call only the error rate', () => {
    const clean = modeOf(solve(), 'AutosomalRecessive');
    const withCall = modeOf(
      solve({ marker_evidence: [{ observed_dosages: { C: 2, F: 1, M: 1 }, error_rate: 0.01 }] }),
      'AutosomalRecessive',
    );
    expect(Number.isFinite(withCall.logLikelihood)).toBe(true);
    expect(withCall.logLikelihood).toBeLessThanOrEqual(clean.logLikelihood);
    expect(modeStatusOf(withCall)).toBe('Compatible');
  });

  it('drops a dosage the model cannot hold, and a person who is not in the chart', () => {
    // 7 is deliberately outside the type: a stale stored payload can carry it,
    // and the solver must drop it rather than misread it.
    const modes = solve({
      marker_evidence: [
        {
          observed_dosages: { nobody: 2, F: 7 } as unknown as Record<string, 0 | 1 | 2>,
          error_rate: 0,
        },
      ],
    });
    expect(modeStatusOf(modeOf(modes, 'AutosomalRecessive'))).toBe('Compatible');
  });

  it('moves the posteriors, not only the verdict', () => {
    // An unaffected sibling has nothing forcing their genotype, so their
    // posterior is the one a call can actually move.
    const sibling = person('S', 'Female', false, 'M', 'F');
    const persons = [...PERSONS, sibling];
    const carrier = (report: ModeReport, id: string) =>
      report.individuals.find((entry) => entry.id === id)?.carrierRisk ?? 0;
    const clean = modeOf(solve({ persons }), 'AutosomalRecessive');
    // Both parents of an affected recessive child are carriers on phenotype
    // evidence alone.
    expect(carrier(clean, 'F')).toBeCloseTo(1, 6);
    expect(carrier(clean, 'M')).toBeCloseTo(1, 6);

    // A call that reads as zero disease copies in one parent contradicts that,
    // so that genotype regains probability mass it did not have before.
    const nonCarrier = (report: ModeReport, id: string) =>
      report.individuals.find((entry) => entry.id === id)?.posteriors.find(
        (entry) => entry.genotype === 'AA',
      )?.prob ?? 0;
    expect(nonCarrier(clean, 'S')).toBeGreaterThan(0);
    expect(nonCarrier(clean, 'S')).toBeLessThan(1);

    // A call that reads as zero disease copies in the sibling pulls the
    // posterior towards that genotype without ever making it certain.
    const withCall = modeOf(
      solve({ persons, marker_evidence: [{ observed_dosages: { S: 0 }, error_rate: 0.01 }] }),
      'AutosomalRecessive',
    );
    expect(nonCarrier(withCall, 'S')).toBeGreaterThan(nonCarrier(clean, 'S'));
    expect(carrier(withCall, 'S')).toBeLessThan(carrier(clean, 'S'));
  });

  it('removes a reading the calls forbid', () => {
    const withCall = modeOf(
      solve({ marker_evidence: [{ observed_dosages: { C: 1 }, error_rate: 0 }] }),
      'AutosomalRecessive',
    );
    // A heterozygous affected child cannot come from two unaffected parents
    // under a clean recessive reading.
    expect(withCall.logLikelihood).toBe(Number.NEGATIVE_INFINITY);
    expect(modeStatusOf(withCall)).toBe('RuledOut');
  });
});
