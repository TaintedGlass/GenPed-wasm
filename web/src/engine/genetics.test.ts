import { at } from '../utils/at';
import { describe, expect, it } from 'vitest';
import {
  analyzePedigree,
  clampConfig,
  formatValidAssignments,
  founderPrior,
  refusedSelection,
  genotypesFor,
  validatePedigree,
  MAX_EXACT_ASSIGNMENTS,
  mzTwinSexConflict,
  mzTwinSexConflictHint,
  twinLinks,
} from './genetics';
import { partnerIds } from './relationships';
import { peel, type PeelModel } from './peeling';
import { PRESETS } from './presets';
import {
  DEFAULT_CONFIG,
  type PedigreeInput,
  type Person,
  type SolverConfig,
} from '../types/genetics';
import { modeStatusOf } from '../utils/modeStatus';

function p(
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

function run(persons: Person[], config: Partial<SolverConfig> = {}, target?: string) {
  return analyzePedigree({
    schema_version: 1,
    persons,
    config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001, ...config },
    target_individual_id: target ?? null,
  });
}

function status(report: ReturnType<typeof run>, mode: string) {
  const entry = report.modes.find((m) => m.mode === mode);
  return entry ? modeStatusOf(entry) : undefined;
}

describe('inheritance screening', () => {
  it('rules out autosomal dominant for an affected child of two unaffected parents', () => {
    const report = run([
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('C', 'Male', true, 'M', 'F'),
    ]);
    expect(status(report, 'AutosomalDominant')).toBe('RuledOut');
    expect(status(report, 'AutosomalRecessive')).toBe('Compatible');
    expect(status(report, 'XLinkedDominant')).toBe('RuledOut');
    const ad = report.modes.find((m) => m.mode === 'AutosomalDominant')!;
    expect(ad.conflicts).toEqual(expect.arrayContaining(['F', 'M', 'C']));
    expect(ad.explanation).toMatch(/contradiction|double-check/i);
  });

  it('rules out X-linked recessive for an affected daughter of an unaffected father', () => {
    const report = run([
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('D', 'Female', true, 'M', 'F'),
    ]);
    expect(status(report, 'XLinkedRecessive')).toBe('RuledOut');
    expect(status(report, 'XLinkedDominant')).toBe('RuledOut');
    const xlr = report.modes.find((m) => m.mode === 'XLinkedRecessive')!;
    expect(xlr.conflicts).toContain('F');
  });

  it('rules out X-linked dominant when an affected father has an unaffected daughter', () => {
    const report = run([
      p('F', 'Male', true),
      p('M', 'Female', false),
      p('D', 'Female', false, 'M', 'F'),
    ]);
    expect(status(report, 'XLinkedDominant')).toBe('RuledOut');
    expect(status(report, 'XLinkedRecessive')).toBe('Compatible');
  });

  it('accepts Y-linked transmission and rejects a father-to-daughter pattern', () => {
    const report = run([
      p('F', 'Male', true),
      p('M', 'Female', false),
      p('S', 'Male', true, 'M', 'F'),
      p('D', 'Female', false, 'M', 'F'),
    ]);
    expect(status(report, 'YLinked')).toBe('Compatible');
    expect(status(report, 'XLinkedDominant')).toBe('RuledOut');
    expect(status(report, 'Mitochondrial')).toBe('RuledOut');
  });

  it('accepts X-linked dominant father-to-daughter transmission with an unaffected son', () => {
    const report = run([
      p('F', 'Male', true),
      p('M', 'Female', false),
      p('D', 'Female', true, 'M', 'F'),
      p('S', 'Male', false, 'M', 'F'),
    ]);
    expect(status(report, 'XLinkedDominant')).toBe('Compatible');
    expect(status(report, 'XLinkedRecessive')).toBe('Compatible');
  });

  it('accepts maternal mitochondrial transmission and rejects paternal transmission', () => {
    const fit = run([
      p('M', 'Female', true),
      p('F', 'Male', false),
      p('S', 'Male', true, 'M', 'F'),
      p('D', 'Female', true, 'M', 'F'),
    ]);
    expect(status(fit, 'Mitochondrial')).toBe('Compatible');

    const fail = run([
      p('M', 'Female', false),
      p('F', 'Male', true),
      p('S', 'Male', true, 'M', 'F'),
    ]);
    expect(status(fail, 'Mitochondrial')).toBe('RuledOut');
  });
});

describe('posterior genotype engine', () => {
  it('returns the classic 2/3 carrier risk for an unaffected sibling of an AR proband', () => {
    const report = run(
      [
        p('F', 'Male', false),
        p('M', 'Female', false),
        p('A', 'Male', true, 'M', 'F'),
        p('S', 'Female', false, 'M', 'F'),
      ],
      { allele_freq_q: 0.000001 },
      'S',
    );
    const ar = report.modes.find((m) => m.mode === 'AutosomalRecessive')!;
    expect(ar.target).toBeDefined();
    const carrier = ar.target!.posteriors.find((g) => g.genotype === 'Aa')!;
    expect(carrier.prob).toBeCloseTo(2 / 3, 3);
    expect(ar.target!.carrierRisk).toBeCloseTo(2 / 3, 3);
  });

  it('keeps posterior probabilities normalised', () => {
    const report = run(
      [
        p('F', 'Male', false),
        p('M', 'Female', false),
        p('A', 'Male', true, 'M', 'F'),
        p('S', 'Female', false, 'M', 'F'),
      ],
      {},
      'S',
    );
    for (const mode of report.modes.filter((m) => m.currentFeasible)) {
      const sum = mode.target?.posteriors.reduce((acc, g) => acc + g.prob, 0) ?? 0;
      expect(sum).toBeCloseTo(1, 6);
    }
  });

  it('turns a strict contradiction into a conditional verdict when de novo mutation is allowed', () => {
    const persons = [
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('C', 'Male', true, 'M', 'F'),
    ];
    const strict = run(persons);
    expect(status(strict, 'AutosomalDominant')).toBe('RuledOut');

    const withMutation = run(persons, { de_novo_rate: 0.01 });
    const ad = withMutation.modes.find((m) => m.mode === 'AutosomalDominant')!;
    expect(ad.strictFeasible).toBe(false);
    expect(modeStatusOf(ad)).toBe('PossibleWithIncompletePenetranceOrDeNovo');
    expect(ad.explanation).toMatch(/de novo/i);
  });

  it('uses incomplete penetrance to explain an affected child of unaffected parents', () => {
    const persons = [
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('C', 'Male', true, 'M', 'F'),
    ];
    const report = run(persons, { penetrance: 0.5 });
    const ad = report.modes.find((m) => m.mode === 'AutosomalDominant')!;
    expect(modeStatusOf(ad)).toBe('PossibleWithIncompletePenetranceOrDeNovo');
  });

  it('gives an unaffected daughter of an XLR carrier mother a 50% carrier risk', () => {
    const report = run(
      [
        p('F', 'Male', false),
        p('M', 'Female', false),
        p('A', 'Male', true, 'M', 'F'),
        p('D', 'Female', false, 'M', 'F'),
      ],
      { allele_freq_q: 0.000001 },
      'D',
    );
    const xlr = report.modes.find((m) => m.mode === 'XLinkedRecessive')!;
    const carrier = xlr.target!.posteriors.find((g) => g.genotype === 'Aa')!;
    expect(carrier.prob).toBeCloseTo(0.5, 6);
    expect(xlr.target!.carrierRisk).toBeCloseTo(0.5, 6);
  });

  it('computes a 25% offspring risk for two inferred AR carriers', () => {
    const report = run(
      [
        p('F', 'Male', false),
        p('M', 'Female', false),
        p('A', 'Male', true, 'M', 'F'),
      ],
      { allele_freq_q: 0.000001 },
      'F',
    );
    const ar = report.modes.find((m) => m.mode === 'AutosomalRecessive')!;
    expect(ar.couple).toBeDefined();
    expect(ar.couple!.childRisk.son).toBeCloseTo(0.25, 3);
    expect(ar.couple!.childRisk.daughter).toBeCloseTo(0.25, 3);
  });

  it('handles empty and single-person pedigrees without throwing', () => {
    const empty = run([]);
    expect(empty.modes).toHaveLength(6);
    expect(empty.warnings.length).toBeGreaterThan(0);

    const single = run([p('S', 'Unknown', false)]);
    expect(single.modes).toHaveLength(6);
  });
});

describe('validation', () => {
  it('warns about dangling parent references without crashing', () => {
    const report = run([p('C', 'Male', true, 'missing-mother', 'missing-father')]);
    expect(report.warnings.some((w) => w.includes('not in the pedigree'))).toBe(true);
  });
});

describe('partner links', () => {
  it('finds partners from shared children and from explicit links', () => {
    const persons = [
      p('A', 'Male', false),
      p('B', 'Female', false),
      p('C', 'Unknown', false, 'B', 'A'),
      p('D', 'Male', false),
    ];
    expect(partnerIds(persons, [], 'A')).toEqual(['B']);
    expect(partnerIds(persons, ['A|D'], 'A')).toEqual(expect.arrayContaining(['B', 'D']));
    expect(partnerIds(persons, ['A|D'], 'D')).toEqual(['A']);
  });

  it('gives an explicitly linked couple an offspring risk', () => {
    const report = analyzePedigree({
      schema_version: 1,
      persons: [p('A', 'Male', true), p('B', 'Female', false)],
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.000001 },
      target_individual_id: 'A',
      couples: [['A', 'B']],
    });
    const ar = report.modes.find((m) => m.mode === 'AutosomalRecessive')!;
    expect(ar.couple).toBeDefined();
    expect(ar.couple!.partnerId).toBe('B');
  });

  it('reports the partner the caller asked for when a person has several', () => {
    const report = analyzePedigree({
      schema_version: 1,
      persons: [p('A', 'Male', false), p('B', 'Female', false), p('C', 'Female', false)],
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.000001 },
      target_individual_id: 'A',
      target_partner_id: 'C',
      couples: [
        ['A', 'B'],
        ['A', 'C'],
      ],
    });
    const ar = report.modes.find((m) => m.mode === 'AutosomalRecessive')!;
    expect(ar.couple!.partnerId).toBe('C');
  });

  it('warns about an explicit same-sex couple and gives it no offspring risk', () => {
    for (const [sexA, sexB] of [
      ['Male', 'Male'],
      ['Female', 'Female'],
    ] as const) {
      const report = analyzePedigree({
        schema_version: 1,
        persons: [p('A', sexA, false), p('B', sexB, false)],
        config: { ...DEFAULT_CONFIG },
        target_individual_id: 'A',
        couples: [['A', 'B']],
      });
      expect(report.warnings).toContain(
        'A and B are linked as partners but cannot reproduce.',
      );
      for (const mode of report.modes) {
        expect(mode.couple, mode.mode).toBeDefined();
        expect(mode.couple!.childRisk, mode.mode).toEqual({
          son: 0,
          daughter: 0,
          carrierSon: 0,
          carrierDaughter: 0,
        });
      }
    }
  });

  it('restricts an unknown-sex partner to genotypes their role can hold', () => {
    // A is the target and B the male partner, so A is the mother. When A's sex
    // is unknown the joint holds male X-linked genotypes as well; a mother
    // cannot be AY, so those entries must not feed the offspring risk. With
    // them dropped the answer is the same as declaring A female (the unknown
    // prior differs only by the half-sex factor, which the risk normalises
    // away).
    const solve = (sex: Person['sex']) =>
      analyzePedigree({
        schema_version: 1,
        persons: [p('A', sex, false), p('B', 'Male', false)],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target_individual_id: 'A',
        couples: [['A', 'B']],
      });
    const unknown = solve('Unknown');
    const female = solve('Female');
    for (const id of ['XLinkedDominant', 'XLinkedRecessive', 'YLinked'] as const) {
      const a = unknown.modes.find((m) => m.mode === id)!.couple!.childRisk;
      const b = female.modes.find((m) => m.mode === id)!.couple!.childRisk;
      expect(a.son, `${id} son`).toBeCloseTo(b.son, 9);
      expect(a.daughter, `${id} daughter`).toBeCloseTo(b.daughter, 9);
      expect(a.carrierSon, `${id} carrier son`).toBeCloseTo(b.carrierSon, 9);
      expect(a.carrierDaughter, `${id} carrier daughter`).toBeCloseTo(b.carrierDaughter, 9);
    }
  });
});

describe('model posterior', () => {
  it('normalises the model weights to one', () => {
    const report = run([
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('C', 'Male', true, 'M', 'F'),
    ]);
    const total = report.modelPosterior.reduce((sum, m) => sum + m.weight, 0);
    expect(total).toBeCloseTo(1, 6);
    expect(report.modelPosterior).toHaveLength(6);
  });

  it('puts most of the weight on the model the pedigree actually supports', () => {
    const report = run([
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('C', 'Male', true, 'M', 'F'),
    ]);
    const byMode = new Map(report.modelPosterior.map((m) => [m.mode, m.weight]));
    const ar = byMode.get('AutosomalRecessive') ?? 0;
    const ad = byMode.get('AutosomalDominant') ?? 0;
    expect(ar).toBeGreaterThan(ad);
    expect(ar).toBeGreaterThan(0);
  });

  it('gives a ruled-out model zero weight', () => {
    const report = run([
      p('F', 'Male', true),
      p('M', 'Female', false),
      p('D', 'Female', false, 'M', 'F'),
    ]);
    const byMode = new Map(report.modelPosterior.map((m) => [m.mode, m.weight]));
    expect(byMode.get('XLinkedDominant')).toBe(0);
  });

  it('gives a ruled-out mode no weight even when its core-only likelihood is finite', () => {
    // Both people are outside the connected structure, so the model-comparison
    // likelihood ignores their phenotypes and stays finite. Y-linked is still
    // impossible for an affected female, and the posterior must agree.
    const report = run([p('F', 'Male', false), p('M', 'Female', true)]);
    const yl = report.modes.find((m) => m.mode === 'YLinked')!;
    expect(modeStatusOf(yl)).toBe('RuledOut');
    expect(Number.isFinite(yl.logLikelihood)).toBe(true);
    expect(report.modelPosterior.find((m) => m.mode === 'YLinked')!.weight).toBe(0);
  });
});

describe('likelihood', () => {
  it('is exactly one when nothing is observed', () => {
    // An unrelated person with no relatives carries no evidence about
    // segregation, so the likelihood of the observed phenotypes is one.
    const report = analyzePedigree({
      schema_version: 1,
      persons: [p('S', 'Male', false)],
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
    });
    for (const mode of report.modes) {
      expect(Math.exp(mode.logLikelihood)).toBeCloseTo(1, 6);
    }
  });

  it('ignores people outside the connected structure', () => {
    // Adding an unaffected person with no relatives must not move the model
    // posterior at all.
    const core = [
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('C', 'Male', true, 'M', 'F'),
    ];
    const withOutsider = [...core, p('X', 'Male', false)];
    const a = run(core);
    const b = run(withOutsider);
    for (let i = 0; i < a.modelPosterior.length; i += 1) {
      expect(at(b.modelPosterior, i).weight).toBeCloseTo(at(a.modelPosterior, i).weight, 8);
    }
  });

  it('is a genuine likelihood, never above one', () => {
    const report = run([
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('C', 'Unknown', false, 'M', 'F'),
    ]);
    for (const mode of report.modes) {
      expect(Math.exp(mode.logLikelihood)).toBeLessThanOrEqual(1 + 1e-9);
      expect(Math.exp(mode.logLikelihood)).toBeGreaterThan(0);
    }
  });
});

describe('unknown sex', () => {
  it('marginalises over the sex instead of guessing one', () => {
    // An affected child of unknown sex may be male, so X-linked recessive is
    // still possible: the engine must not rule it out by assuming female.
    const report = run([
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('C', 'Unknown', true, 'M', 'F'),
    ]);
    expect(status(report, 'XLinkedRecessive')).toBe('Compatible');
    // An affected son of two unaffected parents needs two carriers under
    // autosomal recessive but only one under X-linked recessive, so the
    // X-linked reading is the more likely of the two.
    const byMode = new Map(report.modelPosterior.map((m) => [m.mode, m.weight]));
    expect(byMode.get('XLinkedRecessive') ?? 0).toBeGreaterThan(
      byMode.get('AutosomalRecessive') ?? 0,
    );
  });

  it('puts the unknown-sex likelihood between the male and female readings', () => {
    const base = [p('F', 'Male', false), p('M', 'Female', false)];
    const config = { ...DEFAULT_CONFIG, allele_freq_q: 0.001 };
    const unknown = analyzePedigree({
      schema_version: 1,
      persons: [...base, p('C', 'Unknown', true, 'M', 'F')],
      config,
    });
    const male = analyzePedigree({
      schema_version: 1,
      persons: [...base, p('C', 'Male', true, 'M', 'F')],
      config,
    });
    const xlr = (r: typeof unknown) =>
      r.modes.find((m) => m.mode === 'XLinkedRecessive')!.logLikelihood;
    // The unknown reading can only be as likely as the better of the two
    // readings, and never better than the male reading on its own.
    expect(xlr(unknown)).toBeLessThan(xlr(male));
    // The female reading is impossible, so the mixture is strictly worse.
    expect(xlr(unknown)).toBeLessThan(0);
  });

  it('rules out X-linked recessive when the unknown-sex child is female', () => {
    // The same pedigree with the child's sex recorded as female: now the
    // X-linked recessive explanation is impossible, because she would need an
    // affected father.
    const report = run([
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('C', 'Female', true, 'M', 'F'),
    ]);
    expect(status(report, 'XLinkedRecessive')).toBe('RuledOut');
    expect(status(report, 'AutosomalRecessive')).toBe('Compatible');
  });

  it('keeps the likelihood of the two readings together at one unit of prior', () => {
    // A founder of unknown sex and no phenotype must contribute exactly one,
    // not one per sex reading.
    const report = analyzePedigree({
      schema_version: 1,
      persons: [p('S', 'Unknown', false)],
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
    });
    for (const mode of report.modes) {
      expect(Math.exp(mode.logLikelihood)).toBeCloseTo(1, 6);
    }
  });

  it('rules out Y-linked for an affected female', () => {
    const report = run([p('F', 'Male', false), p('M', 'Female', true)]);
    expect(status(report, 'YLinked')).toBe('RuledOut');
  });

  it('does not let a female parent transmit a Y allele', () => {
    // With no father and q = 0, an affected son (aY) has no source for his Y:
    // the mother is female and carries none. If her '--' genotype were fed to
    // the Y transmission, its fallback allele split would make this feasible.
    const report = analyzePedigree({
      schema_version: 1,
      persons: [p('M', 'Female', false), p('S', 'Male', true, 'M', null)],
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0 },
    });
    expect(status(report, 'YLinked')).toBe('RuledOut');
  });

  it('reads a parent’s sex from the recorded role, not the declaration', () => {
    // F is a father whose declared sex is unknown. He must be solved as a man:
    // the mixed X-linked space would give him female genotypes too, changing
    // the likelihood even though only his Y reaches a son.
    const persons = (fatherSex: Person['sex']) => [
      p('F', fatherSex, false),
      p('M', 'Female', false),
      p('S', 'Male', true, 'M', 'F'),
    ];
    const unknown = run(persons('Unknown'));
    const male = run(persons('Male'));
    const xlr = (report: typeof unknown) =>
      report.modes.find((m) => m.mode === 'XLinkedRecessive')!;
    const father = xlr(unknown).individuals.find((i) => i.id === 'F')!;
    expect(father.posteriors.map((g) => g.genotype)).toEqual(['AY', 'aY']);
    expect(xlr(unknown).logLikelihood).toBe(xlr(male).logLikelihood);
  });

  it('warns when a person is recorded in conflicting roles', () => {
    const report = run([
      p('A', 'Unknown', false),
      p('B', 'Unknown', false),
      p('C1', 'Male', false, 'A', 'B'),
      p('C2', 'Male', false, 'B', 'A'),
    ]);
    expect(report.warnings.some((w) => w.includes('both a mother and a father'))).toBe(true);
  });

  it('warns when a parent role contradicts the declared sex', () => {
    const report = run([
      p('F', 'Female', false),
      p('M', 'Female', false),
      p('C', 'Male', false, 'M', 'F'),
    ]);
    expect(report.warnings.some((w) => w.includes('father but is female'))).toBe(true);
  });
});

describe('single parents', () => {
  it('handles a child with only a father', () => {
    const report = run([p('F', 'Male', false), p('C', 'Unknown', true, null, 'F')]);
    expect(report.modes).toHaveLength(6);
    expect(status(report, 'AutosomalDominant')).toBe('Compatible');
  });

  it('handles a child with only a mother', () => {
    const report = run([p('M', 'Female', false), p('C', 'Unknown', true, 'M', null)]);
    expect(report.modes).toHaveLength(6);
    // The models that do not depend on the missing parent stay usable.
    for (const mode of report.modes.filter((m) => m.mode !== 'Mitochondrial')) {
      expect(Number.isFinite(mode.logLikelihood)).toBe(true);
    }
    // Mitochondrial is impossible: the only mother is unaffected.
    const mt = report.modes.find((m) => m.mode === 'Mitochondrial')!;
    expect(modeStatusOf(mt)).toBe('RuledOut');
  });
});

describe('per-individual posteriors', () => {
  it('reports a genotype distribution for every person in the pedigree', () => {
    const report = run([
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('A', 'Male', true, 'M', 'F'),
      p('S', 'Female', false, 'M', 'F'),
    ]);
    const ar = report.modes.find((m) => m.mode === 'AutosomalRecessive')!;
    expect(ar.individuals).toHaveLength(4);
    for (const entry of ar.individuals) {
      const sum = entry.posteriors.reduce((acc, g) => acc + g.prob, 0);
      expect(sum).toBeCloseTo(1, 6);
    }
    const sibling = ar.individuals.find((i) => i.id === 'S')!;
    const carrier = sibling.posteriors.find((g) => g.genotype === 'Aa')!;
    expect(carrier.prob).toBeCloseTo(2 / 3, 3);
  });

  it('scores how much the selected person’s own phenotype favours each model', () => {
    const family = [
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('S', 'Male', true, 'M', 'F'),
      p('D', 'Female', false, 'M', 'F'),
    ];
    const son = at(run(family, {}, 'S').targetModelPosterior, 0);
    const father = at(run(family, {}, 'F').targetModelPosterior, 0);
    expect(son.informative).toBe(true);
    expect(father.informative).toBe(true);
    const weight = (entry: typeof son, mode: string) => {
      const found = entry.posterior.find((item) => item.mode === mode);
      if (!found) throw new Error(`no posterior for ${mode}`);
      return found.weight;
    };
    // The affected son is much stronger evidence for X-linked recessive than
    // his unaffected father is, even though the pedigree verdict is shared.
    expect(weight(son, 'XLinkedRecessive')).toBeGreaterThan(
      weight(father, 'XLinkedRecessive'),
    );
    expect(weight(son, 'XLinkedRecessive')).toBeGreaterThan(0.9);
    for (const entry of [son, father]) {
      const total = entry.posterior.reduce((sum, item) => sum + item.weight, 0);
      expect(total).toBeCloseTo(1, 6);
    }
  });

  it('gives a model the family has ruled out no individual weight', () => {
    const report = run(
      [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')],
      {},
      'C',
    );
    const child = at(report.targetModelPosterior, 0);
    expect(child.id).toBe('C');
    expect(
      at(
        child.posterior.filter((item) => item.mode === 'AutosomalDominant'),
        0,
      ).weight,
    ).toBe(0);
  });

  it('marks a person with no parent or child as carrying no segregation evidence', () => {
    const lone = at(run([p('L', 'Female', false)], {}, 'L').targetModelPosterior, 0);
    expect(lone.informative).toBe(false);
    const weights = lone.posterior.map((entry) => entry.weight);
    for (const weight of weights) expect(weight).toBeCloseTo(at(weights, 0), 8);
  });

  it('omits the evidence when no person is selected', () => {
    const report = run([p('F', 'Male', false), p('M', 'Female', false)]);
    expect(report.targetModelPosterior).toEqual([]);
  });
});

describe('conflict attribution', () => {
  it('names the individuals whose phenotype alone breaks a model', () => {
    const report = run([
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('D', 'Female', true, 'M', 'F'),
    ]);
    const xlr = report.modes.find((m) => m.mode === 'XLinkedRecessive')!;
    expect(xlr.conflicts.length).toBeGreaterThan(0);
  });

  it('names every phenotype that alone explains a contradiction', () => {
    // Two affected sons of two unaffected parents: under autosomal dominance
    // either parent alone may carry the allele, so each is individually
    // load-bearing and both are named. Under X-linked dominance only the
    // mother matters (a son takes his X from her), so she alone is named.
    const report = run([
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('C1', 'Male', true, 'M', 'F'),
      p('C2', 'Male', true, 'M', 'F'),
    ]);
    const ad = report.modes.find((m) => m.mode === 'AutosomalDominant')!;
    expect(modeStatusOf(ad)).toBe('RuledOut');
    expect(ad.conflicts).toEqual(['F', 'M']);
    const xld = report.modes.find((m) => m.mode === 'XLinkedDominant')!;
    expect(modeStatusOf(xld)).toBe('RuledOut');
    expect(xld.conflicts).toEqual(['M']);
  });

  it('names a pair when no single phenotype is enough', () => {
    // Two independent trios: relaxing one contradiction leaves the other, so
    // the search has to widen to a pair. Both affected sons are named, and the
    // attribution is tested rather than a fallback list.
    const report = run([
      p('F1', 'Male', false),
      p('M1', 'Female', false),
      p('C1', 'Male', true, 'M1', 'F1'),
      p('F2', 'Male', false),
      p('M2', 'Female', false),
      p('C2', 'Male', true, 'M2', 'F2'),
    ]);
    const ad = report.modes.find((m) => m.mode === 'AutosomalDominant')!;
    expect(modeStatusOf(ad)).toBe('RuledOut');
    expect(ad.conflicts).toEqual(['C1', 'C2']);
    expect(ad.explanation).not.toContain('approximate');
  });
});

describe('presets', () => {
  it('analyses every preset without throwing and returns six models', () => {
    for (const preset of PRESETS) {
      const report = analyzePedigree({
        schema_version: 1,
        persons: preset.persons,
        config: preset.config,
        target_individual_id: preset.probandId,
      });
      expect(report.modes).toHaveLength(6);
      const total = report.modelPosterior.reduce((sum, m) => sum + m.weight, 0);
      expect(total).toBeCloseTo(1, 6);
    }
  });

  it('keeps the expected teaching verdict for each preset', () => {
    const expected: Record<string, { mode: string; status: string }> = {
      'ar-skip': { mode: 'AutosomalRecessive', status: 'Compatible' },
      'xlr-hemophilia': { mode: 'XLinkedRecessive', status: 'Compatible' },
      xld: { mode: 'XLinkedDominant', status: 'Compatible' },
      ylinked: { mode: 'YLinked', status: 'Compatible' },
      mitochondrial: { mode: 'Mitochondrial', status: 'Compatible' },
      consanguineous: { mode: 'AutosomalRecessive', status: 'Compatible' },
    };
    for (const [id, want] of Object.entries(expected)) {
      const preset = PRESETS.find((item) => item.id === id)!;
      const report = analyzePedigree({
        schema_version: 1,
        persons: preset.persons,
        config: preset.config,
        target_individual_id: preset.probandId,
      });
      expect(status(report, want.mode), `${id} / ${want.mode}`).toBe(want.status);
    }
  });

  it('rules out autosomal dominant in the recessive preset', () => {
    const preset = PRESETS.find((item) => item.id === 'ar-skip')!;
    const report = analyzePedigree({
      schema_version: 1,
      persons: preset.persons,
      config: preset.config,
    });
    expect(status(report, 'AutosomalDominant')).toBe('RuledOut');
  });

  it('gives every teaching preset the highest model posterior', () => {
    for (const preset of PRESETS) {
      const report = analyzePedigree({
        schema_version: 1,
        persons: preset.persons,
        config: preset.config,
        target_individual_id: preset.probandId,
      });
      const sorted = [...report.modelPosterior].sort((a, b) => b.weight - a.weight);
      // The starter trio carries no phenotype at all, so no model wins it;
      // every teaching preset names a model that should lead.
      if (preset.id === 'starter') continue;
      expect(at(sorted, 0).mode, `${preset.id} posterior order`).toBe(preset.focusMode);
    }
  });

  it('leaves the starter trio open, with no model clearly ahead', () => {
    const preset = PRESETS.find((item) => item.id === 'starter')!;
    const report = analyzePedigree({
      schema_version: 1,
      persons: preset.persons,
      config: preset.config,
    });
    const sorted = [...report.modelPosterior].sort((a, b) => b.weight - a.weight);
    expect(at(sorted, 0).weight).toBeLessThan(0.4);
    expect(report.modes.every((m) => modeStatusOf(m) === 'Compatible')).toBe(true);
  });
});

describe('unrecorded phenotype', () => {
  // Regression guard: the field used to be a plain boolean defaulting to
  // false, which made "we never asked" read as "unaffected" and silently
  // favoured every recessive model.
  const trio = (affected: boolean | null) => [
    p('f', 'Male', affected, null, null),
    p('m', 'Female', affected, null, null),
    p('c', 'Male', affected, 'm', 'f'),
  ];

  it('rules nothing out and keeps every model at likelihood one when no phenotype was recorded', () => {
    const report = run(trio(null));
    expect(report.modes.map((m) => modeStatusOf(m))).toEqual(
      report.modes.map(() => 'Compatible'),
    );
    // No phenotype is evidence for nothing, so the pedigree likelihood is the
    // sum of a probability distribution: exactly one in every model. Reading
    // null as "unaffected" would multiply in (1 - penetrance) terms and push
    // every mode below one - the regression this guards.
    for (const mode of report.modes) {
      expect(mode.logLikelihood, `${mode.mode} null phenotype`).toBeCloseTo(0, 12);
    }
    const unaffected = run(trio(false));
    for (const mode of unaffected.modes) {
      expect(mode.logLikelihood, `${mode.mode} unaffected`).toBeLessThan(0);
    }
    // Equal likelihoods leave the model posterior flat, one sixth each.
    for (const entry of report.modelPosterior) expect(entry.weight).toBeCloseTo(1 / 6, 12);
  });

  it('still rules out dominant inheritance once the phenotypes are known', () => {
    const report = run([
      p('f', 'Male', false, null, null),
      p('m', 'Female', false, null, null),
      p('c', 'Male', true, 'm', 'f'),
    ]);
    expect(status(report, 'AutosomalDominant')).toBe('RuledOut');
  });
});

describe('likelihood-only peels', () => {
  it('returns the same likelihood without solving the marginals or the count', () => {
    const persons = [p('A', 'Male', false), p('B', 'Female', false)];
    const model: PeelModel = {
      stateSpace: () => ['A', 'a'],
      baseWeight: () => 1,
      phenotypeWeight: () => 1,
    };
    const full = peel(persons, model, {
      accumulate: ['A'],
      accumulateJoint: ['A', 'B'],
    });
    const cheap = peel(persons, model, { likelihoodOnly: true });
    expect(cheap.z).toBe(full.z);
    expect(cheap.logZ).toBe(full.logZ);
    expect(cheap.marginals.size).toBe(0);
    expect(cheap.joint.size).toBe(0);
    expect(cheap.validAssignments).toBe(0);
  });
});

describe('selection-only solves', () => {
  it('completes a cached report with the same target sections as a full solve', () => {
    const persons = [
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('S', 'Male', true, 'M', 'F'),
      p('D', 'Female', false, 'M', 'F'),
    ];
    const baseInput = {
      schema_version: 1,
      persons,
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 },
    };
    const base = analyzePedigree(baseInput);
    const targetInput = { ...baseInput, target_individual_id: 'S' };
    const full = analyzePedigree(targetInput);
    const split = analyzePedigree(targetInput, { targetOnlyOf: base });

    expect(split.modes.map((m) => m.mode)).toEqual(full.modes.map((m) => m.mode));
    expect(split.targetModelPosterior).toEqual(full.targetModelPosterior);
    for (let i = 0; i < full.modes.length; i += 1) {
      const want = at(full.modes, i);
      const got = at(split.modes, i);
      // The cached graph evidence is untouched...
      expect(modeStatusOf(got)).toBe(modeStatusOf(want));
      expect(got.conflicts).toEqual(want.conflicts);
      expect(got.explanation).toBe(want.explanation);
      expect(got.logLikelihood).toBe(want.logLikelihood);
      expect(got.validAssignments).toBe(want.validAssignments);
      expect(got.individuals).toEqual(want.individuals);
      // ...and the recomputed selection sections agree with a full solve.
      expect(got.target).toEqual(want.target);
      expect(got.couple).toEqual(want.couple);
    }
  });

  it('marks a refused selection partial while keeping the chart’s finite answer', () => {
    // The Rust cross-check cannot carry this: its wire protocol always asks
    // for a full report, so a selection-only refusal exists only here. The
    // full-report path has no finite truncated answer to fixture (a refused
    // phase always reports TooComplex), but this one keeps the cached verdict.
    const persons = [
      p('F', 'Male', false),
      p('M', 'Female', false),
      p('S', 'Male', true, 'M', 'F'),
      p('D', 'Female', false, 'M', 'F'),
    ];
    const baseInput = {
      schema_version: 1,
      persons,
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 },
    };
    const base = analyzePedigree(baseInput);
    const partial = analyzePedigree(
      { ...baseInput, target_individual_id: 'S' },
      { targetOnlyOf: base, maxFactorEntries: 4 },
    );
    const ar = partial.modes.find((m) => m.mode === 'AutosomalRecessive')!;
    expect(ar.truncated).toBe(true);
    // The chart's own answer is still finite; only the Inspector sections are
    // missing, and they say so instead of showing zeros.
    expect(Number.isFinite(ar.logLikelihood)).toBe(true);
    expect(ar.target).toBeNull();
    expect(ar.couple).toBeNull();
    expect(ar.truncationReason).toMatch(/memory cap/);
    expect(ar.explanation).toBe(base.modes.find((m) => m.mode === 'AutosomalRecessive')!.explanation);
    // A refused selection has no computed target evidence. It used to read as
    // 0 (the best possible value), so the refused AR mode could top the
    // Inspector's per-person posterior.
    const arEntry = partial.targetModelPosterior[0]?.posterior.find(
      (entry) => entry.mode === 'AutosomalRecessive',
    );
    expect(arEntry?.weight).toBe(0);
  });

  it('does not explain a ruled-out mode as consistent under full penetrance', () => {
    // Penetrance 0 makes an affected person impossible under the configured
    // model, while a full-penetrance assignment still fits the phenotype.
    const report = analyzePedigree({
      schema_version: 1,
      persons: [p('A', 'Female', true)],
      config: { ...DEFAULT_CONFIG, penetrance: 0, allele_freq_q: 0.01 },
    });
    expect(report.modes.filter((mode) => mode.strictFeasible).length).toBeGreaterThan(0);
    for (const mode of report.modes) {
      expect(modeStatusOf(mode)).toBe('RuledOut');
      expect(mode.explanation).not.toContain(
        'At least one complete genotype assignment is consistent',
      );
      if (mode.strictFeasible) {
        expect(mode.explanation).toContain('ruled out under the configured parameters');
      }
    }
  });

  it('treats an unreadable per-call error rate as absent, like the Wasm boundary', () => {
    const persons = [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')];
    const input = {
      schema_version: 1,
      persons,
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
    };
    const batch = analyzePedigree({
      ...input,
      marker_evidence: [{ marker_id: 'rs', observed_dosages: { F: 2, C: 1 }, error_rate: 0.2 }],
    });
    const unreadable = analyzePedigree({
      ...input,
      marker_evidence: [
        {
          marker_id: 'rs',
          observed_dosages: { F: 2, C: 1 },
          error_rate: 0.2,
          error_rates: { F: Number.NaN, C: Number.POSITIVE_INFINITY },
        },
      ],
    });
    // NaN used to normalise to 0, a perfect assay, while the boundary dropped
    // it and the Rust side fell back to the batch rate.
    expect(unreadable.modes.map((mode) => mode.logLikelihood)).toEqual(
      batch.modes.map((mode) => mode.logLikelihood),
    );
    // The batch rate is not a perfect assay, so this is not a vacuous equality.
    expect(batch.modes.some((mode) => Number.isFinite(mode.logLikelihood))).toBe(true);
  });

  it('leaves the cached evidence alone when no person is selected', () => {
    const persons = [p('F', 'Male', false), p('M', 'Female', false)];
    const base = analyzePedigree({
      schema_version: 1,
      persons,
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 },
    });
    const split = analyzePedigree(
      { schema_version: 1, persons, config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 } },
      { targetOnlyOf: base },
    );
    expect(split.modes.map((m) => m.target)).toEqual(base.modes.map(() => null));
    expect(split.targetModelPosterior).toEqual([]);
  });

  it('agrees with a full solve for every teaching preset', () => {
    for (const preset of PRESETS) {
      const base = analyzePedigree({
        schema_version: 1,
        persons: preset.persons,
        config: preset.config,
      });
      const input = {
        schema_version: 1,
        persons: preset.persons,
        config: preset.config,
        target_individual_id: preset.probandId,
      };
      const full = analyzePedigree(input);
      const split = analyzePedigree(input, { targetOnlyOf: base });
      expect(split.targetModelPosterior, `${preset.id} target posterior`).toEqual(
        full.targetModelPosterior,
      );
      for (let i = 0; i < full.modes.length; i += 1) {
        const fullMode = at(full.modes, i);
        const splitMode = at(split.modes, i);
        expect(splitMode.target, `${preset.id}/${fullMode.mode} target`).toEqual(
          fullMode.target,
        );
        expect(splitMode.couple, `${preset.id}/${fullMode.mode} couple`).toEqual(
          fullMode.couple,
        );
      }
    }
  });
});

describe('conflict search budget', () => {
  // Two independent dominant contradictions: no single relaxed phenotype can
  // explain both, so with a budget smaller than the family the search stops
  // before it has tested everyone.
  const twoTrios = [
    p('F1', 'Male', false),
    p('M1', 'Female', false),
    p('C1', 'Male', true, 'M1', 'F1'),
    p('F2', 'Male', false),
    p('M2', 'Female', false),
    p('C2', 'Male', true, 'M2', 'F2'),
  ];

  it('returns every affected person and says the attribution is approximate', () => {
    const report = analyzePedigree(
      {
        schema_version: 1,
        persons: twoTrios,
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 },
      },
      { conflictBudget: 2 },
    );
    const ad = report.modes.find((m) => m.mode === 'AutosomalDominant')!;
    expect(modeStatusOf(ad)).toBe('RuledOut');
    expect(ad.conflicts).toEqual(['C1', 'C2']);
    expect(ad.explanation).toContain('conflict attribution is approximate');
  });

  it('names tested individuals without the caveat when the budget is enough', () => {
    const report = analyzePedigree({
      schema_version: 1,
      persons: twoTrios,
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 },
    });
    const ad = report.modes.find((m) => m.mode === 'AutosomalDominant')!;
    expect(ad.conflicts).toEqual(expect.arrayContaining(['C1', 'C2']));
    expect(ad.explanation).not.toContain('approximate');
  });
});

describe('founder inbreeding prior', () => {
  const q = 0.1;
  const diploidModes = ['AutosomalDominant', 'AutosomalRecessive'] as const;

  it('is a probability distribution for F = 0, 0.25 and 1', () => {
    for (const mode of diploidModes) {
      for (const sex of ['Male', 'Female'] as const) {
        for (const f of [0, 0.25, 1]) {
          const total = genotypesFor(mode, sex).reduce(
            (sum, genotype) => sum + founderPrior(mode, sex, genotype, q, f),
            0,
          );
          expect(total, `${mode}/${sex}/F=${f}`).toBeCloseTo(1, 12);
        }
      }
    }
  });

  it('F = 1 makes a recessive founder homozygous', () => {
    expect(founderPrior('AutosomalRecessive', 'Female', 'AA', q, 1)).toBeCloseTo(1 - q, 12);
    expect(founderPrior('AutosomalRecessive', 'Female', 'Aa', q, 1)).toBe(0);
    expect(founderPrior('AutosomalRecessive', 'Female', 'aa', q, 1)).toBeCloseTo(q, 12);
  });

  it('leaves a hemizygous X-linked male unchanged', () => {
    for (const f of [0, 0.25, 1]) {
      expect(founderPrior('XLinkedRecessive', 'Male', 'AY', q, f)).toBeCloseTo(1 - q, 12);
      expect(founderPrior('XLinkedRecessive', 'Male', 'aY', q, f)).toBeCloseTo(q, 12);
    }
  });

  it('keeps the unknown-sex X-linked mixture summing to two before the half', () => {
    for (const f of [0, 0.25, 1]) {
      const total = genotypesFor('XLinkedRecessive', 'Unknown').reduce(
        (sum, genotype) => sum + founderPrior('XLinkedRecessive', 'Unknown', genotype, q, f),
        0,
      );
      expect(total, `F=${f}`).toBeCloseTo(2, 12);
    }
  });

  it('leaves Y-linked and mitochondrial founders unchanged', () => {
    for (const f of [0, 0.25, 1]) {
      expect(founderPrior('YLinked', 'Male', 'AY', q, f)).toBeCloseTo(1 - q, 12);
      expect(founderPrior('YLinked', 'Male', 'aY', q, f)).toBeCloseTo(q, 12);
      expect(founderPrior('Mitochondrial', 'Female', 'A', q, f)).toBeCloseTo(1 - q, 12);
      expect(founderPrior('Mitochondrial', 'Female', 'a', q, f)).toBeCloseTo(q, 12);
    }
  });

  it('clamps F in the config and reads a missing field as off', () => {
    expect(clampConfig(undefined).founder_inbreeding).toBeNull();
    expect(clampConfig({ founder_inbreeding: -1 }).founder_inbreeding).toBe(0);
    expect(clampConfig({ founder_inbreeding: 2 }).founder_inbreeding).toBe(1);
    expect(clampConfig({ founder_inbreeding: Number.NaN }).founder_inbreeding).toBeNull();
  });
});

describe('formatValidAssignments', () => {
  it('prints an exact count below the double limit and a bound above it', () => {
    expect(formatValidAssignments(1234)).toBe('1,234');
    expect(formatValidAssignments(MAX_EXACT_ASSIGNMENTS - 1)).toBe('9,007,199,254,740,991');
    // At 2^53 the double can no longer name the count, so prose stops trying.
    expect(formatValidAssignments(MAX_EXACT_ASSIGNMENTS)).toBe('> 9e15');
    expect(formatValidAssignments(1e19)).toBe('> 9e15');
  });
});

describe('mzTwinSexConflict', () => {
  it('reads sex through the parental role, like the solver', () => {
    // Declared sexes are Female and Unknown: no conflict on the raw form.
    // But the second twin is a father, so the solver reads him as male, and a
    // male/female MZ pair cannot be one zygote.
    const persons = [
      p('T1', 'Female', false),
      p('T2', 'Unknown', false),
      p('C', 'Unknown', true, 'T1', 'T2'),
    ];
    expect(mzTwinSexConflict(at(persons, 0), at(persons, 1), persons)).toBe(true);
    // Two unknown twins have no sex to contradict.
    const unknown = [p('T1', 'Unknown', false), p('T2', 'Unknown', false)];
    expect(mzTwinSexConflict(at(unknown, 0), at(unknown, 1), unknown)).toBe(false);
    // Two declared women do not conflict.
    const women = [p('T1', 'Female', false), p('T2', 'Female', false)];
    expect(mzTwinSexConflict(at(women, 0), at(women, 1), women)).toBe(false);
  });

  it('shows the hint only when both twins declare MZ, as the solver reads it', () => {
    const persons = [
      { ...p('T1', 'Female', false), twin: { id: 'T2', zygosity: 'MZ' } as const },
      { ...p('T2', 'Male', false), twin: { id: 'T1', zygosity: 'MZ' } as const },
    ];
    expect(mzTwinSexConflictHint(at(persons, 0), at(persons, 1), persons)).toBe(true);
    // One side declaring MZ is a DZ pair to the solver: no conflict to hint.
    const halfDeclared: Person[] = [
      { ...at(persons, 0), twin: { id: 'T2', zygosity: 'MZ' } as const },
      { ...at(persons, 1), twin: { id: 'T1', zygosity: 'DZ' } as const },
    ];
    expect(mzTwinSexConflictHint(at(halfDeclared, 0), at(halfDeclared, 1), halfDeclared)).toBe(false);
    expect(
      mzTwinSexConflictHint(
        { ...at(persons, 0), twin: undefined },
        { ...at(persons, 1), twin: undefined },
        persons,
      ),
    ).toBe(false);
  });
});

describe('parent-cycle detection', () => {
  it('handles a 5000-generation chain without a stack overflow', () => {
    // A balance assertion: a recursive walk's depth bound is the engine's
    // call stack (~a few thousand frames), so merely fitting inside one small
    // machine's stack would prove nothing about the next environment. The
    // iterative heap stack has no such bound, and this walks the longest
    // chain the brief asks for.
    const persons: Person[] = [];
    for (let index = 0; index < 5000; index += 1) {
      persons.push(
        p(`g${index}`, index % 2 === 0 ? 'Male' : 'Female', false, null, index > 0 ? `g${index - 1}` : null),
      );
    }
    // The validator walks the whole chain; a recursive walk throws RangeError.
    // (A full solve of 5000 people is a different cost problem — the cycle walk
    // is the unit under test here.)
    let warnings!: string[];
    expect(() => {
      warnings = validatePedigree(persons);
    }).not.toThrow();
    expect(warnings.some((w) => w.includes('contain a cycle'))).toBe(false);
  });

  it('still reports a genuine parent cycle', () => {
    const report = run([
      p('a', 'Male', false, null, 'b'),
      p('b', 'Female', false, null, 'a'),
    ]);
    expect(report.warnings).toContain(
      'The parent links contain a cycle; parentage must form a directed acyclic graph.',
    );
  });
});

describe('refusedSelection', () => {
  it('keeps the chart verdict and marks only the selection sections partial', () => {
    const base = at(analyzePedigree({
      schema_version: 1,
      persons: [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')],
      config: { ...DEFAULT_CONFIG },
      target_individual_id: 'C',
    }).modes, 0);
    const refused = refusedSelection(base, 'The exact answer needs a bigger table.');
    // The whole-model verdict is not in question: this solve only completed
    // the Inspector's target/couple sections.
    expect(modeStatusOf(refused)).toBe(modeStatusOf(base));
    expect(refused.truncated).toBe(true);
    expect(refused.truncationReason).toBe('The exact answer needs a bigger table.');
    expect(refused.target).toBeNull();
    expect(refused.couple).toBeNull();
  });

  it('always carries a truncation reason, even when the caller passes none', () => {
    // The refused-selection contract: base verdict kept, sections nulled, and
    // `truncated`/`truncationReason` always set so the Inspector can show
    // "partial" instead of zeros. Rust's fused solve reports TooComplex for
    // the same input — a whole-model refusal, not this per-section one — so
    // this shape is pinned here and handed off for the docs, not aligned away.
    const base = at(analyzePedigree({
      schema_version: 1,
      persons: [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')],
      config: { ...DEFAULT_CONFIG },
      target_individual_id: 'C',
    }).modes, 0);
    const refused = refusedSelection(base);
    expect(modeStatusOf(refused)).toBe(modeStatusOf(base));
    expect(refused.truncated).toBe(true);
    expect(typeof refused.truncationReason).toBe('string');
    const reason = refused.truncationReason;
    if (reason === undefined) throw new Error('expected a truncation reason');
    expect(reason.length).toBeGreaterThan(0);
    expect(refused.target).toBeNull();
    expect(refused.couple).toBeNull();
    // Nothing else about the chart's answer moved.
    expect(refused.logLikelihood).toBe(base.logLikelihood);
    expect(refused.individuals).toEqual(base.individuals);
  });
});

describe('twin links', () => {
  it('reads an empty parent id as no parent when comparing twin parentage', () => {
    // A stale store can write "" where another record has null: both mean
    // "no parent", so an MZ pair must not be refused over the difference.
    const persons: Person[] = [
      { ...p('T1', 'Female', null), twin: { id: 'T2', zygosity: 'MZ' }, mother_id: '' },
      { ...p('T2', 'Female', null), twin: { id: 'T1', zygosity: 'MZ' }, mother_id: null },
    ];
    const links = twinLinks(persons);
    expect(links.warnings).toEqual([]);
    expect(links.pairs).toEqual([{ a: 'T1', b: 'T2', zygosity: 'MZ' }]);
  });

  it('resolves duplicate ids last-wins like the Rust validator', () => {
    const persons: Person[] = [
      { ...p('b', 'Female', false), twin: { id: 'a', zygosity: 'MZ' } },
      { ...p('a', 'Male', false), label: 'A1', twin: { id: 'b', zygosity: 'MZ' } },
      { ...p('a', 'Female', false), label: 'A2' },
    ];
    const links = twinLinks(persons);
    expect(links.warnings).toEqual([
      'b is recorded as the twin of A2, but A2 does not record b as a twin.',
      'A1 and b are recorded as monozygotic twins but have different sexes; read as dizygotic.',
    ]);
  });
});

describe('target modes from the payload', () => {
  it('drops unknown mode members like the Wasm boundary', () => {
    const report = analyzePedigree({
      schema_version: 1,
      persons: [p('A', 'Female', false)],
      config: { ...DEFAULT_CONFIG },
      target_modes: ['AutosomalDominant', 'Bogus'] as unknown as PedigreeInput['target_modes'],
    });
    expect(report.modes.map((m) => m.mode)).toEqual(['AutosomalDominant']);
  });

  it('reads a non-array target_modes as no restriction', () => {
    const report = analyzePedigree({
      schema_version: 1,
      persons: [p('A', 'Female', false)],
      config: { ...DEFAULT_CONFIG },
      target_modes: 'AutosomalDominant' as unknown as PedigreeInput['target_modes'],
    });
    expect(report.modes).toHaveLength(6);
  });
});
