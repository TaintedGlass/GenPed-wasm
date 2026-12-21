import { at } from './at';
import { describe, expect, it } from 'vitest';
import type { Person } from '../types/genetics';
import { MAX_STORED_PERSONS, personCapRefusal } from './families';
import { parseQuickAdd } from './quickAdd';

function person(id: string, label: string, sex: Person['sex']): Person {
  return {
    id,
    label,
    sex,
    affected: null,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
  };
}

describe('parseQuickAdd', () => {
  it('reads a trio, with roles taken from the parents’ sex', () => {
    const result = parseQuickAdd('I-1 M unaffected\nI-2 F unaffected\nII-1 F affected : I-1, I-2', []);
    expect(result.warnings).toEqual([]);
    expect(result.persons.map((p) => [p.label, p.sex, p.affected])).toEqual([
      ['I-1', 'Male', false],
      ['I-2', 'Female', false],
      ['II-1', 'Female', true],
    ]);
    expect(result.persons[2]).toMatchObject({
      mother_id: at(result.persons, 1).id,
      father_id: at(result.persons, 0).id,
    });
  });

  it('links to people already on the chart, case-insensitively', () => {
    const existing = [person('p1', 'I-1', 'Male'), person('p2', 'I-2', 'Female')];
    const result = parseQuickAdd('II-1 U ? : i-1 i-2', existing);
    expect(result.persons[0]).toMatchObject({ mother_id: 'p2', father_id: 'p1' });
  });

  it('fills a free role with an unknown-sex parent', () => {
    const result = parseQuickAdd('A U U\nB U U : A', []);
    expect(result.persons[1]).toMatchObject({
      mother_id: at(result.persons, 0).id,
      father_id: null,
    });
  });

  it('gives a known-sex parent its role even when an unknown-sex parent comes first', () => {
    // The unknown-sex I-1 used to take the mother slot, pushing the female
    // I-2 into father_id: a woman recorded as a father.
    const result = parseQuickAdd('I-1 U U\nI-2 F U\nIII-1 F affected : I-1, I-2', []);
    expect(result.persons[2]).toMatchObject({
      mother_id: at(result.persons, 1).id,
      father_id: at(result.persons, 0).id,
    });
  });

  it('reports warnings on the physical line, not the ; segment index', () => {
    const result = parseQuickAdd('A M U; B M U\nC M U : Nobody', []);
    expect(result.warnings.some((warning) => warning.startsWith('Line 2:'))).toBe(true);
    expect(result.warnings.some((warning) => warning.startsWith('Line 3:'))).toBe(false);
  });

  it('warns instead of guessing when a parent name is unknown or ambiguous', () => {
    const existing = [person('p1', 'A', 'Male'), person('p2', 'A', 'Female')];
    const result = parseQuickAdd('C M A : A\nD M A : Nobody', existing);
    expect(result.persons[0]).toMatchObject({ mother_id: null, father_id: null });
    expect(result.warnings.some((w) => w.includes('names 2 people'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('no person named "Nobody"'))).toBe(true);
  });

  it.each([
    ['men', 'A M U\nB M U\nC M U : A, B', 'father_id', 'mother_id'],
    ['women', 'A F U\nB F U\nC F U : A, B', 'mother_id', 'father_id'],
  ] as const)(
    'drops a second same-sex parent (%s) instead of filling the opposite role',
    (same, text, kept, dropped) => {
      const result = parseQuickAdd(text, []);
      const child = at(result.persons, 2);
      // Both men, or both women, cannot be a child's parents: without the
      // guard the second one filled the opposite role and the result claimed
      // a male mother (or a female father) with no warning.
      expect(child[kept]).toBe(at(result.persons, 0).id);
      expect(child[dropped]).toBeNull();
      expect(result.warnings.some((w) => w.includes(`two ${same} cannot be parents`))).toBe(true);
    },
  );

  it('still fills both roles with two unknown-sex parents', () => {
    const result = parseQuickAdd('A U U\nB U U\nC M U : A, B', []);
    expect(result.persons[2]).toMatchObject({
      mother_id: at(result.persons, 0).id,
      father_id: at(result.persons, 1).id,
    });
    expect(result.warnings).toEqual([]);
  });

  it('keeps a colon inside a label instead of treating it as the parent separator', () => {
    // `II:1` is a label, not person `II` with `1` as a parent name: splitting at
    // the first colon misread the line and produced bogus parent warnings.
    const result = parseQuickAdd('I:1 M U\nI:2 F U\nII:1 F affected : I:1, I:2', []);
    expect(result.warnings).toEqual([]);
    expect(result.persons.map((p) => p.label)).toEqual(['I:1', 'I:2', 'II:1']);
    expect(result.persons[2]).toMatchObject({
      mother_id: at(result.persons, 1).id,
      father_id: at(result.persons, 0).id,
    });
  });

  it('reads a carrier flag with or without a phenotype', () => {
    // `A F carrier` used to drop the flag silently: the carrier keyword was
    // only read from the fourth token, the one after a phenotype.
    const result = parseQuickAdd('A F carrier\nB M affected carrier\nC M U', []);
    expect(result.persons.map((p) => [p.affected, p.obligate_carrier])).toEqual([
      [null, true],
      [true, true],
      [false, false],
    ]);
  });

  it('warns when a new label repeats an existing one', () => {
    const result = parseQuickAdd('A M A', [person('p1', 'A', 'Female')]);
    expect(at(result.persons, 0).label).toBe('A');
    expect(result.warnings.some((w) => w.includes('already exists'))).toBe(true);
  });

  it('reads several entries from one line and skips comments', () => {
    const result = parseQuickAdd('# family\nA M A; B F U', []);
    expect(result.persons.map((p) => p.label)).toEqual(['A', 'B']);
  });

  it('refuses a pasted block that would take the chart past the person cap (FINAL-FIX-IMPORT 1)', () => {
    // The commit gate the App applies before adding quick-add people: the
    // chart plus this paste must stay within the cap the stored-chart readers
    // enforce, or the chart would save past the cap and refuse to load on
    // reload. The refusal is computed before any commit, so nothing is added.
    const existing = Array.from({ length: MAX_STORED_PERSONS - 2 }, (_, i) =>
      person(`p${i}`, `P${i}`, 'Unknown'),
    );
    const pasted = Array.from({ length: 5 }, (_, i) => `New${i} M U`).join('\n');
    const result = parseQuickAdd(pasted, existing);
    expect(result.persons).toHaveLength(5);
    const total = existing.length + result.persons.length;
    expect(total).toBe(MAX_STORED_PERSONS + 3);
    expect(personCapRefusal('Quick add', total)).toContain('Quick add');
    expect(personCapRefusal('Quick add', total)).toContain('1,003 people');
  });

  it('allows a paste that lands the chart exactly on the cap', () => {
    const existing = Array.from({ length: MAX_STORED_PERSONS - 2 }, (_, i) =>
      person(`p${i}`, `P${i}`, 'Unknown'),
    );
    const pasted = Array.from({ length: 2 }, (_, i) => `New${i} M U`).join('\n');
    const result = parseQuickAdd(pasted, existing);
    expect(result.persons).toHaveLength(2);
    expect(personCapRefusal('Quick add', existing.length + result.persons.length)).toBeNull();
  });

  it('refuses a >1000-line paste onto an empty chart, committing nothing', () => {
    const pasted = Array.from({ length: MAX_STORED_PERSONS + 1 }, (_, i) => `N${i} M U`).join('\n');
    const result = parseQuickAdd(pasted, []);
    expect(result.persons.length).toBeGreaterThan(MAX_STORED_PERSONS);
    // The App-side gate refuses the whole batch (FINAL-FIX-IMPORT 1), so the
    // chart keeps its previous people: zero of these are committed.
    expect(personCapRefusal('Quick add', result.persons.length)).not.toBeNull();
    expect(personCapRefusal('Quick add', MAX_STORED_PERSONS)).toBeNull();
  });
});
