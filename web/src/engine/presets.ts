import type { InheritanceMode, Person, Sex, SolverConfig } from '../types/genetics';
import { DEFAULT_CONFIG } from '../types/genetics';
import { at } from '../utils/at';
import type { ChartState } from '../utils/tabs';

export interface Preset {
  id: string;
  name: string;
  tag: string;
  blurb: string;
  expectation: string;
  focusMode: InheritanceMode;
  probandId: string;
  config: SolverConfig;
  persons: Person[];
}

type Extra = Partial<Pick<Person, 'obligate_carrier' | 'deceased' | 'mother_id' | 'father_id'>>;

function person(
  id: string,
  label: string,
  sex: Sex,
  affected: boolean,
  extra: Extra = {},
): Person {
  return {
    id,
    label,
    sex,
    affected,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    ...extra,
  };
}

export const PRESETS: Preset[] = [
  {
    id: 'starter',
    name: 'Starter trio',
    tag: 'TRIO',
    blurb:
      'A father, a mother, and one child. Edit anyone, add a relative, or link two existing people.',
    expectation:
      'Starter family. Select a person to change sex or phenotype, add a relative, or connect two existing people with a parent or partner link.',
    focusMode: 'AutosomalDominant',
    probandId: 'p3',
    config: { ...DEFAULT_CONFIG },
    persons: [
      person('p1', 'I-1', 'Male', false),
      person('p2', 'I-2', 'Female', false),
      person('p3', 'II-1', 'Unknown', false, { mother_id: 'p2', father_id: 'p1' }),
    ],
  },
  {
    id: 'ar-skip',
    name: 'Recessive, one generation skipped',
    tag: 'AR',
    blurb:
      'Two unaffected parents have two affected children. The disease allele hides in carriers for a generation.',
    expectation:
      'Autosomal recessive fits. Autosomal dominant is ruled out by the affected children of two unaffected parents, and X-linked recessive by the affected daughter of an unaffected father.',
    focusMode: 'AutosomalRecessive',
    probandId: 'p6',
    config: { ...DEFAULT_CONFIG, allele_freq_q: 0.02 },
    persons: [
      person('p1', 'I-1', 'Male', false),
      person('p2', 'I-2', 'Female', false),
      person('p3', 'II-1', 'Female', false, { mother_id: 'p2', father_id: 'p1' }),
      person('p4', 'II-2', 'Male', false),
      person('p5', 'II-3', 'Male', false, { mother_id: 'p2', father_id: 'p1' }),
      person('p6', 'III-1', 'Male', true, { mother_id: 'p3', father_id: 'p4' }),
      person('p7', 'III-2', 'Female', true, { mother_id: 'p3', father_id: 'p4' }),
    ],
  },
  {
    id: 'xlr-hemophilia',
    name: 'X-linked recessive bleeding disorder',
    tag: 'XLR',
    blurb:
      'An unaffected carrier mother has affected sons and an affected grandson. No father-to-son transmission appears.',
    expectation: 'X-linked recessive fits. X-linked dominant and mitochondrial inheritance are ruled out.',
    focusMode: 'XLinkedRecessive',
    probandId: 'p5',
    config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
    persons: [
      person('p1', 'I-1', 'Male', false),
      person('p2', 'I-2', 'Female', false),
      person('p3', 'II-1', 'Male', true, { mother_id: 'p2', father_id: 'p1' }),
      person('p4', 'II-2', 'Female', false, { mother_id: 'p2', father_id: 'p1' }),
      person('p5', 'II-3', 'Male', true, { mother_id: 'p2', father_id: 'p1' }),
      person('p6', 'III-1', 'Male', true, { mother_id: 'p4', father_id: 'p7' }),
      person('p7', 'II-4', 'Male', false),
      person('p8', 'III-2', 'Female', false, { mother_id: 'p4', father_id: 'p7' }),
    ],
  },
  {
    id: 'xld',
    name: 'X-linked dominant, father to daughters',
    tag: 'XLD',
    blurb:
      'An affected father has two affected daughters and an unaffected son. This is the signature of X-linked dominant transmission.',
    expectation: 'X-linked dominant fits. Y-linked and mitochondrial inheritance are ruled out.',
    focusMode: 'XLinkedDominant',
    probandId: 'p3',
    config: { ...DEFAULT_CONFIG, allele_freq_q: 0.005 },
    persons: [
      person('p1', 'I-1', 'Male', true),
      person('p2', 'I-2', 'Female', false),
      person('p3', 'II-1', 'Female', true, { mother_id: 'p2', father_id: 'p1' }),
      person('p4', 'II-2', 'Male', false, { mother_id: 'p2', father_id: 'p1' }),
      person('p5', 'II-3', 'Female', true, { mother_id: 'p2', father_id: 'p1' }),
    ],
  },
  {
    id: 'ylinked',
    name: 'Y-linked, father to every son',
    tag: 'Y',
    blurb:
      'An affected man passes the trait to every son and to no daughter. The pattern repeats in the next generation.',
    expectation: 'Y-linked inheritance fits. Mitochondrial and X-linked dominant inheritance are ruled out.',
    focusMode: 'YLinked',
    probandId: 'p1',
    config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
    persons: [
      person('p1', 'I-1', 'Male', true),
      person('p2', 'I-2', 'Female', false),
      person('p3', 'II-1', 'Male', true, { mother_id: 'p2', father_id: 'p1' }),
      person('p4', 'II-2', 'Male', true, { mother_id: 'p2', father_id: 'p1' }),
      person('p5', 'II-3', 'Female', false, { mother_id: 'p2', father_id: 'p1' }),
      person('p6', 'III-1', 'Male', true, { father_id: 'p3' }),
    ],
  },
  {
    id: 'mitochondrial',
    name: 'Mitochondrial, maternal inheritance',
    tag: 'MT',
    blurb:
      'An affected mother passes the condition to every child, and her affected daughter passes it on again.',
    expectation: 'Mitochondrial inheritance fits. X-linked recessive is ruled out by an affected daughter of an unaffected father.',
    focusMode: 'Mitochondrial',
    probandId: 'p1',
    config: { ...DEFAULT_CONFIG, allele_freq_q: 0.02 },
    persons: [
      person('p1', 'I-1', 'Female', true),
      person('p2', 'I-2', 'Male', false),
      person('p3', 'II-1', 'Male', true, { mother_id: 'p1', father_id: 'p2' }),
      person('p4', 'II-2', 'Female', true, { mother_id: 'p1', father_id: 'p2' }),
      person('p5', 'II-3', 'Male', false),
      person('p6', 'III-1', 'Male', true, { mother_id: 'p4', father_id: 'p5' }),
      person('p7', 'III-2', 'Female', true, { mother_id: 'p4', father_id: 'p5' }),
    ],
  },
  {
    id: 'consanguineous',
    name: 'First-cousin mating',
    tag: 'AR',
    blurb:
      'Two unaffected first cousins marry and have two affected children. Shared ancestry raises the chance that both carry the same rare allele.',
    expectation:
      'Autosomal recessive fits and is the only model left. The union line is doubled to mark consanguinity.',
    focusMode: 'AutosomalRecessive',
    probandId: 'p9',
    config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
    persons: [
      person('p1', 'I-1', 'Male', false),
      person('p2', 'I-2', 'Female', false),
      person('p3', 'II-1', 'Female', false, { mother_id: 'p2', father_id: 'p1' }),
      person('p4', 'II-2', 'Male', false, { mother_id: 'p2', father_id: 'p1' }),
      person('p5', 'II-3', 'Male', false),
      person('p6', 'II-4', 'Female', false),
      person('p7', 'III-1', 'Female', false, { mother_id: 'p3', father_id: 'p5' }),
      person('p8', 'III-2', 'Male', false, { mother_id: 'p6', father_id: 'p4' }),
      person('p9', 'IV-1', 'Male', true, { mother_id: 'p7', father_id: 'p8' }),
      person('p10', 'IV-2', 'Female', true, { mother_id: 'p7', father_id: 'p8' }),
    ],
  },
  {
    id: 'ad-incomplete',
    name: 'Dominant with incomplete penetrance',
    tag: 'AD',
    blurb:
      'An affected boy and an affected girl have unaffected parents, yet their grandfather is affected. The allele is present in a parent who does not express it.',
    expectation:
      'At full penetrance, dominant inheritance is ruled out. Lower the penetrance slider and it becomes possible. The affected daughter is what rules out Y-linked inheritance.',
    focusMode: 'AutosomalDominant',
    probandId: 'p5',
    config: { ...DEFAULT_CONFIG, penetrance: 0.65, allele_freq_q: 0.005 },
    persons: [
      person('p1', 'I-1', 'Male', true),
      person('p2', 'I-2', 'Female', false),
      person('p3', 'II-1', 'Male', false, { mother_id: 'p2', father_id: 'p1' }),
      person('p4', 'II-2', 'Female', false),
      person('p5', 'III-1', 'Male', true, { mother_id: 'p4', father_id: 'p3' }),
      person('p6', 'III-2', 'Female', true, { mother_id: 'p4', father_id: 'p3' }),
      person('p7', 'III-3', 'Female', false, { mother_id: 'p4', father_id: 'p3' }),
    ],
  },
  {
    id: 'mixed',
    name: 'Consanguinity plus a de novo allele',
    tag: 'AD / AR',
    blurb:
      'Unaffected first cousins have an affected son and an affected daughter. Recessive inheritance fits; dominant inheritance is possible only if the allele is not fully penetrant or arose de novo.',
    expectation:
      'Autosomal recessive fits. Autosomal dominant is conditional, not excluded: incomplete penetrance alone makes it possible, and it is ruled out only at full penetrance with no de novo mutation.',
    focusMode: 'AutosomalDominant',
    probandId: 'p9',
    config: { ...DEFAULT_CONFIG, penetrance: 0.9, de_novo_rate: 0.004, allele_freq_q: 0.003 },
    persons: [
      person('p1', 'I-1', 'Male', false),
      person('p2', 'I-2', 'Female', false),
      person('p3', 'II-1', 'Female', false, { mother_id: 'p2', father_id: 'p1' }),
      person('p4', 'II-2', 'Male', false, { mother_id: 'p2', father_id: 'p1' }),
      person('p5', 'II-3', 'Male', false),
      person('p6', 'II-4', 'Female', false),
      person('p7', 'III-1', 'Female', false, { mother_id: 'p3', father_id: 'p5' }),
      person('p8', 'III-2', 'Male', false, { mother_id: 'p6', father_id: 'p4' }),
      person('p9', 'IV-1', 'Male', true, { mother_id: 'p7', father_id: 'p8' }),
      person('p10', 'IV-2', 'Female', true, { mother_id: 'p7', father_id: 'p8' }),
    ],
  },
];

export const DEFAULT_PRESET = at(PRESETS, 0);

/** The editable chart state a teaching preset opens into. */
export function presetChartState(preset: Preset): ChartState {
  return {
    persons: preset.persons.map((person) => ({ ...person })),
    couples: [],
    config: { ...preset.config },
    focusedMode: preset.focusMode,
    overrides: {},
    selectedId: preset.probandId,
    declaredMarkers: [],
    weighByQuality: false,
  };
}
