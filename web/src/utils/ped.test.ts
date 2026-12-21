import { at } from './at';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, type Person } from '../types/genetics';
import { coupleKey } from '../engine/relationships';
import { pedRoundTripLosses, pedText } from './export';
import { MAX_STORED_PERSONS } from './families';
import { parsePed } from './ped';

function person(overrides: Partial<Person> & Pick<Person, 'id'>): Person {
  return {
    label: overrides.id,
    sex: 'Unknown',
    affected: null,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    ...overrides,
  };
}

describe('parsePed', () => {
  it('round-trips the table the app exports', () => {
    const persons = [
      person({ id: 'F', sex: 'Male', affected: false }),
      person({ id: 'M', sex: 'Female', affected: false }),
      person({ id: 'C', sex: 'Male', affected: true, mother_id: 'M', father_id: 'F' }),
      person({ id: 'U', sex: 'Unknown', affected: null }),
    ];
    const parsed = parsePed(pedText(persons, 'FAM'));
    expect(parsed.persons.map((p) => [p.id, p.sex, p.affected])).toEqual([
      ['F', 'Male', false],
      ['M', 'Female', false],
      ['C', 'Male', true],
      ['U', 'Unknown', null],
    ]);
    expect(parsed.persons[2]).toMatchObject({ mother_id: 'M', father_id: 'F' });
    expect(parsed.couples).toEqual([['F', 'M']]);
  });

  it('reads the six-column codes and ignores genotype columns', () => {
    const parsed = parsePed(
      ['# a comment', '', 'FAM1 1 0 0 1 1 A A G G', 'FAM1 2 0 0 2 2 A G A G'].join('\n'),
    );
    expect(parsed.persons[0]).toMatchObject({ id: '1', sex: 'Male', affected: false });
    expect(parsed.persons[1]).toMatchObject({ id: '2', sex: 'Female', affected: true });
  });

  it('reads classic-Mac CR line endings instead of swallowing every row after the first', () => {
    // Splitting only on LF read the whole table as one row: every person
    // after the first vanished into "genotype columns".
    const parsed = parsePed('F 1 0 0 1 0\rF 2 0 0 2 0\rF 3 1 2 1 1');
    expect(parsed.persons.map((p) => p.id)).toEqual(['1', '2', '3']);
    expect(parsed.persons[2]).toMatchObject({ father_id: '1', mother_id: '2' });
    expect(parsed.couples).toEqual([['1', '2']]);
  });

  it('rejects a row with too few columns', () => {
    expect(() => parsePed('FAM 1 0 0 1')).toThrow(/needs at least six/);
  });

  it('rejects duplicate ids within one family', () => {
    expect(() => parsePed('F 1 0 0 1 0\nF 1 0 0 2 0')).toThrow(/Duplicate individual id/);
  });

  it('refuses a table holding more than one family instead of colliding on ids', () => {
    // PED ids are scoped to their family column, so F1's 1 and F2's 1 are two
    // people. The app reads one family per file and uses ids chart-wide, so
    // the table is refused with a message about splitting it, not with a
    // misleading duplicate-id error.
    expect(() => parsePed('F1 1 0 0 1 0\nF2 1 0 0 2 0')).toThrow(/more than one family/);
    expect(() => parsePed('F1 1 0 0 1 0\nF2 2 0 0 2 0')).toThrow(/one family per file/);
    expect(() => parsePed('F1 1 0 0 1 0\nF2 1 0 0 2 0')).not.toThrow(/Duplicate/);
  });

  it('reads a single-family table, including the family id the app writes', () => {
    const persons = [
      person({ id: 'F', sex: 'Male' }),
      person({ id: 'M', sex: 'Female' }),
      person({ id: 'C', sex: 'Male', mother_id: 'M', father_id: 'F' }),
    ];
    const parsed = parsePed(pedText(persons, 'FAM-MY-CHART'));
    expect(parsed.persons.map((p) => p.id)).toEqual(['F', 'M', 'C']);
    expect(parsed.couples).toEqual([['F', 'M']]);
  });

  it('reads -9 as a missing parent, the other standard PED missing code', () => {
    const parsed = parsePed('F 1 -9 -9 1 0');
    expect(parsed.persons[0]).toMatchObject({ mother_id: null, father_id: null });
  });

  it('refuses an unrecognised sex code rather than reading it as unknown', () => {
    // The JSON import refuses an invalid sex; PED used to read "3" as unknown.
    expect(() => parsePed('F 1 0 0 3 0')).toThrow(/unrecognised sex code "3"/);
    expect(at(parsePed('F 1 0 0 0 0').persons, 0).sex).toBe('Unknown');
    expect(at(parsePed('F 1 0 0 -9 0').persons, 0).sex).toBe('Unknown');
  });

  it('refuses an unrecognised phenotype code rather than reading it as not recorded', () => {
    expect(() => parsePed('F 1 0 0 1 7')).toThrow(/unrecognised phenotype code "7"/);
    expect(at(parsePed('F 1 0 0 1 -9').persons, 0).affected).toBeNull();
  });

  it('reports a same-sex parent before a cycle, the order the JSON import uses', () => {
    // A and B are two men and C's parents; A is also C's child, so the file is
    // both same-sex and cyclic. Both readers must name the same first fault.
    const rows = ['F A D 0 1 0', 'F B 0 0 1 0', 'F C A B 0 0', 'F D A 0 1 0'];
    expect(() => parsePed(rows.join('\n'))).toThrow(/cannot reproduce/);
    expect(() => parsePed(rows.join('\n'))).not.toThrow(/cycle/);
  });

  it('rejects an id that would make a partner key ambiguous', () => {
    // Partner edges are stored as “a|b”, so a bar inside an id corrupts them.
    expect(() => parsePed('F x|y 0 0 1 0')).toThrow(/contains “\|”/);
  });

  it('rejects a parent who is not in the table', () => {
    expect(() => parsePed('F 1 9 0 1 0')).toThrow(/missing parent "9"/);
  });

  it('rejects two same-sex parents', () => {
    expect(() =>
      parsePed(['F F1 0 0 1 0', 'F F2 0 0 1 0', 'F C F1 F2 0 0'].join('\n')),
    ).toThrow(/cannot reproduce/);
  });

  it('rejects a parent cycle', () => {
    // A is B's father and B is A's father: the JSON importer refuses this,
    // and the README promises PED rows get the same validation.
    expect(() => parsePed(['F A B 0 1 0', 'F B A 0 1 0'].join('\n'))).toThrow(/cycle/);
  });

  it('rejects a longer parent cycle', () => {
    expect(() =>
      parsePed(['F A B 0 1 0', 'F B C 0 1 0', 'F C A 0 1 0'].join('\n')),
    ).toThrow(/cycle/);
  });

  it('accepts the deepest chain under the cap instead of overflowing the stack (FINAL-FIX-IMPORT 2)', () => {
    // A 5,000-row chain is past the person cap now and refused on size
    // before the walk, so the stack-safety check uses the largest chain
    // that still parses: at the cap, youngest row first, so the cycle
    // check descends the whole chain.
    const count = MAX_STORED_PERSONS;
    const rows = Array.from({ length: count }, (_, depth) => {
      const i = count - 1 - depth;
      return `FAM c${i} ${i > 0 ? `c${i - 1}` : '0'} 0 1 0`;
    });
    const parsed = parsePed(rows.join('\n'));
    expect(parsed.persons).toHaveLength(count);
    expect(parsed.persons[0]).toMatchObject({ id: `c${count - 1}`, father_id: `c${count - 2}` });
    expect(parsed.persons[count - 1]).toMatchObject({ id: 'c0', father_id: null });
  });

  it('reports the deepest chain under the cap closed into a cycle instead of crashing (FINAL-FIX-IMPORT 2)', () => {
    const count = MAX_STORED_PERSONS;
    const rows = Array.from({ length: count }, (_, depth) => {
      const i = count - 1 - depth;
      return `FAM c${i} ${i > 0 ? `c${i - 1}` : `c${count - 1}`} 0 1 0`;
    });
    expect(() => parsePed(rows.join('\n'))).toThrow(/Parent links form a cycle: c\d+ → c\d+/);
    expect(() => parsePed(rows.join('\n'))).not.toThrow(/call stack|RangeError/);
  });

  it('rejects the id "0", which PED reads as no person', () => {
    expect(() => parsePed('F 0 0 0 1 0')).toThrow(/"0"|no individual id/);
  });

  it('rejects the id "-9", which PED also reads as no person', () => {
    // A person literally named -9 lost their own row and every link to them.
    expect(() => parsePed('F -9 0 0 1 0')).toThrow(/"-9"/);
  });

  it('refuses an over-cap table with the cap sentence before any cycle walk (FINAL-FIX-IMPORT 2)', () => {
    // One past the cap, and also a cycle: the count check runs first, so the
    // refusal names the size, not the loop — a hostile pick is refused
    // without paying for the parent-cycle walk.
    const count = MAX_STORED_PERSONS + 1;
    const rows = Array.from({ length: count }, (_, i) => {
      const father = i === 0 ? `p${count - 1}` : `p${i - 1}`;
      return `FAM p${i} ${father} 0 1 0`;
    });
    const text = rows.join('\n');
    expect(() => parsePed(text)).toThrow(/holds 1,001 people/);
    expect(() => parsePed(text)).toThrow(/more than the 1,000/);
    expect(() => parsePed(text)).not.toThrow(/cycle/);
  });

  it('accepts a table exactly at the cap', () => {
    const count = MAX_STORED_PERSONS;
    const rows = Array.from({ length: count }, (_, i) => `FAM p${i} 0 0 1 0`);
    const parsed = parsePed(rows.join('\n'));
    expect(parsed.persons).toHaveLength(count);
  });
});

describe('pedRoundTripLosses', () => {
  const trio = [
    person({ id: 'F', sex: 'Male' }),
    person({ id: 'M', sex: 'Female' }),
    person({ id: 'C', sex: 'Male', mother_id: 'M', father_id: 'F' }),
  ];

  it('names nothing for a chart the six columns carry exactly', () => {
    expect(pedRoundTripLosses(trio, { ...DEFAULT_CONFIG }, [])).toEqual([]);
  });

  it('names each loss the chart actually uses', () => {
    const persons = [
      person({
        id: 'a',
        label: 'I-1',
        sex: 'Male',
        obligate_carrier: true,
        deceased: true,
        generation: 0,
        twin: { id: 'b', zygosity: 'MZ' },
      }),
      person({
        id: 'b',
        label: 'I-2',
        sex: 'Female',
        generation: 0,
        twin: { id: 'a', zygosity: 'MZ' },
      }),
      person({ id: 'c', label: 'II-1', sex: 'Female', mother_id: 'b', father_id: 'a' }),
      person({ id: 'd', label: 'II-2', sex: 'Male' }),
      person({ id: 'e', label: 'II-3', sex: 'Female' }),
    ];
    const losses = pedRoundTripLosses(
      persons,
      { ...DEFAULT_CONFIG, penetrance: 0.8, allele_freq_q: 0.05 },
      // a|b is implied by their shared child, d|e is a childless couple.
      [coupleKey('d', 'e'), coupleKey('a', 'b')],
    );
    expect(losses).toHaveLength(7);
    const text = losses.join(' ');
    expect(text).toMatch(/5 labels differ/);
    expect(text).toMatch(/obligate carrier/);
    expect(text).toMatch(/deceased/);
    expect(text).toMatch(/2 explicit generations are lost/);
    expect(text).toMatch(/2 twin links are lost/);
    expect(text).toMatch(/explicit couple without a shared child/);
    expect(text).toMatch(/penetrance, allele frequency q/);
  });

  it('loses those fields through pedText → parsePed, matching the detector', () => {
    const persons = [
      person({
        id: 'a',
        label: 'I-1',
        sex: 'Male',
        obligate_carrier: true,
        deceased: true,
        generation: 0,
        twin: { id: 'b', zygosity: 'MZ' },
      }),
      person({ id: 'b', label: 'I-2', sex: 'Female', twin: { id: 'a', zygosity: 'MZ' } }),
      person({ id: 'c', label: 'II-1', sex: 'Female', mother_id: 'b', father_id: 'a' }),
      person({ id: 'd', label: 'II-2', sex: 'Male' }),
      person({ id: 'e', label: 'II-3', sex: 'Female' }),
    ];
    const parsed = parsePed(pedText(persons, 'FAM'));
    expect(
      parsed.persons.map((p) => [
        p.id,
        p.label,
        p.obligate_carrier,
        p.deceased,
        p.generation ?? null,
        p.twin?.id ?? null,
      ]),
    ).toEqual([
      ['a', 'a', false, false, null, null],
      ['b', 'b', false, false, null, null],
      ['c', 'c', false, false, null, null],
      ['d', 'd', false, false, null, null],
      ['e', 'e', false, false, null, null],
    ]);
    // The shared-child couple survives; the childless d|e does not.
    expect(parsed.couples).toEqual([['a', 'b']]);
  });
});
