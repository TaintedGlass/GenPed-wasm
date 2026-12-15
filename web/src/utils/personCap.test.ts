import { describe, expect, it } from 'vitest';
import type { Person } from '../types/genetics';
import { MAX_STORED_PERSONS, personCapRefusal } from './families';

/**
 * The one person-count cap sentence (FINAL-FIX-IMPORT 2): App's
 * `importedPersonRefusal` delegates here, and the file parsers throw it early,
 * before the cycle walk — so the wording has exactly one home.
 */

describe('personCapRefusal', () => {
  it('allows a count at the cap and refuses one beyond it', () => {
    expect(personCapRefusal('big.ped', MAX_STORED_PERSONS)).toBeNull();
    expect(personCapRefusal('big.ped', MAX_STORED_PERSONS - 1)).toBeNull();
    const refusal = personCapRefusal('big.ped', MAX_STORED_PERSONS + 1);
    expect(refusal).toMatch(/1,000/);
    expect(refusal).toContain('big.ped');
    expect(refusal).toContain('1,001 people');
  });

  it('matches the established importedPersonRefusal wording byte for byte', () => {
    expect(personCapRefusal('big.ped', 2_500)).toBe(
      '“big.ped” holds 2,500 people, more than the 1,000 this app can draw and solve in one chart. Import a smaller region, or split the file.',
    );
  });

  it('formats counts with en-GB grouping, like the caps everywhere else', () => {
    expect(personCapRefusal('x.json', 2_500)).toContain('2,500 people');
  });
});

describe('personCapRefusal in the chart (a person stub for commit counts)', () => {
  const stub = (id: string): Person => ({
    id,
    label: id,
    sex: 'Unknown',
    affected: null,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
  });

  it('a chart at the cap refuses any further person, and none past it', () => {
    const atCap = Array.from({ length: MAX_STORED_PERSONS }, (_, i) => stub(`p${i}`));
    expect(personCapRefusal('Quick add', atCap.length)).toBeNull();
    expect(personCapRefusal('Quick add', atCap.length + 1)).toContain('Quick add');
  });
});
