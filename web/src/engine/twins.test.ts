/**
 * Twins in the pedigree and in the solver.
 *
 * Monozygotic (MZ) twins are one genotype observed twice, so the model must
 * contain one base factor and one equality factor for the pair, never two
 * independent priors. Dizygotic (DZ) twins are ordinary siblings and must not
 * change a single number. The link is symmetric, and every malformed link is
 * warned about rather than silently modelled.
 */
import { describe, expect, it } from 'vitest';
import { at } from '../utils/at';
import { analyzePedigree, corePhenotypeIds, twinLinks, validatePedigree } from './genetics';
import {
  DEFAULT_CONFIG,
  type InheritanceMode,
  type Person,
  type SolverConfig,
} from '../types/genetics';

function person(
  id: string,
  sex: Person['sex'],
  affected: boolean | null,
  patch: Partial<Person> = {},
): Person {
  return {
    id,
    label: id,
    sex,
    affected,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    ...patch,
  };
}

const config = (patch: Partial<SolverConfig> = {}): SolverConfig => ({
  ...DEFAULT_CONFIG,
  ...patch,
});

function modeReport(
  persons: Person[],
  solverConfig: SolverConfig,
  mode: InheritanceMode,
  target?: string,
) {
  const report = analyzePedigree(
    {
      schema_version: 1,
      persons,
      config: solverConfig,
      ...(target ? { target_individual_id: target } : {}),
    },
    // The verdict explanation is not under test here.
    { conflictBudget: 0 },
  );
  return report.modes.find((entry) => entry.mode === mode)!;
}

const mzPair = (patch: Partial<Person> = {}): Person[] => [
  person('T1', 'Male', true, { twin: { id: 'T2', zygosity: 'MZ' }, ...patch }),
  person('T2', 'Male', false, { twin: { id: 'T1', zygosity: 'MZ' }, ...patch }),
];

describe('monozygotic twins', () => {
  it('share one genotype: identical posteriors and one prior, not two', () => {
    const solverConfig = config({ allele_freq_q: 0.1, penetrance: 0.5, phenocopy_rate: 0.1 });
    const pair = modeReport(mzPair(), solverConfig, 'AutosomalDominant', 'T1');
    // AA 0.81 · 0.1 · 0.9  +  (Aa 0.18 + aa 0.01) · 0.5 · 0.5
    //   = 0.0729 + 0.0475 = 0.1204
    expect(Math.exp(pair.logLikelihood)).toBeCloseTo(0.1204, 12);
    // One shared genotype has three possible values, not 3 × 3.
    expect(pair.validAssignments).toBe(3);

    const t1 = pair.individuals.find((entry) => entry.id === 'T1')!;
    const t2 = pair.individuals.find((entry) => entry.id === 'T2')!;
    expect(t1.posteriors).toEqual(t2.posteriors);

    // With the co-twin's phenotype unrecorded the pair is one genotype with one
    // observation: exactly the one-twin likelihood, 0.81·0.1 + 0.19·0.5 = 0.176.
    const twinPersons = mzPair();
    const unrecorded = modeReport(
      [at(twinPersons, 0), { ...at(twinPersons, 1), affected: null }],
      solverConfig,
      'AutosomalDominant',
    );
    expect(Math.exp(unrecorded.logLikelihood)).toBeCloseTo(0.176, 12);
    // The pair is not the prior counted twice (nor two independent phenotype
    // draws), which would be the one-twin likelihood squared.
    expect(pair.logLikelihood).not.toBeCloseTo(2 * unrecorded.logLikelihood, 6);
  });

  it('keeps both phenotypes as evidence about the one shared genotype', () => {
    // Discordant MZ twins under full penetrance cannot both be explained by a
    // dominant genotype, so the pair is impossible while each twin alone is not.
    const persons = mzPair();
    const strict = config({ allele_freq_q: 0.1 });
    expect(
      modeReport(persons, strict, 'AutosomalDominant').currentFeasible,
    ).toBe(false);
    expect(
      modeReport([at(persons, 0)], strict, 'AutosomalDominant').currentFeasible,
    ).toBe(true);
  });
});

describe('dizygotic twins', () => {
  it('are exactly an ordinary sibling pair', () => {
    const dz: Person[] = [
      person('F', 'Male', false),
      person('M', 'Female', false),
      person('T1', 'Male', true, { mother_id: 'M', father_id: 'F', twin: { id: 'T2', zygosity: 'DZ' } }),
      person('T2', 'Female', false, { mother_id: 'M', father_id: 'F', twin: { id: 'T1', zygosity: 'DZ' } }),
    ];
    const plain: Person[] = [
      person('F', 'Male', false),
      person('M', 'Female', false),
      person('S1', 'Male', true, { mother_id: 'M', father_id: 'F' }),
      person('S2', 'Female', false, { mother_id: 'M', father_id: 'F' }),
    ];
    const solverConfig = config({ allele_freq_q: 0.01 });
    for (const mode of [
      'AutosomalDominant',
      'AutosomalRecessive',
      'XLinkedDominant',
      'XLinkedRecessive',
      'YLinked',
      'Mitochondrial',
    ] as InheritanceMode[]) {
      const withTwins = modeReport(dz, solverConfig, mode, 'T1');
      const withoutTwins = modeReport(plain, solverConfig, mode, 'S1');
      expect(withTwins.logLikelihood, mode).toBeCloseTo(withoutTwins.logLikelihood, 12);
      expect(withTwins.validAssignments, mode).toBe(withoutTwins.validAssignments);
      withTwins.individuals.forEach((entry, index) => {
        expect(entry.posteriors, `${mode} ${entry.id}`).toEqual(
          at(withoutTwins.individuals, index).posteriors,
        );
      });
    }
  });
});

describe('twin validation', () => {
  it('downgrades MZ with opposite recorded sexes to DZ, with a warning', () => {
    const persons = [
      person('T1', 'Male', true, { twin: { id: 'T2', zygosity: 'MZ' } }),
      person('T2', 'Female', false, { twin: { id: 'T1', zygosity: 'MZ' } }),
    ];
    const { pairs, warnings } = twinLinks(persons);
    expect(warnings).toContain(
      'T1 and T2 are recorded as monozygotic twins but have different sexes; read as dizygotic.',
    );
    expect(pairs).toEqual([{ a: 'T1', b: 'T2', zygosity: 'DZ' }]);
    // The documented downgrade is exactly the DZ model.
    const solverConfig = config({ allele_freq_q: 0.1 });
    const downgraded = modeReport(persons, solverConfig, 'XLinkedRecessive');
    const dz = modeReport(
      persons.map((p) => ({ ...p, twin_zygosity: 'DZ' as const })),
      solverConfig,
      'XLinkedRecessive',
    );
    expect(downgraded.logLikelihood).toBeCloseTo(dz.logLikelihood, 12);
  });

  it('refuses an MZ pair with different recorded parents', () => {
    const persons = [
      person('F1', 'Male', false),
      person('M1', 'Female', false),
      person('F2', 'Male', false),
      person('M2', 'Female', false),
      person('T1', 'Male', true, {
        mother_id: 'M1',
        father_id: 'F1',
        twin: { id: 'T2', zygosity: 'MZ' },
      }),
      person('T2', 'Male', false, {
        mother_id: 'M2',
        father_id: 'F2',
        twin: { id: 'T1', zygosity: 'MZ' },
      }),
    ];
    const { pairs, warnings } = twinLinks(persons);
    expect(warnings).toContain(
      'T1 and T2 are recorded as twins but do not share the same parents.',
    );
    // One zygote cannot have two parentages: keeping the equality while
    // dropping one member's transmission would silently lose parents.
    expect(pairs).toEqual([]);
  });

  it('keeps a DZ pair with different parents as two ordinary siblings', () => {
    const persons = [
      person('F1', 'Male', false),
      person('M1', 'Female', false),
      person('F2', 'Male', false),
      person('M2', 'Female', false),
      person('T1', 'Male', true, {
        mother_id: 'M1',
        father_id: 'F1',
        twin: { id: 'T2', zygosity: 'DZ' },
      }),
      person('T2', 'Male', false, {
        mother_id: 'M2',
        father_id: 'F2',
        twin: { id: 'T1', zygosity: 'DZ' },
      }),
    ];
    const { pairs } = twinLinks(persons);
    expect(pairs).toEqual([{ a: 'T1', b: 'T2', zygosity: 'DZ' }]);
  });

  it('reads an MZ pair with one unknown sex the same in either person order', () => {
    const pair = (unknownFirst: boolean): Person[] => {
      const t1 = person('T1', 'Unknown', true, { twin: { id: 'T2', zygosity: 'MZ' } });
      const t2 = person('T2', 'Male', false, { twin: { id: 'T1', zygosity: 'MZ' } });
      return unknownFirst ? [t1, t2] : [t2, t1];
    };
    const solverConfig = config({ allele_freq_q: 0.1, penetrance: 0.8, phenocopy_rate: 0.05 });
    for (const mode of [
      'XLinkedDominant',
      'XLinkedRecessive',
      'YLinked',
    ] as InheritanceMode[]) {
      const first = modeReport(pair(true), solverConfig, mode);
      const second = modeReport(pair(false), solverConfig, mode);
      expect(first.logLikelihood, mode).toBeCloseTo(second.logLikelihood, 12);
      expect(first.validAssignments, mode).toBe(second.validAssignments);
    }
    // The shared zygote's sex is the known co-twin's: reading the unknown
    // member as that sex must not change a sex-linked likelihood.
    const unknown = modeReport(pair(true), solverConfig, 'XLinkedRecessive');
    const male = modeReport(
      pair(true).map((p) => (p.id === 'T1' ? { ...p, sex: 'Male' as const } : p)),
      solverConfig,
      'XLinkedRecessive',
    );
    expect(unknown.logLikelihood).toBeCloseTo(male.logLikelihood, 12);
  });

  it('reads an MZ pair with both sexes unknown the same in either person order', () => {
    // With both members unknown there is no recorded sex to prefer: the base
    // factor to skip is chosen by index, so reversing the cast order must not
    // change a single number.
    const pair = (reversed: boolean): Person[] => {
      const t1 = person('T1', 'Unknown', true, { twin: { id: 'T2', zygosity: 'MZ' } });
      const t2 = person('T2', 'Unknown', false, { twin: { id: 'T1', zygosity: 'MZ' } });
      return reversed ? [t2, t1] : [t1, t2];
    };
    const solverConfig = config({ allele_freq_q: 0.1, penetrance: 0.8, phenocopy_rate: 0.05 });
    for (const mode of [
      'AutosomalDominant',
      'XLinkedRecessive',
      'YLinked',
    ] as InheritanceMode[]) {
      const first = modeReport(pair(false), solverConfig, mode, 'T1');
      const second = modeReport(pair(true), solverConfig, mode, 'T1');
      expect(first.logLikelihood, mode).toBeCloseTo(second.logLikelihood, 12);
      expect(first.validAssignments, mode).toBe(second.validAssignments);
    }
  });

  it('reads MZ sexes through the parental role, as the solver does', () => {
    // T2 is declared unknown but is the mother of C, so the solve reads her as
    // a woman while T1 is a man. Validating the declared field kept them MZ
    // (no opposite-sex warning) and built an all-zero equality factor between a
    // male genotype space and an unknown one on X-linked models.
    const persons = [
      person('F', 'Male', false),
      person('M', 'Female', false),
      person('T1', 'Male', true, {
        mother_id: 'M',
        father_id: 'F',
        twin: { id: 'T2', zygosity: 'MZ' },
      }),
      person('T2', 'Unknown', false, {
        mother_id: 'M',
        father_id: 'F',
        twin: { id: 'T1', zygosity: 'MZ' },
      }),
      person('C', 'Male', true, { mother_id: 'T2' }),
    ];
    expect(validatePedigree(persons)).toContain(
      'T1 and T2 are recorded as monozygotic twins but have different sexes; read as dizygotic.',
    );
    const asDz = persons.map((entry) =>
      entry.twin ? { ...entry, twin: { ...entry.twin, zygosity: 'DZ' as const } } : entry,
    );
    const solverConfig = config({ allele_freq_q: 0.1 });
    for (const mode of ['XLinkedRecessive', 'XLinkedDominant', 'YLinked'] as InheritanceMode[]) {
      const mz = modeReport(persons, solverConfig, mode, 'T1');
      const dz = modeReport(asDz, solverConfig, mode, 'T1');
      expect(mz.logLikelihood, mode).toBeCloseTo(dz.logLikelihood, 12);
      expect(mz.validAssignments, mode).toBe(dz.validAssignments);
    }
  });

  it('refuses a twin pair that is also a couple', () => {
    const persons = [
      person('T1', 'Male', true, { twin: { id: 'T2', zygosity: 'MZ' } }),
      person('T2', 'Female', false, { twin: { id: 'T1', zygosity: 'MZ' } }),
    ];
    const { pairs, warnings } = twinLinks(persons, [['T1', 'T2']]);
    expect(warnings).toContain('T1 and T2 are recorded as twins but also as partners.');
    expect(pairs).toEqual([]);
  });

  it('reports self, dangling, one-sided and multiple links', () => {
    expect(validatePedigree([person('A', 'Male', true, { twin: { id: 'A', zygosity: 'MZ' } })])).toContain(
      'A is recorded as their own twin.',
    );
    expect(validatePedigree([person('A', 'Male', true, { twin: { id: 'ghost', zygosity: 'MZ' } })])).toContain(
      'A references a twin that is not in the pedigree (ghost).',
    );
    expect(
      validatePedigree([
        person('A', 'Male', true, { twin: { id: 'B', zygosity: 'MZ' } }),
        person('B', 'Male', false),
      ]),
    ).toContain('A is recorded as the twin of B, but B does not record A as a twin.');
    const multiple = [
      person('A', 'Male', true, { twin: { id: 'B', zygosity: 'MZ' } }),
      person('B', 'Male', false, { twin: { id: 'A', zygosity: 'MZ' } }),
      person('C', 'Male', false, { twin: { id: 'B', zygosity: 'MZ' } }),
    ];
    expect(validatePedigree(multiple)).toContain(
      'B is recorded as the twin of more than one person (A, C).',
    );
    expect(twinLinks(multiple).pairs).toEqual([]);
  });

  it('counts only MZ twins as connected evidence when they have no parents', () => {
    // DZ twins are ordinary siblings: with no drawn parents they are as
    // unrelated as two strangers, and their phenotypes must not bias the
    // model comparison.
    const dz = [
      person('T1', 'Male', true, { twin: { id: 'T2', zygosity: 'DZ' } }),
      person('T2', 'Female', false, { twin: { id: 'T1', zygosity: 'DZ' } }),
    ];
    expect([...corePhenotypeIds(dz)]).toEqual([]);
    // MZ twins share one genotype, so they are one connected unit.
    expect([...corePhenotypeIds(mzPair())].sort()).toEqual(['T1', 'T2']);
  });

  it('does not warn about a valid DZ pair of opposite sexes', () => {
    const persons = [
      person('T1', 'Male', true, { twin: { id: 'T2', zygosity: 'DZ' } }),
      person('T2', 'Female', false, { twin: { id: 'T1', zygosity: 'DZ' } }),
    ];
    expect(twinLinks(persons).warnings).toEqual([]);
    expect(twinLinks(persons).pairs).toEqual([{ a: 'T1', b: 'T2', zygosity: 'DZ' }]);
  });
});
