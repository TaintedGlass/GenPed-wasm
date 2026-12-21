import { describe, expect, it } from 'vitest';
import { entry } from '../utils/at';
import {
  SHEET_STEP_X,
  SHEET_STEP_Y,
  ancestorsOf,
  computeGenerations,
  findPartners,
  fitSheet,
  growSheet,
  isConsanguineous,
  layoutPedigree,
  rectContains,
  roman,
  twinAdjacentOrder,
  unionRect,
  type Rect,
  type SheetDirection,
} from './layout';
import type { Person } from '../types/genetics';

function p(id: string, sex: Person['sex'], extra: Partial<Person> = {}): Person {
  return {
    id,
    label: id,
    sex,
    affected: false,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    ...extra,
  };
}

function finitePositions(result: ReturnType<typeof layoutPedigree>): void {
  for (const point of Object.values(result.positions)) {
    expect(Number.isFinite(point.x)).toBe(true);
    expect(Number.isFinite(point.y)).toBe(true);
  }
}

describe('generations', () => {
  it('walks parent links: founders at 0, children one row below the deepest parent', () => {
    const family = [
      p('gf', 'Male'),
      p('gm', 'Female'),
      p('m', 'Female', { mother_id: 'gm', father_id: 'gf' }),
      p('f', 'Male'),
      p('d', 'Male', { mother_id: 'm', father_id: 'f' }),
      p('s', 'Female'),
      p('gc', 'Female', { mother_id: 'd', father_id: 's' }),
    ];
    const generations = computeGenerations(family);
    expect(generations.get('gf')).toBe(0);
    expect(generations.get('gm')).toBe(0);
    expect(generations.get('m')).toBe(1);
    expect(generations.get('f')).toBe(0);
    expect(generations.get('d')).toBe(2);
    expect(generations.get('gc')).toBe(3);
  });

  it('honours an explicit generation row, including fractional, negative and non-finite values', () => {
    const people = [
      p('a', 'Male', { generation: 2 }),
      p('b', 'Female', { generation: 1.5 }), // rounds to 2
      p('c', 'Male', { generation: -3 }), // clamps to 0
      p('d', 'Female', { generation: Number.NaN }),
      p('e', 'Male', { generation: Number.POSITIVE_INFINITY }),
      p('f', 'Female', { label: 'III-1' }),
      p('g', 'Male', { label: 'IV-2' }),
      p('h', 'Female', { label: 'not-roman-1' }),
    ];
    const generations = computeGenerations(people);
    expect(generations.get('a')).toBe(2);
    expect(generations.get('b')).toBe(2);
    expect(generations.get('c')).toBe(0);
    expect(generations.get('d')).toBe(0);
    expect(generations.get('e')).toBe(0);
    expect(generations.get('f')).toBe(2);
    expect(generations.get('g')).toBe(3);
    expect(generations.get('h')).toBe(0);
  });

  it('lets an explicit row override a shallower parent link', () => {
    const people = [
      p('parent', 'Male'),
      p('child', 'Female', { mother_id: 'parent', father_id: null, generation: 3 }),
    ];
    // Clamped to the pedigree size (2 people): the row can still override the
    // parent link (1), but layout can never allocate beyond persons.length.
    expect(computeGenerations(people).get('child')).toBe(2);
  });

  it('clamps a hostile explicit row so the layout stays small and finite', () => {
    const people = [
      p('a', 'Male', { generation: 1e9 }),
      p('b', 'Female', { generation: 1e9, mother_id: 'a' }),
      p('c', 'Male'),
    ];
    const generations = computeGenerations(people);
    for (const person of people) {
      const value = generations.get(person.id)!;
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(people.length);
    }
    // One million-plus rows would allocate unboundedly downstream; here the
    // chart stays within one row per person.
    const result = layoutPedigree(people);
    expect(result.generationCount).toBeLessThanOrEqual(people.length + 1);
    finitePositions(result);
  });

  it('resolves a 5000-deep parent chain in order instead of overflowing the stack', () => {
    // Youngest first: resolving the youngest needs every ancestor's row, so
    // a recursive walk would need 5000 stack frames for that descent.
    const count = 5000;
    const chain = Array.from({ length: count }, (_, depth) => {
      const i = count - 1 - depth;
      return p(`c${i}`, 'Male', { father_id: i > 0 ? `c${i - 1}` : null });
    });
    const generations = computeGenerations(chain);
    expect(generations.get('c0')).toBe(0);
    expect(generations.get('c1')).toBe(1);
    expect(generations.get(`c${count - 1}`)).toBe(count - 1);
    // The deepest row is still clamped to one row per person.
    expect(Math.max(...generations.values())).toBeLessThanOrEqual(count);
    const result = layoutPedigree(chain);
    expect(result.generationCount).toBeLessThanOrEqual(count + 1);
    finitePositions(result);
  });

  it('gives a cycling ancestor edge a 0 contribution, exactly as the recursive walk did', () => {
    // a → b → c → a (father links). Resolving a: c's edge back to a is
    // already visiting, so it contributes 0 and c settles at 1; then b at 2
    // and a at 3. Resolving each in turn memoises those values in that order.
    const cycle = [
      p('a', 'Male', { father_id: 'b' }),
      p('b', 'Male', { father_id: 'c' }),
      p('c', 'Male', { father_id: 'a' }),
    ];
    const generations = computeGenerations(cycle);
    expect(generations.get('c')).toBe(1);
    expect(generations.get('b')).toBe(2);
    expect(generations.get('a')).toBe(3);
  });

  it('does not loop forever on a parent cycle', () => {
    const cycle = [
      p('a', 'Male', { father_id: 'b' }),
      p('b', 'Male', { father_id: 'c' }),
      p('c', 'Male', { father_id: 'a' }),
    ];
    const generations = computeGenerations(cycle);
    for (const id of ['a', 'b', 'c']) {
      expect(Number.isFinite(generations.get(id))).toBe(true);
      expect(generations.get(id)).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('couples and layout', () => {
  it('pairs the parents of a shared child, both ways', () => {
    const trio = [
      p('dad', 'Male'),
      p('mom', 'Female'),
      p('kid', 'Unknown', { mother_id: 'mom', father_id: 'dad' }),
    ];
    const partners = findPartners(trio);
    expect(partners.get('dad')).toBe('mom');
    expect(partners.get('mom')).toBe('dad');
  });

  it('places the male partner on the left of a couple', () => {
    const trio = [
      p('dad', 'Male'),
      p('mom', 'Female'),
      p('kid', 'Unknown', { mother_id: 'mom', father_id: 'dad' }),
    ];
    const { positions } = layoutPedigree(trio);
    expect(entry(positions, 'dad').y).toBe(entry(positions, 'mom').y);
    expect(entry(positions, 'dad').x).toBeLessThan(entry(positions, 'mom').x);
  });

  it('uses extra couple links for people who share no child, male left', () => {
    const pair = [p('a', 'Female'), p('b', 'Male')];
    expect(findPartners(pair, [['a', 'b']]).get('a')).toBe('b');
    const { positions } = layoutPedigree(pair, [['a', 'b']]);
    expect(entry(positions, 'b').x).toBeLessThan(entry(positions, 'a').x);
    expect(entry(positions, 'b').y).toBe(entry(positions, 'a').y);
  });

  it('does not let an extra link claim a partner who is already paired', () => {
    const family = [
      p('other', 'Female'),
      p('dad', 'Male'),
      p('mom', 'Female'),
      p('kid', 'Unknown', { mother_id: 'mom', father_id: 'dad' }),
    ];
    const partners = findPartners(family, [['other', 'dad']]);
    expect(partners.get('dad')).toBe('mom');
    expect(partners.get('mom')).toBe('dad');
    expect(partners.has('other')).toBe(false);
    // The real couple still draws side by side even though `other` comes first.
    const { positions } = layoutPedigree(family, [['other', 'dad']]);
    expect(Math.abs(entry(positions, 'dad').x - entry(positions, 'mom').x)).toBe(92);
  });

  it('keeps shared-child partners symmetric when a parent has children with two partners', () => {
    const family = [
      p('f2', 'Male'),
      p('m', 'Female'),
      p('f1', 'Male'),
      p('kid1', 'Unknown', { mother_id: 'm', father_id: 'f1' }),
      p('kid2', 'Unknown', { mother_id: 'm', father_id: 'f2' }),
    ];
    const partners = findPartners(family);
    // An involution: nobody claims a parent who is paired with someone else.
    for (const [id, partnerId] of partners) expect(partners.get(partnerId)).toBe(id);
    expect(partners.get('m')).toBe('f1');
    expect(partners.has('f2')).toBe(false);
    // Whichever order persons arrive in, m is drawn beside its first partner.
    const { positions } = layoutPedigree(family);
    expect(Math.abs(entry(positions, 'm').x - entry(positions, 'f1').x)).toBe(92);
  });

  it('spreads siblings evenly, in order and at least one node gap apart', () => {
    const family = [
      p('dad', 'Male'),
      p('mom', 'Female'),
      p('s1', 'Male', { mother_id: 'mom', father_id: 'dad' }),
      p('s2', 'Female', { mother_id: 'mom', father_id: 'dad' }),
      p('s3', 'Unknown', { mother_id: 'mom', father_id: 'dad' }),
    ];
    const { positions } = layoutPedigree(family);
    expect(entry(positions, 's1').y).toBe(entry(positions, 's2').y);
    expect(entry(positions, 's2').y).toBe(entry(positions, 's3').y);
    expect(entry(positions, 's1').x).toBeLessThan(entry(positions, 's2').x);
    expect(entry(positions, 's2').x).toBeLessThan(entry(positions, 's3').x);
    const gapA = entry(positions, 's2').x - entry(positions, 's1').x;
    const gapB = entry(positions, 's3').x - entry(positions, 's2').x;
    expect(gapA).toBe(gapB);
    expect(gapA).toBeGreaterThanOrEqual(92);
  });

  it('puts each generation on its own row and reports the row count', () => {
    const trio = [
      p('dad', 'Male'),
      p('mom', 'Female'),
      p('kid', 'Unknown', { mother_id: 'mom', father_id: 'dad' }),
    ];
    const result = layoutPedigree(trio);
    expect(result.generationCount).toBe(2);
    expect(entry(result.positions, 'dad').y).toBe(92);
    expect(entry(result.positions, 'kid').y).toBe(92 + 152);
  });

  it('survives a fractional generation row without ever indexing a fractional row', () => {
    const people = [
      p('parent', 'Male', { generation: 0.5 }),
      p('child', 'Female', { mother_id: 'parent', generation: 2.7 }),
    ];
    const result = layoutPedigree(people);
    expect(Number.isInteger(result.generationCount)).toBe(true);
    finitePositions(result);
    for (const point of Object.values(result.positions)) {
      expect(Number.isInteger((point.y - 92) / 152)).toBe(true);
    }
  });

  it('survives a parent cycle and keeps every coordinate finite', () => {
    const cycle = [
      p('a', 'Male', { father_id: 'b' }),
      p('b', 'Female', { father_id: 'a' }),
    ];
    const result = layoutPedigree(cycle);
    expect(Object.keys(result.positions).sort()).toEqual(['a', 'b']);
    finitePositions(result);
  });

  it('stores positions on a null-prototype object, so a __proto__ id is just an id', () => {
    const result = layoutPedigree([p('__proto__', 'Male')]);
    expect(Object.getPrototypeOf(result.positions)).toBeNull();
    expect(Number.isFinite(entry(result.positions, '__proto__').x)).toBe(true);
  });
});

describe('consanguinity detection', () => {
  const family = [
    p('g1', 'Male'),
    p('g2', 'Female'),
    p('a', 'Female', { mother_id: 'g2', father_id: 'g1' }),
    p('b', 'Male', { mother_id: 'g2', father_id: 'g1' }),
    p('c1', 'Female', { mother_id: 'a', father_id: 'spouseA' }),
    p('spouseA', 'Male'),
    p('c2', 'Male', { mother_id: 'spouseB', father_id: 'b' }),
    p('spouseB', 'Female'),
    p('kid', 'Male', { mother_id: 'c1', father_id: 'c2' }),
    p('outsider', 'Female'),
  ];

  it('collects every ancestor, not just the parents', () => {
    const ancestors = ancestorsOf(family, 'kid');
    expect(ancestors.has('c1')).toBe(true);
    expect(ancestors.has('c2')).toBe(true);
    expect(ancestors.has('g1')).toBe(true);
    expect(ancestors.has('g2')).toBe(true);
    expect(ancestors.has('outsider')).toBe(false);
  });

  it('flags first cousins as consanguineous and unrelated people as not', () => {
    expect(isConsanguineous(family, 'c1', 'c2')).toBe(true);
    expect(isConsanguineous(family, 'c1', 'outsider')).toBe(false);
    expect(isConsanguineous(family, 'g1', 'g2')).toBe(false);
  });

  it('flags a direct parent-child union as consanguineous even with no shared ancestor', () => {
    const pair = [p('parent', 'Male'), p('child', 'Female', { father_id: 'parent' })];
    expect(isConsanguineous(pair, 'parent', 'child')).toBe(true);
  });
});

describe('the drawing sheet', () => {
  it('fits a point to a half-cell sheet that contains it', () => {
    expect(fitSheet([{ x: 0, y: 0 }])).toEqual({
      x: -SHEET_STEP_X,
      y: -SHEET_STEP_Y,
      width: 2 * SHEET_STEP_X,
      height: 2 * SHEET_STEP_Y,
    });
  });

  it('returns a default sheet for no points', () => {
    expect(fitSheet([])).toEqual({
      x: -2 * SHEET_STEP_X,
      y: 0,
      width: 4 * SHEET_STEP_X,
      height: 2 * SHEET_STEP_Y,
    });
  });

  it('contains every fitted point and stays snapped to half cells', () => {
    const points = [
      { x: 10, y: 20 },
      { x: -250, y: 400 },
      { x: 300, y: -30 },
    ];
    const sheet = fitSheet(points);
    for (const point of points) {
      expect(rectContains(sheet, { x: point.x, y: point.y, width: 0, height: 0 })).toBe(true);
    }
    expect(sheet.width).toBeGreaterThan(0);
    expect(sheet.height).toBeGreaterThan(0);
    for (const value of [sheet.x, sheet.width]) {
      expect(Math.abs(value % (SHEET_STEP_X / 2))).toBe(0);
    }
    for (const value of [sheet.y, sheet.height]) {
      expect(Math.abs(value % (SHEET_STEP_Y / 2))).toBe(0);
    }
  });

  it('grows one whole cell in the requested direction and contains the old sheet', () => {
    const base: Rect = { x: -90, y: -76, width: 180, height: 152 };
    const directions: SheetDirection[] = ['left', 'right', 'up', 'down'];
    for (const direction of directions) {
      const grown = growSheet(base, direction);
      expect(rectContains(grown, base), direction).toBe(true);
      if (direction === 'left' || direction === 'right') {
        expect(grown.width, direction).toBe(base.width + SHEET_STEP_X);
        expect(grown.height, direction).toBe(base.height);
      } else {
        expect(grown.height, direction).toBe(base.height + SHEET_STEP_Y);
        expect(grown.width, direction).toBe(base.width);
      }
    }
    const left = growSheet(base, 'left');
    expect(left.x).toBe(base.x - SHEET_STEP_X);
    expect(left.x + left.width).toBe(base.x + base.width);
    const up = growSheet(base, 'up');
    expect(up.y).toBe(base.y - SHEET_STEP_Y);
    expect(up.y + up.height).toBe(base.y + base.height);
  });

  it('unions rectangles: contains both, commutative and idempotent', () => {
    const a: Rect = { x: 0, y: 0, width: 100, height: 50 };
    const b: Rect = { x: -20, y: 30, width: 60, height: 100 };
    const union = unionRect(a, b);
    expect(union).toEqual({ x: -20, y: 0, width: 120, height: 130 });
    expect(unionRect(b, a)).toEqual(union);
    expect(unionRect(a, a)).toEqual(a);
    expect(rectContains(union, a)).toBe(true);
    expect(rectContains(union, b)).toBe(true);
    expect(union.width).toBeGreaterThanOrEqual(a.width);
    expect(union.height).toBeGreaterThanOrEqual(b.height);
  });

  it('checks containment on every edge', () => {
    const outer: Rect = { x: 0, y: 0, width: 100, height: 100 };
    expect(rectContains(outer, outer)).toBe(true);
    expect(rectContains(outer, { x: 10, y: 10, width: 80, height: 80 })).toBe(true);
    expect(rectContains(outer, { x: -1, y: 0, width: 10, height: 10 })).toBe(false);
    expect(rectContains(outer, { x: 0, y: -1, width: 10, height: 10 })).toBe(false);
    expect(rectContains(outer, { x: 95, y: 0, width: 10, height: 10 })).toBe(false);
    expect(rectContains(outer, { x: 0, y: 95, width: 10, height: 10 })).toBe(false);
  });
});

describe('twin adjacency', () => {
  const unit = (...members: string[]) => ({ members });
  const twins = (map: Record<string, string>) => (id: string) => map[id] ?? null;

  it('pulls each co-twin’s unit immediately after its own', () => {
    const a = unit('a');
    const b = unit('b');
    const c = unit('c');
    // b is a's twin: b follows a, then c keeps its order.
    expect(twinAdjacentOrder([a, b, c], twins({ a: 'b', b: 'a' }))).toEqual([a, b, c]);
    // c sits first: its twin b is pulled after it.
    expect(twinAdjacentOrder([c, a, b], twins({ c: 'b', b: 'c' }))).toEqual([c, b, a]);
  });

  it('picks the earliest still-unplaced co-twin unit when several members have twins', () => {
    const couple = unit('a', 'b');
    const aTwin = unit('a2');
    const bTwin = unit('b2');
    // The old ordered.find returned the first candidate in `ordered`: a's twin
    // is earlier, so it is the one pulled in.
    expect(twinAdjacentOrder([couple, aTwin, bTwin], twins({ a: 'a2', b: 'b2' }))).toEqual([
      couple,
      aTwin,
      bTwin,
    ]);
    // Reversed input order makes a's twin the earliest candidate.
    expect(twinAdjacentOrder([couple, bTwin, aTwin], twins({ a: 'a2', b: 'b2' }))).toEqual([
      couple,
      bTwin,
      aTwin,
    ]);
  });

  it('never places a unit twice', () => {
    const a = unit('a');
    const b = unit('b');
    expect(twinAdjacentOrder([a, b], twins({ a: 'b', b: 'a' }))).toEqual([a, b]);
  });
});

describe('roman numerals', () => {
  it('writes generation labels and falls back to I', () => {
    expect([roman(0), roman(1), roman(4), roman(9), roman(10), roman(14)]).toEqual([
      'I',
      'I',
      'IV',
      'IX',
      'X',
      'XIV',
    ]);
  });
});
