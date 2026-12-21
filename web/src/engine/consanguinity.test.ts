import { describe, expect, it } from 'vitest';
import { at } from '../utils/at';
import { consanguinityReport, describeConsanguinity, kinshipLookup } from './consanguinity';

type P = { id: string; mother_id?: string | null; father_id?: string | null };
const person = (id: string, mother_id?: string, father_id?: string): P => ({
  id,
  mother_id: mother_id ?? null,
  father_id: father_id ?? null,
});

function coefficient(id: string, people: P[]): number | null {
  const entry = consanguinityReport(people).find((row) => row.individualId === id);
  return entry ? entry.inbreeding : null;
}

describe('inbreeding coefficient', () => {
  it('is zero when the parents are unrelated', () => {
    expect(coefficient('c', [person('m'), person('f'), person('c', 'm', 'f')])).toBe(0);
  });

  it('is zero for a person with no recorded parents', () => {
    expect(coefficient('a', [person('a')])).toBe(0);
  });

  it('is 1/4 for the child of full siblings', () => {
    const people = [
      person('gm'),
      person('gf'),
      person('s1', 'gm', 'gf'),
      person('s2', 'gm', 'gf'),
      person('child', 's1', 's2'),
    ];
    expect(coefficient('child', people)).toBeCloseTo(0.25, 6);
  });

  it('is 1/8 for the child of half siblings', () => {
    const people = [
      person('m'),
      person('x'),
      person('y'),
      person('h1', 'm', 'x'),
      person('h2', 'm', 'y'),
      person('child', 'h1', 'h2'),
    ];
    expect(coefficient('child', people)).toBeCloseTo(0.125, 6);
  });

  it('is 1/16 for the child of first cousins — the case this app teaches', () => {
    const people = [
      person('gp1'),
      person('gp2'),
      person('a', 'gp1', 'gp2'),
      person('b', 'gp1', 'gp2'),
      person('c1', undefined, 'a'),
      person('c2', undefined, 'b'),
      person('child', 'c1', 'c2'),
    ];
    expect(coefficient('child', people)).toBeCloseTo(0.0625, 6);
  });

  it('measures pairwise kinship, not only a child’s inbreeding', () => {
    const people = [
      person('gp1'),
      person('gp2'),
      person('a', 'gp1', 'gp2'),
      person('b', 'gp1', 'gp2'),
      person('c1', undefined, 'a'),
      person('c2', undefined, 'b'),
    ];
    const lookup = kinshipLookup(people);
    // φ is half the familiar relatedness: 0.25 for a parent and child.
    expect(lookup.of('a', 'c1')).toBeCloseTo(0.25, 6);
    // First cousins: φ = 1/16, the same number their child's F would be.
    expect(lookup.of('c1', 'c2')).toBeCloseTo(0.0625, 6);
    expect(lookup.cycle).toBe(false);
  });

  it('refuses a pairwise kinship when the pedigree loops', () => {
    const lookup = kinshipLookup([
      { id: 'x', mother_id: 'y', father_id: 'z' },
      { id: 'y', mother_id: 'x', father_id: null },
      { id: 'z', mother_id: null, father_id: 'x' },
    ]);
    expect(lookup.of('x', 'y')).toBeNull();
    expect(lookup.cycle).toBe(true);
  });

  it('is 1/4 for the child of a father and his own daughter', () => {
    const people = [person('a'), person('c'), person('b', 'a', 'c'), person('child', 'a', 'b')];
    expect(coefficient('child', people)).toBeCloseTo(0.25, 6);
  });

  it('reads the recessive contribution as q times F, and nothing when q is unset', () => {
    const people = [
      person('gp1'),
      person('gp2'),
      person('a', 'gp1', 'gp2'),
      person('b', 'gp1', 'gp2'),
      person('c1', undefined, 'a'),
      person('c2', undefined, 'b'),
      person('child', 'c1', 'c2'),
    ];
    const withQ = consanguinityReport(people, { alleleFreqQ: 0.01 }).find(
      (row) => row.individualId === 'child',
    );
    expect(withQ?.extraRecessiveRisk).toBeCloseTo(0.000625, 9);
    const withoutQ = consanguinityReport(people).find((row) => row.individualId === 'child');
    expect(withoutQ?.extraRecessiveRisk).toBe(0);
  });

  it('refuses a coefficient when the pedigree loops instead of guessing', () => {
    // x is its own grandfather: the recursion cannot be given a value.
    const people: P[] = [
      { id: 'x', mother_id: 'y', father_id: 'z' },
      { id: 'y', mother_id: 'x', father_id: null },
      { id: 'z', mother_id: null, father_id: 'x' },
    ];
    const row = consanguinityReport(people).find((entry) => entry.individualId === 'y');
    expect(row?.cycle).toBe(true);
    expect(row?.inbreeding).toBeNull();
    expect(describeConsanguinity(row!)).toContain('contains a loop');
  });

  it('refuses for every person in a looping pedigree, not only the ones walked last', () => {
    // 'early' is unrelated and ordered first, so the cycle is only discovered
    // after it would have been reported.
    const people: P[] = [
      person('early'),
      person('x', 'y', 'z'),
      { id: 'y', mother_id: 'x', father_id: null },
      { id: 'z', mother_id: null, father_id: 'x' },
    ];
    const rows = consanguinityReport(people);
    expect(rows.every((row) => row.cycle)).toBe(true);
    expect(rows.every((row) => row.inbreeding === null)).toBe(true);
  });

  it('tells a person with no recorded parents apart from unrelated parents', () => {
    const none = at(consanguinityReport([person('solo')]), 0);
    expect(describeConsanguinity(none)).toContain('No parents are recorded');
    const one = consanguinityReport([person('m'), person('half', 'm')]).find(
      (row) => row.individualId === 'half',
    );
    expect(describeConsanguinity(one!)).toContain('Only one parent');
    const pair = consanguinityReport([person('m'), person('f'), person('c', 'm', 'f')]).find(
      (row) => row.individualId === 'c',
    );
    expect(describeConsanguinity(pair!)).toContain('No shared ancestry');
  });
});

/**
 * Characterization of the depth heuristic `between()` steers with.
 *
 * `depthOf` is private, so these pin it through the public values it picks:
 * expanding the deeper side is what makes φ(parent, child) come out at 1/4
 * rather than 1/8. The cycle pins record what the running-set guard does to
 * the coefficients: a back-edge contributes 0 and is never memoised, which
 * settles the depths in walk order (the 3-cycle below settles y=1, z=1, x=2
 * when `depthOf(x)` runs first, and z=1, x=2, y=3 when `depthOf(y)` does —
 * order-dependent, and refused either way, so the public pins are the
 * refusal plus the acyclic mirror images whose values depend on the same
 * steering). The iterative rewrite must reproduce every number here.
 */
describe('depth steering (characterization)', () => {
  it('simple chain: expanding the deeper side gives parent–child 1/4, grandparent 1/8', () => {
    const people = [person('g'), person('p', 'g'), person('c', 'p')];
    const lookup = kinshipLookup(people);
    expect(lookup.of('p', 'c')).toBeCloseTo(0.25, 6);
    expect(lookup.of('g', 'c')).toBeCloseTo(0.125, 6);
    expect(lookup.cycle).toBe(false);
  });

  it('diamond: depths steer each pairwise expansion to the child side', () => {
    const people = [
      person('gp1'),
      person('gp2'),
      person('a', 'gp1', 'gp2'),
      person('b', 'gp1', 'gp2'),
      person('child', 'a', 'b'),
    ];
    const lookup = kinshipLookup(people);
    expect(lookup.of('child', 'a')).toBeCloseTo(0.375, 6);
    expect(lookup.of('child', 'b')).toBeCloseTo(0.375, 6);
    expect(lookup.of('a', 'b')).toBeCloseTo(0.25, 6);
  });

  it('sibling tie expands the second side (a not deeper than b)', () => {
    const people = [
      person('gm'),
      person('gf'),
      person('s1', 'gm', 'gf'),
      person('s2', 'gm', 'gf'),
      person('c', 's1', 's2'),
    ];
    expect(kinshipLookup(people).of('s1', 's2')).toBeCloseTo(0.25, 6);
    expect(kinshipLookup(people).of('s1', 'c')).toBeCloseTo(0.375, 6);
  });

  it('first cousins steer through the deeper cousin-child', () => {
    const people = [
      person('gp1'),
      person('gp2'),
      person('a', 'gp1', 'gp2'),
      person('b', 'gp1', 'gp2'),
      person('c1', undefined, 'a'),
      person('c2', undefined, 'b'),
      person('child', 'c1', 'c2'),
    ];
    const lookup = kinshipLookup(people);
    expect(lookup.of('c1', 'c2')).toBeCloseTo(0.0625, 6);
    expect(lookup.of('c1', 'child')).toBeCloseTo(0.28125, 6);
    expect(lookup.of('child', 'c1')).toBeCloseTo(0.28125, 6);
  });

  it('father–daughter: depth steers the child’s inbreeding to 1/4', () => {
    const people = [person('a'), person('c'), person('b', 'a', 'c'), person('child', 'a', 'b')];
    expect(coefficient('child', people)).toBeCloseTo(0.25, 6);
    expect(kinshipLookup(people).of('b', 'child')).toBeCloseTo(0.375, 6);
  });

  it('3-cycle: the loop is refused from every entry point', () => {
    // x's parents are (y, z); y's parent is x; z's parent is x. Whichever
    // pair is asked first, the recursion comes back to a pair still running
    // and the coefficient is refused.
    const people: P[] = [
      person('x', 'y', 'z'),
      { id: 'y', mother_id: 'x', father_id: null },
      { id: 'z', mother_id: null, father_id: 'x' },
    ];
    for (const [a, b] of [
      ['x', 'y'],
      ['y', 'x'],
      ['y', 'z'],
      ['z', 'y'],
      ['x', 'z'],
      ['z', 'x'],
      ['x', 'x'],
    ] as const) {
      const lookup = kinshipLookup(people);
      expect(lookup.of(a, b)).toBeNull();
      expect(lookup.cycle).toBe(true);
    }
    const rows = consanguinityReport(people);
    expect(rows.every((row) => row.cycle && row.inbreeding === null)).toBe(true);
  });

  it('2-cycle: an even cycle is flagged structurally instead of settling on a made-up coefficient', () => {
    // a's parent is b and b's is a. The recursive walk alone never re-enters
    // a running pair on an even cycle, so the depth guard used to settle a
    // plausible-looking 1/4; the parent graph is now checked for loops up
    // front, so the answer is a refusal, not a number (E3-2).
    const people = [person('a', 'b'), person('b', 'a')];
    const lookup = kinshipLookup(people);
    expect(lookup.of('a', 'b')).toBeNull();
    expect(lookup.cycle).toBe(true);
    expect(kinshipLookup(people).of('b', 'a')).toBeNull();
    const rows = consanguinityReport(people);
    expect(rows.every((row) => row.cycle && row.inbreeding === null)).toBe(true);
  });

  it('self-parent: a back-edge to itself contributes 0, so depth settles at 1', () => {
    // s is its own mother and father: both parent edges hit the running set
    // and contribute 0, so depth(s) = 1 + max(0, 0) = 1. Against u (child of
    // founder t, also depth 1) that is a tie, so u's side expands, φ(s, t)
    // re-enters the running pair, and the loop is flagged.
    const people = [person('t'), person('s', 's', 's'), person('u', 't')];
    const lookup = kinshipLookup(people);
    expect(lookup.of('s', 'u')).toBeNull();
    expect(lookup.cycle).toBe(true);
    // A founder on the other side: φ(s, t) averages φ(s, t) over both of
    // s's parent slots, the second re-enters the running pair, and the
    // loop is flagged before depthOf is ever consulted.
    expect(kinshipLookup([person('s', 's', 's'), person('t')]).of('s', 't')).toBeNull();
    // Single-slot self-parent: depth(c) = 2 (s contributes 1) beats
    // depth(s) = 1, so c's side expands and φ(c, s) is the usual 1/4.
    const single = [person('s', 's'), person('c', 's')];
    expect(kinshipLookup(single).of('c', 's')).toBeCloseTo(0.25, 6);
    // And φ(s, s) needs no steering at all: (1 + F_s)/2 with F_s = 0 for a
    // single recorded parent, so exactly 1/2.
    expect(kinshipLookup([person('s', 's')]).of('s', 's')).toBeCloseTo(0.5, 6);
  });

  it('missing parents: an unknown id counts as a founder of depth 0', () => {
    // c's mother is not in the pedigree: the edge still counts, with depth 0
    // from the empty parent list, so depth(c) = 1 and depth(d) = 2.
    const chain = [person('c', 'ghost'), person('d', 'c')];
    const lookup = kinshipLookup(chain);
    expect(lookup.of('c', 'd')).toBeCloseTo(0.25, 6);
    expect(lookup.of('d', 'ghost')).toBeCloseTo(0.125, 6);
    expect(lookup.cycle).toBe(false);
    // The missing parent in one of two slots behaves the same way.
    const pair = [person('a'), person('cc', 'a', 'ghost')];
    expect(kinshipLookup(pair).of('a', 'cc')).toBeCloseTo(0.25, 6);
    expect(kinshipLookup(pair).of('ghost', 'cc')).toBeCloseTo(0.25, 6);
    // An unknown id asked about directly is a founder: no parents, no loop.
    const direct = kinshipLookup([person('f'), person('c', 'f')]);
    expect(direct.of('ghost', 'c')).toBe(0);
    expect(direct.of('ghost', 'ghost')).toBeCloseTo(0.5, 6);
    expect(direct.cycle).toBe(false);
  });

  it('words a coefficient without claiming a risk', () => {
    const related = consanguinityReport(
      [
        person('gp1'),
        person('gp2'),
        person('a', 'gp1', 'gp2'),
        person('b', 'gp1', 'gp2'),
        person('child', 'a', 'b'),
      ],
      { alleleFreqQ: 0.001 },
    ).find((row) => row.individualId === 'child');
    expect(describeConsanguinity(related!)).toContain('The parents share an ancestor');
    expect(describeConsanguinity(related!)).not.toMatch(/risk|diagnos|certain/i);
    const plain = consanguinityReport([person('m'), person('f'), person('c', 'm', 'f')]).find(
      (row) => row.individualId === 'c',
    );
    expect(describeConsanguinity(plain!)).toContain('No shared ancestry');
  });
});

/**
 * The deep chain the iterative rewrite exists for. Built youngest-first, as
 * in layout.test.ts: steering the youngest pair needs depth(youngest),
 * which descends every ancestor — a recursive depthOf needs 5000 call
 * frames for that descent, and in this environment's test worker it
 * overflowed inside depthOf itself before the fix (the φ recursion that
 * remains is a separate, shallower walk: each level fans out through
 * averageOver only as far as the memoised pairs reach). The explicit heap
 * stack has no such bound, and this stays as the permanent regression.
 *
 * The chain is queried two ways: through `consanguinityReport` (with one
 * parent slot per person no inbreeding coefficient ever needs a pair, so
 * the report walks the whole pedigree without a deep φ expansion), and
 * through a kinship pair at the chain's bottom, whose depth comparison is
 * what descends — the second test below fails on the recursive depthOf
 * with a RangeError and passes on the iterative one. (A φ between the
 * chain's two ends still recurses through `of`/`between`/`averageOver`
 * itself, a separate walk this ticket does not touch, and is deliberately
 * not what these pin.)
 */
describe('deep pedigrees (depth path)', () => {
  it('computes a 5000-generation chain without a stack overflow', () => {
    const count = 5000;
    const chain: P[] = Array.from({ length: count }, (_, depth) => {
      const i = count - 1 - depth;
      return person(`c${i}`, i > 0 ? `c${i - 1}` : undefined);
    });
    let rows!: ReturnType<typeof consanguinityReport>;
    expect(() => {
      rows = consanguinityReport(chain);
    }).not.toThrow();
    // One recorded parent each (except the founder): no pair to have shared
    // ancestry, so every coefficient is 0 and nothing loops.
    expect(rows).toHaveLength(count);
    expect(rows.every((row) => row.inbreeding === 0 && !row.cycle)).toBe(true);
    expect(rows.find((row) => row.individualId === `c${count - 1}`)?.parents).toBe(1);
    expect(rows.find((row) => row.individualId === 'c0')?.parents).toBe(0);
  });

  it('steers a pair at the bottom of a 5000-deep chain through the depth path', () => {
    // A second, unrelated founder `x` at the top of the chain's ancestry
    // makes the endpoints' kinship go through between()'s depth comparison:
    // depth(c4999) vs depth(c4998) must both be resolved (4999 and 4998) by
    // descending the whole chain, and the parent–child value comes out 1/4.
    // The φ walk itself stays shallow here — it expands only as far as the
    // memoised pairs reach — so this isolates depthOf's descent.
    const count = 5000;
    const chain: P[] = Array.from({ length: count }, (_, depth) => {
      const i = count - 1 - depth;
      return person(`c${i}`, i > 0 ? `c${i - 1}` : undefined, i === 0 ? 'x' : undefined);
    });
    const people = [person('x'), ...chain];
    const lookup = kinshipLookup(people);
    expect(lookup.of(`c${count - 1}`, `c${count - 2}`)).toBeCloseTo(0.25, 6);
    expect(lookup.cycle).toBe(false);
  });
});

describe('deep pedigrees (kinship path)', () => {
  it('computes kinship between the ends of a 5000-deep chain', () => {
    // φ(c4999, c0): the descent from the youngest person reaches the founder
    // one single-parent step at a time, so the φ walk itself is 5000 deep.
    // A recursive `of`/`between`/`averageOver` needs thousands of call frames
    // for it and overflowed in the test worker; the explicit stack does not.
    const count = 5000;
    const chain: P[] = Array.from({ length: count }, (_, depth) => {
      const i = count - 1 - depth;
      return person(`c${i}`, i > 0 ? `c${i - 1}` : undefined);
    });
    const lookup = kinshipLookup(chain);
    expect(lookup.of(`c${count - 1}`, 'c0')).toBeCloseTo(2 ** -(count - 1), 6);
    expect(lookup.cycle).toBe(false);
  });

  it('computes a genuine cousin pair at depth 20 exactly', () => {
    // Both lines descend from the same founder, so the pair really is related:
    // each line is 20 single-parent steps from gm, and the only shared
    // ancestor path contributes (1/2)^(20+20+1) = 2^-41 - representable, so
    // the value can be compared, not just the absence of a crash.
    const depth = 20;
    const people: P[] = [person('gm')];
    let prevA = 'gm';
    let prevB = 'gm';
    for (let i = 1; i <= depth; i++) {
      people.push(person(`a${i}`, prevA));
      prevA = `a${i}`;
      people.push(person(`b${i}`, prevB));
      prevB = `b${i}`;
    }
    const lookup = kinshipLookup(people);
    const got = lookup.of(`a${depth}`, `b${depth}`);
    expect(got).not.toBeNull();
    const want = 2 ** -(2 * depth + 1);
    expect(Math.abs(got! - want) / want).toBeLessThan(1e-12);
    expect(lookup.cycle).toBe(false);
  });

  it('computes a deep cousin pair at depth ~2500 without overflowing', () => {
    // The same shared-founder lines at depth 2500: the coefficient
    // (2^-5001) underflows to 0, so this is the stack-safety check - the walk
    // must return a number instead of overflowing the call stack - and the
    // exact value is pinned by the depth-20 case above.
    const depth = 2500;
    const people: P[] = [person('gm')];
    let prevA = 'gm';
    let prevB = 'gm';
    for (let i = 1; i <= depth; i++) {
      people.push(person(`a${i}`, prevA));
      prevA = `a${i}`;
      people.push(person(`b${i}`, prevB));
      prevB = `b${i}`;
    }
    const lookup = kinshipLookup(people);
    expect(typeof lookup.of(`a${depth}`, `b${depth}`)).toBe('number');
    expect(lookup.cycle).toBe(false);
  });

  it('refuses a cycle at depth instead of overflowing', () => {
    // A 2500-ring with two parents per person (the 3-cycle's shape,
    // extended): the φ walk descends deep around the ring, comes back to a
    // pair still being resolved, and must be refused (null + cycle), not a
    // stack overflow.
    const count = 2500;
    const people: P[] = Array.from({ length: count }, (_, i) =>
      person(`c${i}`, `c${(i - 1 + count) % count}`, `c${(i - 2 + count) % count}`),
    );
    const lookup = kinshipLookup(people);
    expect(lookup.of('c0', `c${count - 1}`)).toBeNull();
    expect(lookup.cycle).toBe(true);
  });
});

describe('memo keys', () => {
  it('does not read one pair’s coefficient from a different pair with the same text', () => {
    // φ(a, b|c) = 1/4 (parent-child); φ(a|b, c) = 0 (unrelated founders). Both
    // pairs used to share the memo key `a|b|c`, so the second got 1/4.
    const people = [person('a'), person('b|c', 'a'), person('a|b'), person('c')];
    const kinship = kinshipLookup(people);
    expect(kinship.of('a', 'b|c')).toBeCloseTo(0.25, 6);
    expect(kinship.of('a|b', 'c')).toBe(0);
  });
});
