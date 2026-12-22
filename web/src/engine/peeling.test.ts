/**
 * Peeling edge cases the oracle matrix cannot reach: entries lost inside a
 * linear table, a refused query under the memory cap, overlapping MZ links and
 * duplicate ids.
 */
import { describe, expect, it } from 'vitest';
import { buildCliqueTree, calibrateCliqueTree, peel, type PeelModel } from './peeling';
import { at } from '../utils/at';
import type { Person } from '../types/genetics';

function person(id: string, sex: Person['sex'], patch: Partial<Person> = {}): Person {
  return {
    id,
    label: id,
    sex,
    affected: null,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    ...patch,
  };
}

describe('lost intermediate entries', () => {
  it('reruns in log space when a product underflows but the final z does not', () => {
    // P's base (1e-200) times its evidence (1e-200) underflows to zero before
    // the 1e200 transmission is applied, so the P=0 term is dropped. The
    // surviving P=1 term keeps z at 2e-200, above the underflow floor, so the
    // final-z check alone never reruns the graph.
    const persons = [person('P', 'Male'), person('C', 'Male', { father_id: 'P' })];
    const model: PeelModel = {
      stateSpace: () => ['0', '1'],
      baseWeight: (_sex, genotype, _mother, father, hasParent) =>
        hasParent ? (father === '0' ? 1e200 : 1) : genotype === '0' ? 1e-200 : 1,
      phenotypeWeight: () => 1,
      genotypeWeight: (p) => (p.id === 'P' ? 1e-200 : 1),
    };
    const result = peel(persons, model);
    // Both P states weigh 1e-200 per child state: z = 4e-200, not 2e-200.
    expect(result.marginalsNormalized).toBe(true);
    expect(result.logZ).toBeCloseTo(Math.log(4e-200), 12);
  });

  it('keeps the marginals finite when a table overflows', () => {
    // base·evidence overflows for F=0 (1e200 · 1e200), which used to leave
    // Infinity · 0 = NaN beliefs behind an ordinary-looking z.
    const persons = [person('F', 'Male'), person('C', 'Male', { father_id: 'F' })];
    const model: PeelModel = {
      stateSpace: () => ['0', '1', '2'],
      baseWeight: (_sex, genotype, _mother, _father, hasParent) =>
        hasParent ? 1e200 : genotype === '0' ? 1e200 : genotype === '1' ? 0 : 1e-8,
      phenotypeWeight: () => 1,
      genotypeWeight: () => 1e200,
    };
    const result = peel(persons, model, { accumulate: ['F', 'C'], accumulateJoint: ['F', 'C'] });
    expect(Number.isFinite(result.logZ)).toBe(true);
    for (const bucket of result.marginals.values()) {
      for (const value of bucket.values()) expect(Number.isNaN(value)).toBe(false);
    }
    for (const value of result.joint.values()) expect(Number.isNaN(value)).toBe(false);
  });
});

describe('memory cap', () => {
  it('marks the answer truncated when only a query is refused', () => {
    // A star with two-genotype people: the likelihood fits under a six-entry
    // cap, but keeping p1 and p2 for the joint forces the {0,1,2} merge.
    const persons = [
      person('p0', 'Male'),
      person('p1', 'Male', { father_id: 'p0' }),
      person('p2', 'Male', { father_id: 'p0' }),
      person('p3', 'Male', { father_id: 'p0' }),
    ];
    const model: PeelModel = {
      stateSpace: () => ['0', '1'],
      baseWeight: () => 1,
      phenotypeWeight: () => 1,
    };
    const result = peel(persons, model, {
      maxFactorEntries: 6,
      accumulate: ['p0'],
      accumulateJoint: ['p1', 'p2'],
    });
    expect(result.z).toBeGreaterThan(0);
    expect(result.tooComplex).toBe(true);
    // The joint is missing from the answer, so it is truncated too.
    expect(result.truncated).toBe(true);
    expect(result.joint.size).toBe(0);
  });
});

describe('MZ classes', () => {
  it('gives an overlapping MZ class one base prior', () => {
    // Pairs (0,1) and (1,2) make one class of three people. Person 1 is
    // unknown-sex and both co-twins are male, so the old per-pair choice kept
    // the two male priors and skipped person 1 twice.
    const persons = [person('A', 'Male'), person('B', 'Unknown'), person('C', 'Male')];
    const model: PeelModel = {
      stateSpace: () => ['g'],
      baseWeight: (sex) => (sex === 'Unknown' ? 3 : 2),
      phenotypeWeight: () => 1,
    };
    const result = peel(persons, model, { sameGenotypePairs: [[0, 1], [1, 2]] });
    expect(result.z).toBe(2);
  });
});

describe('duplicate ids', () => {
  it('rejects duplicate ids instead of overwriting a marginal bucket', () => {
    const persons = [person('D', 'Male'), person('D', 'Female')];
    const model: PeelModel = {
      stateSpace: (sex) => (sex === 'Male' ? ['A', 'a'] : ['AA', 'Aa', 'aa']),
      baseWeight: () => 1,
      phenotypeWeight: () => 1,
    };
    const result = peel(persons, model, { accumulate: ['D'] });
    expect(result.z).toBe(0);
    expect(result.marginals.size).toBe(0);
  });
});

describe('log-only evidence', () => {
  it('keeps marker evidence when only the log genotype weight is supplied', () => {
    // The evidence factor used to be gated on the linear callback alone, so a
    // model that only had the log form lost its evidence whenever the
    // phenotype was ignored.
    const persons = [person('p', 'Male')];
    const model: PeelModel = {
      stateSpace: () => ['A', 'a'],
      // A subnormal base forces the underflow fallback, the only path that
      // reads the log weight.
      baseWeight: () => 1e-320,
      phenotypeWeight: () => 1,
      logGenotypeWeight: (_person, genotype) => (genotype === 'A' ? 0 : Number.NEGATIVE_INFINITY),
    };
    const result = peel(persons, model, {
      ignorePhenotypes: new Set(['p']),
      accumulate: ['p'],
    });
    expect(result.marginalsNormalized).toBe(true);
    expect(result.marginals.get('p')?.get('A')).toBe(1);
    expect(result.marginals.get('p')?.get('a')).toBe(0);
  });
});

describe('the two-pass clique tree', () => {
  it('handles a nuclear family with three children in one collect + distribute run', () => {
    // Two parents and three children: each child's transmission factor shares
    // both parents, so the raw factor graph carries the sibling 4-cycle that
    // made the old forest gate reject the family and fall back to one
    // elimination per person.
    const personCount = 5;
    const card = [3, 3, 3, 3, 3];
    const factors = [0, 1, 2, 3, 4].map((i) => ({
      scope: [i],
      table: new Float64Array(3).fill(1),
    }));
    for (let child = 2; child < personCount; child += 1) {
      const table = new Float64Array(27);
      // Scope [0, 1, child] with strides [9, 3, 1]: entry % 3 is the child.
      for (let entry = 0; entry < table.length; entry += 1) table[entry] = 1 + (entry % 3);
      factors.push({ scope: [0, 1, child], table });
    }

    const tree = buildCliqueTree(factors, card, personCount);
    // Cyclomatic number of the person/factor graph: a forest has zero, the
    // sibling 4-cycles give two.
    const edges = factors.reduce((sum, factor) => sum + factor.scope.length, 0);
    const nodes = personCount + factors.length;
    expect(tree.components).toBe(1);
    expect(edges + tree.components).toBeGreaterThan(nodes);
    // One clique per person: a single calibration runs one collect and one
    // distribute pass over the clique tree and returns every marginal.
    expect(tree.cliques.length).toBe(personCount);

    const calibration = calibrateCliqueTree(tree, factors, card, personCount, 8_000_000);
    if (!calibration) throw new Error('the two-pass path must handle the sibling family');
    expect(calibration.beliefs.length).toBe(personCount);

    // The exact marginals: z = 3·3·(1+2+3)^3 = 1944; a parent's state sums
    // over the other parent and every child (3·6^3 = 648); a child's is
    // 3·3·(1+s)·6^2 = 324(1+s).
    expect(at(calibration.componentZ, 0)).toBeCloseTo(1944, 9);
    for (const parent of [0, 1]) {
      expect([...at(calibration.beliefs, parent)]).toEqual([648, 648, 648]);
    }
    for (const child of [2, 3, 4]) {
      expect([...at(calibration.beliefs, child)]).toEqual([324, 648, 972]);
    }

    // The couple joint comes from the same run when the pair shares a clique.
    const withJoint = calibrateCliqueTree(tree, factors, card, personCount, 8_000_000, [0, 1]);
    if (!withJoint?.joint) throw new Error('the couple shares a clique');
    let jointTotal = 0;
    for (const value of withJoint.joint.table) jointTotal += value;
    expect(jointTotal).toBeCloseTo(1944, 9);
  });
});

