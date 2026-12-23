/**
 * The solver-input sanitiser at the Wasm boundary.
 *
 * The Rust deserialiser is strict: an unknown `Sex` or `InheritanceMode`
 * variant, or a non-boolean where a bool belongs, rejects the whole payload
 * and retires the Wasm path for the session. These tests pin the coercions
 * that keep one stale stored value from doing that — each one mirrors what
 * the reference engine (`engine/genetics.ts`) does with the same value — and
 * pin the other direction too: a payload a current build writes passes
 * through byte-identical.
 */
import { at } from '../utils/at';
import { describe, expect, it } from 'vitest';
import type { PedigreeInput, Person } from '../types/genetics';
import { DEFAULT_CONFIG } from '../types/genetics';
import { sanitiseInput } from './sanitise';

function person(overrides: Partial<Person> = {}): Person {
  return {
    id: 'A',
    label: 'A',
    sex: 'Female',
    affected: false,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    generation: null,
    ...overrides,
  };
}

function input(overrides: Partial<PedigreeInput> = {}): PedigreeInput {
  return {
    schema_version: 1,
    persons: [person()],
    config: { ...DEFAULT_CONFIG },
    ...overrides,
  };
}

/** A payload exactly as a current build writes it: every field present and valid. */
function validInput(): PedigreeInput {
  return input({
    persons: [
      person({ id: 'A', sex: 'Female', affected: true, generation: 1 }),
      person({
        id: 'B',
        sex: 'Male',
        affected: null,
        obligate_carrier: true,
        deceased: true,
        generation: 1,
      }),
      person({
        id: 'C',
        sex: 'Unknown',
        affected: false,
        mother_id: 'A',
        father_id: 'B',
        twin: { id: 'D', zygosity: 'DZ' },
        generation: 2,
      }),
    ],
    target_modes: ['AutosomalDominant', 'YLinked'],
    target_individual_id: 'C',
    couples: [['A', 'B']],
    marker_evidence: [
      {
        marker_id: 'rs1',
        observed_dosages: { A: 1, C: 0 },
        error_rate: 0.01,
        error_rates: { A: 0.02 },
        likelihoods: { B: [0.5, 0.25] },
      },
    ],
  });
}

describe('sanitiseInput', () => {
  it.each(['Male', 'Female', 'Unknown'] as const)('keeps a valid sex (%s)', (sex) => {
    const out = sanitiseInput(input({ persons: [person({ sex })] }));
    expect(at(out.persons, 0).sex).toBe(sex);
  });

  it.each(['male', 'M', 'female', 'F', 'other', ''])(
    'coerces the unexpected sex %j to Unknown',
    (sex) => {
      // Rust's Sex enum rejects these spellings and would retire the whole
      // module over one stale stored value. The reference engine reads any
      // non-Male/Female sex as unknown too, so Unknown is the same answer.
      const out = sanitiseInput(
        input({ persons: [person({ sex: sex as unknown as Person['sex'] })] }),
      );
      expect(at(out.persons, 0).sex).toBe('Unknown');
    },
  );

  it.each([null, undefined, 1, true])('coerces a non-string sex (%j) to Unknown', (sex) => {
    const out = sanitiseInput(
      input({ persons: [person({ sex: sex as unknown as Person['sex'] })] }),
    );
    expect(at(out.persons, 0).sex).toBe('Unknown');
  });

  it('drops unknown target_modes members and keeps the valid ones, in order', () => {
    const out = sanitiseInput(
      input({
        target_modes: ['AutosomalDominant', 'Bogus', 'YLinked', 42] as unknown as
          PedigreeInput['target_modes'],
      }),
    );
    expect(out.target_modes).toEqual(['AutosomalDominant', 'YLinked']);
  });

  it('leaves an all-bogus target_modes list empty, which both engines read as all six', () => {
    // Empty means unrestricted on both engines: genetics.ts falls back to
    // ALL_MODES when the list is empty, and the Rust solve does the same.
    const out = sanitiseInput(input({ target_modes: ['Bogus'] as unknown as PedigreeInput['target_modes'] }));
    expect(out.target_modes).toEqual([]);
  });

  it('passes null and absent target_modes through unchanged', () => {
    expect(sanitiseInput(input({ target_modes: null })).target_modes).toBeNull();
    expect(sanitiseInput(input()).target_modes).toBeUndefined();
  });

  it('drops a non-array target_modes to absent (unrestricted) instead of rejecting', () => {
    const out = sanitiseInput(
      input({
        target_modes: 'AutosomalDominant' as unknown as PedigreeInput['target_modes'],
      }),
    );
    expect(out.target_modes).toBeUndefined();
  });

  it('keeps valid affected values, including null (not recorded)', () => {
    expect(at(sanitiseInput(input({ persons: [person({ affected: true })] })).persons, 0).affected).toBe(true);
    expect(at(sanitiseInput(input({ persons: [person({ affected: false })] })).persons, 0).affected).toBe(false);
    expect(at(sanitiseInput(input({ persons: [person({ affected: null })] })).persons, 0).affected).toBeNull();
  });

  it('coerces a non-boolean affected by truthiness, as the reference engine reads it', () => {
    // genetics.ts: null is no evidence; anything else is read by truthiness
    // (`person.affected ? affected : unaffected`). Mirroring that keeps the
    // two engines on the same likelihood the Rust bool would otherwise
    // reject outright.
    const cases: [unknown, boolean][] = [
      [undefined, false],
      ['yes', true],
      [1, true],
      [0, false],
      ['', false],
    ];
    for (const [value, expected] of cases) {
      const out = sanitiseInput(
        input({ persons: [person({ affected: value as unknown as Person['affected'] })] }),
      );
      expect(at(out.persons, 0).affected).toBe(expected);
    }
  });

  it('coerces non-boolean obligate_carrier and deceased by truthiness', () => {
    const out = sanitiseInput(
      input({
        persons: [
          person({
            obligate_carrier: 'yes' as unknown as Person['obligate_carrier'],
            deceased: 1 as unknown as Person['deceased'],
          }),
          person({
            id: 'B',
            obligate_carrier: undefined as unknown as Person['obligate_carrier'],
            deceased: null as unknown as Person['deceased'],
          }),
        ],
      }),
    );
    expect(at(out.persons, 0).obligate_carrier).toBe(true);
    expect(at(out.persons, 0).deceased).toBe(true);
    expect(at(out.persons, 1).obligate_carrier).toBe(false);
    expect(at(out.persons, 1).deceased).toBe(false);
  });

  it('coerces a non-string person id, label and parent ids to text', () => {
    const out = sanitiseInput(
      input({
        persons: [
          {
            ...person(),
            id: 42 as unknown as string,
            label: false as unknown as string,
            mother_id: 7 as unknown as string,
            father_id: undefined,
          },
        ],
      }),
    );
    expect(out.persons[0]).toMatchObject({
      id: '42',
      label: 'false',
      mother_id: '7',
      father_id: null,
    });
  });

  it('drops a null person instead of throwing before the fallback', () => {
    const out = sanitiseInput(
      input({ persons: [null, [], person({ id: 'B' })] as unknown as Person[] }),
    );
    expect(out.persons.map((entry) => entry.id)).toEqual(['B']);
  });

  it('keeps only well-shaped couples', () => {
    const out = sanitiseInput(
      input({
        couples: [{}, ['a'], ['a', 'b'], [1, 2]] as unknown as PedigreeInput['couples'],
      }),
    );
    expect(out.couples).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(sanitiseInput(input({ couples: null })).couples).toBeNull();
    expect(sanitiseInput(input()).couples).toBeUndefined();
  });

  it('drops a null marker evidence record instead of throwing', () => {
    const out = sanitiseInput(
      input({
        marker_evidence: [
          null as unknown as NonNullable<PedigreeInput['marker_evidence']>[number],
          { marker_id: 'rs1', observed_dosages: { A: 1 } },
        ],
      }),
    );
    expect(out.marker_evidence).toHaveLength(1);
    expect(at(out.marker_evidence ?? [], 0).marker_id).toBe('rs1');
  });

  it('drops a non-array persons list instead of throwing before the fallback', () => {
    const out = sanitiseInput(input({ persons: 'nope' as unknown as Person[] }));
    expect(out.persons).toEqual([]);
  });

  it('drops a non-array marker_evidence instead of making .map throw', () => {
    const out = sanitiseInput(
      input({ marker_evidence: { marker_id: 'rs1' } as unknown as PedigreeInput['marker_evidence'] }),
    );
    expect(out.marker_evidence).toBeUndefined();
    // Null keeps its meaning ("no evidence"), and an array still sanitises.
    expect(sanitiseInput(input({ marker_evidence: null })).marker_evidence).toBeNull();
    expect(
      at(
        sanitiseInput(
          input({
            marker_evidence: [
              { marker_id: 9 as unknown as string, observed_dosages: { A: 1 } },
            ],
          }),
        ).marker_evidence ?? [],
        0,
      ).marker_id,
    ).toBe('9');
  });

  it('coerces non-string target ids to text and keeps absence', () => {
    const out = sanitiseInput(
      input({
        target_individual_id: 3 as unknown as string,
        target_partner_id: null,
      }),
    );
    expect(out.target_individual_id).toBe('3');
    expect(out.target_partner_id).toBeNull();
    expect(sanitiseInput(input()).target_individual_id).toBeUndefined();
  });

  it('pins schema_version to 1, the only version the deserialiser knows', () => {
    expect(sanitiseInput(input({ schema_version: 2 })).schema_version).toBe(1);
  });

  it('carries the twin link as one projected pair on the wire', () => {
    const out = sanitiseInput(
      input({
        persons: [
          person({ id: 'A', twin: { id: 'B', zygosity: 'MZ' } }),
          person({ id: 'B', twin: { id: 'A', zygosity: 'MZ' } }),
          person({ id: 'C' }),
        ],
      }),
    );
    expect(out.persons.map((p) => [p.twin_id, p.twin_zygosity])).toEqual([
      ['B', 'MZ'],
      ['A', 'MZ'],
      [null, null],
    ]);
  });

  it('repairs the old independent twin fields at the boundary', () => {
    // A stored payload can still hold the flat pair. The projection keeps a
    // lone id for the Rust validator to warn about, and drops a zygosity that
    // names no pair.
    const legacy = {
      ...person({ id: 'A' }),
      twin_id: 'B',
      twin_zygosity: 'MZ',
    } as unknown as Person;
    const orphan = { ...person({ id: 'C' }), twin_zygosity: 'MZ' } as unknown as Person;
    const out = sanitiseInput(input({ persons: [legacy, orphan] }));
    expect(out.persons.map((p) => [p.twin_id, p.twin_zygosity])).toEqual([
      ['B', 'MZ'],
      [null, null],
    ]);
  });

  it('lets a flat twin id survive an empty nested twin id', () => {
    const mixed = {
      ...person({ id: 'A' }),
      twin: { id: '' },
      twin_id: 'B',
      twin_zygosity: 'MZ',
    } as unknown as Person;
    const out = sanitiseInput(input({ persons: [mixed] }));
    expect(out.persons.map((p) => [p.twin_id, p.twin_zygosity])).toEqual([['B', 'MZ']]);
  });

  it('leaves a valid payload byte-identical once the twin link is on the wire', () => {
    const source = validInput();
    // The app model nests the twin link; the Rust wire still reads the flat
    // pair, so the projection is the only difference from the source.
    const wire = {
      ...source,
      persons: source.persons.map(({ twin, ...person }) => ({
        ...person,
        twin_id: twin?.id ?? null,
        twin_zygosity: twin?.zygosity ?? null,
      })),
    };
    expect(JSON.stringify(sanitiseInput(source))).toBe(JSON.stringify(wire));
  });
});
