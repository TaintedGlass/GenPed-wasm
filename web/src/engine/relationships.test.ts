import { describe, expect, it } from 'vitest';
import { analyzePedigree } from './genetics';
import {
  ambiguousPersonIds,
  canBePartners,
  conflictingPartner,
  coupleFromKey,
  coupleKey,
  parentCycleProblem,
  partnerSexConflict,
  pairMemoKey,
  partnerIds,
  personIdProblem,
} from './relationships';
import { DEFAULT_CONFIG, type Person } from '../types/genetics';

function p(
  id: string,
  sex: Person['sex'],
  affected = false,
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

describe('person ids', () => {
  it('accepts ordinary ids and refuses the ones that break couple keys', () => {
    expect(personIdProblem('n1-abc')).toBeNull();
    expect(personIdProblem('00')).toBeNull();
    // A partner edge is stored as “a|b”: a bar in an id makes it ambiguous.
    expect(personIdProblem('x|y')).toMatch(/contains “\|”/);
    expect(personIdProblem('two words')).toMatch(/whitespace/);
    expect(personIdProblem('tab\tid')).toMatch(/whitespace/);
    // PED spells “no person” as 0, so an id of "0" would vanish on round-trip.
    expect(personIdProblem('0')).toMatch(/“0”/);
    // PLINK/PED's other missing-person code: same refusal as "0".
    expect(personIdProblem('-9')).toMatch(/“-9”/);
  });

  it('treats an empty parent id as no link in the cycle walk', () => {
    // A person literally named "" exists, and the child names "" as a parent
    // while that person names the child: reading "" as a link invents a loop.
    const cycle = parentCycleProblem([
      { id: 'C', label: 'C', mother_id: '', father_id: null },
      { id: '', label: 'ghost', mother_id: 'C', father_id: null },
    ]);
    expect(cycle).toBeNull();
  });

  it('keeps in-memory pair keys injective when an id contains the separator', () => {
    // The stored couple form stays readable (`a|b`), but a memo must not read
    // x + y|z and x|y + z as one pair.
    expect(pairMemoKey('x', 'y|z')).not.toBe(pairMemoKey('x|y', 'z'));
    expect(pairMemoKey('a', 'b')).toBe(pairMemoKey('b', 'a'));
  });

  it('lists the ambiguous ids in a chart', () => {
    expect(
      ambiguousPersonIds([p('A', 'Female'), p('x|y', 'Male'), p('B C', 'Female'), p('0', 'Male')]),
    ).toEqual(['x|y', 'B C', '0']);
  });
});

describe('partner keys', () => {
  it('round-trips a pair through its key in either order', () => {
    expect(coupleKey('a', 'b')).toBe('a|b');
    expect(coupleKey('b', 'a')).toBe('a|b');
    expect(coupleFromKey(coupleKey('a', 'b'))).toEqual(['a', 'b']);
    expect(coupleFromKey(coupleKey('b', 'a'))).toEqual(['a', 'b']);
  });

  it('refuses a key that does not hold exactly two non-empty parts', () => {
    // An id containing “|” makes the pair ambiguous: x|y|z could be three
    // different couples, and guessing one would link the wrong people.
    expect(coupleFromKey('x|y|z')).toBeNull();
    expect(coupleFromKey('solo')).toBeNull();
    expect(coupleFromKey('|b')).toBeNull();
    expect(coupleFromKey('a|')).toBeNull();
    expect(coupleFromKey('')).toBeNull();
  });
});

describe('partner sex compatibility', () => {
  it('refuses two men and two women', () => {
    expect(canBePartners('Male', 'Male')).toBe(false);
    expect(canBePartners('Female', 'Female')).toBe(false);
  });

  it('allows a man and a woman, in either order', () => {
    expect(canBePartners('Male', 'Female')).toBe(true);
    expect(canBePartners('Female', 'Male')).toBe(true);
  });

  it('allows an unknown-sex person with anyone', () => {
    expect(canBePartners('Unknown', 'Male')).toBe(true);
    expect(canBePartners('Unknown', 'Female')).toBe(true);
    expect(canBePartners('Unknown', 'Unknown')).toBe(true);
    expect(canBePartners('Male', 'Unknown')).toBe(true);
    expect(canBePartners('Female', 'Unknown')).toBe(true);
  });

  it('explains why a pair is refused', () => {
    const men = partnerSexConflict(p('A', 'Male'), p('B', 'Male'));
    expect(men).toMatch(/two men/);
    const women = partnerSexConflict(p('A', 'Female'), p('B', 'Female'));
    expect(women).toMatch(/two women/);
    expect(partnerSexConflict(p('A', 'Male'), p('B', 'Female'))).toBeNull();
  });
});

describe('partner links', () => {
  it('finds a partner whose sex conflicts, for a sex change', () => {
    // B is about to become male, and A is already male.
    const persons = [p('A', 'Male'), p('B', 'Female')];
    const conflict = conflictingPartner(persons, ['A|B'], 'B', 'Male');
    expect(conflict?.id).toBe('A');
  });

  it('reports no conflict when the partner is the opposite sex', () => {
    // A is about to become female, and B is male, so they can still pair.
    const persons = [p('A', 'Male'), p('B', 'Male')];
    expect(conflictingPartner(persons, ['A|B'], 'A', 'Female')).toBeNull();
  });

  it('finds a partner through a shared child, not only an explicit link', () => {
    // A and B share a child, and B is about to become male like A.
    const persons = [p('A', 'Male'), p('B', 'Female'), p('C', 'Male', false, 'B', 'A')];
    const conflict = conflictingPartner(persons, [], 'B', 'Male');
    expect(conflict?.id).toBe('A');
  });

  it('does not flag an unknown-sex partner', () => {
    // A is about to become male, but B's sex is unknown, so they may still
    // turn out to be a man and a woman.
    const persons = [p('A', 'Male'), p('B', 'Unknown')];
    expect(conflictingPartner(persons, ['A|B'], 'A', 'Male')).toBeNull();
  });

  it('skips an ambiguous couple key instead of reading a different couple', () => {
    const persons = [p('a', 'Male'), p('b', 'Male'), p('c', 'Male')];
    // a|b|c is three ids, not the pair (a, b): no partner is guessed.
    expect(partnerIds(persons, ['a|b|c'], 'a')).toEqual([]);
    expect(conflictingPartner(persons, ['a|b|c'], 'a', 'Female')).toBeNull();
  });

  it('treats an empty id as naming nobody', () => {
    // Every child with no recorded parent has an empty parent id; the Rust
    // partner walk filters it, so the TS lookup must not answer for it.
    const persons = [
      p('', 'Male'),
      { ...p('C', 'Unknown'), mother_id: '' },
      p('F', 'Male'),
    ];
    expect(partnerIds(persons, [], '')).toEqual([]);
  });
});

describe('parent cycles', () => {
  function chain(count: number, closeCycle = false): Person[] {
    // Youngest first: the check starts at the youngest person, so its parent
    // walk descends the whole `count`-deep chain before reaching a founder —
    // a recursive walk would need `count` stack frames for that descent.
    const people = Array.from({ length: count }, (_, i) => {
      const id = `c${i}`;
      return p(id, i % 2 ? 'Female' : 'Male', false, null, i > 0 ? `c${i - 1}` : closeCycle ? `c${count - 1}` : null);
    });
    return closeCycle ? [...people].reverse() : people.reverse();
  }

  it('tolerates a 5000-deep acyclic chain', () => {
    expect(parentCycleProblem(chain(5000))).toBeNull();
  });

  it('reports a 5000-deep chain closed into a cycle instead of crashing', () => {
    const problem = parentCycleProblem(chain(5000, true));
    expect(problem).toMatch(/^Parent links form a cycle: /);
    expect(problem).toContain('c4999 → c4998');
    expect(problem).toContain('c1 → c0 → c4999');
    expect(problem).not.toMatch(/RangeError|call stack/);
  });

  it('reconstructs the loop from the visiting stack, label or id, at a back-edge', () => {
    // b → c → b: the loop reported is the slice of the DFS path from b on,
    // closed by repeating b; a is on the path but outside the loop.
    const persons = [
      p('a', 'Male', false, null, 'b'),
      p('b', 'Male', false, null, 'c'),
      p('c', 'Male', false, null, 'b'),
    ];
    expect(parentCycleProblem(persons)).toBe('Parent links form a cycle: b → c → b.');
    const labeled = persons.map((person) => ({ ...person, label: `L-${person.id}` }));
    expect(parentCycleProblem(labeled)).toBe('Parent links form a cycle: L-b → L-c → L-b.');
  });

  it('visits mother before father, so the first reported cycle matches the old walk', () => {
    // a's mother is m and father is f; both lead into the same m–f loop.
    // Starting at a, a mother-first walk goes a → m → f and the back-edge
    // lands on m, so the loop is named from m; a father-first walk would
    // name the same loop from f. This pins the old walk's choice.
    const persons = [
      p('a', 'Male', false, 'm', 'f'),
      p('m', 'Female', false, null, 'f'),
      p('f', 'Male', false, 'm', null),
    ];
    expect(parentCycleProblem(persons)).toBe('Parent links form a cycle: m → f → m.');
  });

  it('truncates a long loop to its head, an ellipsis, its tail and the total count', () => {
    // Spelling all 100 labels would run to hundreds of characters of
    // arrow-joined names; the loop is named by its first six, its last two,
    // the closing repeat and the rendered count (100 + closing repeat).
    const problem = parentCycleProblem(chain(100, true));
    expect(problem).toBe(
      'Parent links form a cycle: c99 → c98 → c97 → c96 → c95 → c94 → … → c1 → c0 → c99 (101 people in the loop).',
    );
    expect(problem).not.toContain('c50 → c49');
  });

  it('keeps a 2000-cycle message short enough to read as a toast', () => {
    const problem = parentCycleProblem(chain(2000, true));
    expect(problem).not.toBeNull();
    expect(problem!.length).toBeLessThan(500);
    expect(problem).toContain('…');
    expect(problem).toContain('(2,001 people in the loop)');
  });

  it('spells a 12-person loop in full but truncates a 13-person loop', () => {
    // The threshold is more than 12 distinct people in the loop.
    const full = parentCycleProblem(chain(12, true));
    expect(full).not.toContain('…');
    expect(full).toContain('c0 → c11');
    const truncated = parentCycleProblem(chain(13, true));
    expect(truncated).toBe(
      'Parent links form a cycle: c12 → c11 → c10 → c9 → c8 → c7 → … → c1 → c0 → c12 (14 people in the loop).',
    );
  });
});

describe('the solver tolerates a same-sex couple it is handed', () => {
  it('reports the impossible parents as a warning', () => {
    const report = analyzePedigree({
      schema_version: 1,
      persons: [p('M', 'Male'), p('F', 'Male'), p('C', 'Male', false, 'M', 'F')],
      config: { ...DEFAULT_CONFIG },
    });
    expect(
      report.warnings.some((w) => w.includes('cannot reproduce')),
    ).toBe(true);
  });
});
