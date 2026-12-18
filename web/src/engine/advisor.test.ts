import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../types/genetics';
import type { Person } from '../types/genetics';
import { ADVISOR_MAX_SCORED, phenotypeAdvisor } from './advisor';
import { analyzePedigree } from './genetics';

vi.mock('./genetics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./genetics')>();
  return { ...actual, analyzePedigree: vi.fn(actual.analyzePedigree) };
});

function person(id: string, extra: Partial<Person> = {}): Person {
  return {
    id,
    label: id,
    sex: 'Unknown',
    affected: null,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    ...extra,
  };
}

describe('phenotypeAdvisor', () => {
  it('names the parent whose phenotype decides a dominant reading', () => {
    // An affected child of an unknown mother and an unaffected father: if she
    // were affected, AD fits; if she were unaffected, AD is impossible.
    const persons = [
      person('M', { sex: 'Female' }),
      person('F', { sex: 'Male', affected: false }),
      person('C', { affected: true, mother_id: 'M', father_id: 'F' }),
    ];
    const [top] = phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalDominant');
    expect(top?.id).toBe('M');
    expect(top?.ifAffected).not.toBe(top?.ifUnaffected);
  });

  it('threads declared marker evidence into the re-solve', () => {
    // An affected child of an unknown mother and an unaffected father, plus an
    // unknown-phenotype sibling. Without markers the mother's phenotype is
    // decisive for AutosomalDominant (affected <-> Compatible, unaffected <->
    // RuledOut). A declared call reading zero disease copies in the affected
    // child makes the mode impossible under either reading, so the advisor's
    // answer for the same person flips — proof the evidence reached the solve.
    const persons = [
      person('M', { sex: 'Female' }),
      person('F', { sex: 'Male', affected: false }),
      person('C', { affected: true, mother_id: 'M', father_id: 'F' }),
      person('S', { mother_id: 'M', father_id: 'F' }),
    ];
    const without = phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalDominant');
    const motherWithout = without.find((entry) => entry.id === 'M')!;
    expect(motherWithout.ifAffected).toBe('Compatible');
    expect(motherWithout.ifUnaffected).toBe('RuledOut');

    const withMarkers = phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalDominant', {
      marker_evidence: [{ observed_dosages: { C: 0 }, error_rate: 0 }],
    });
    // With the marker in play both readings of the mother are RuledOut, so
    // she no longer separates anything: the advisor drops her instead of
    // recommending a phenotype that the declared evidence has already settled.
    expect(withMarkers.find((entry) => entry.id === 'M')).toBeUndefined();
  });

  it('returns nothing when every phenotype is recorded', () => {
    const persons = [person('M', { affected: false }), person('C', { affected: true, mother_id: 'M' })];
    expect(phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalDominant')).toEqual([]);
  });

  it('bounds the solves, not only the suggestions shown', () => {
    // Forty unrecorded founders: the old code re-solved every one twice and
    // only then kept two.
    const persons = Array.from({ length: 40 }, (_, index) => person(`p${index}`));
    vi.mocked(analyzePedigree).mockClear();
    phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalDominant', { maxPeople: 2 });
    expect(vi.mocked(analyzePedigree).mock.calls.length).toBeLessThanOrEqual(
      2 * ADVISOR_MAX_SCORED,
    );
  });

  it('respects the people cap', () => {
    // Eight separate affected children, each with an unrecorded parent: every
    // flip changes the parent's likelihood, so all eight are candidates.
    const persons: Person[] = [];
    for (let index = 0; index < 8; index += 1) {
      const female = index % 2 === 1;
      persons.push(person(`p${index}`, { sex: female ? 'Female' : 'Male' }));
      persons.push(
        person(`c${index}`, {
          affected: true,
          mother_id: female ? `p${index}` : null,
          father_id: female ? null : `p${index}`,
        }),
      );
    }
    expect(
      phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalRecessive', { maxPeople: 3 }),
    ).toHaveLength(3);
  });
});
