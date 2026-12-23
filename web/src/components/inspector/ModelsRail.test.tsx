// @vitest-environment jsdom
/**
 * The models rail's probability hierarchy: visible model-posterior semantics,
 * the focused person's genotype scope, and a selected row that is not styled
 * or announced as a compatibility verdict.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type {
  AnalysisReport,
  GenotypeProbability,
  InheritanceMode,
  IndividualPosterior,
  ModeReport,
  Person,
} from '../../types/genetics';
import { DEFAULT_CONFIG } from '../../types/genetics';
import { ModelsRail } from './ModelsRail';

const selected: Person = {
  id: 'p1',
  label: 'IV-1',
  sex: 'Female',
  affected: false,
  obligate_carrier: false,
  deceased: false,
};

const otherPerson: Person = {
  id: 'p2',
  label: 'II-2',
  sex: 'Male',
  affected: true,
  obligate_carrier: false,
  deceased: false,
};

const persons: Person[] = [selected, otherPerson];

function genotype(overrides: Partial<GenotypeProbability> = {}): GenotypeProbability {
  return {
    genotype: 'aa',
    label: 'aa',
    prob: 1,
    atRisk: false,
    carrier: false,
    ...overrides,
  };
}

function individual(id: string, label: string): IndividualPosterior {
  return {
    id,
    label,
    posteriors: [genotype()],
    carrierRisk: 0,
  };
}

const modeOrder: InheritanceMode[] = [
  'AutosomalDominant',
  'AutosomalRecessive',
  'XLinkedDominant',
  'XLinkedRecessive',
  'YLinked',
  'Mitochondrial',
];

const modeWeights: Record<InheritanceMode, number> = {
  AutosomalDominant: 0.6,
  AutosomalRecessive: 0.2,
  XLinkedDominant: 0.1,
  XLinkedRecessive: 0.05,
  YLinked: 0.03,
  Mitochondrial: 0.02,
};

/** One feasible model per status family, so the rail shows real verdict chips. */
function modeFacts(mode: InheritanceMode): Pick<
  ModeReport,
  'strictFeasible' | 'currentFeasible' | 'tooComplex'
> {
  switch (mode) {
    case 'AutosomalDominant':
    case 'XLinkedRecessive':
      return { tooComplex: false, strictFeasible: true, currentFeasible: true };
    case 'AutosomalRecessive':
    case 'Mitochondrial':
      return { tooComplex: false, strictFeasible: false, currentFeasible: true };
    case 'XLinkedDominant':
    case 'YLinked':
      return { tooComplex: false, strictFeasible: false, currentFeasible: false };
  }
}

const report: AnalysisReport = {
  schemaVersion: 1,
  warnings: [],
  individuals: persons.map((person) => ({ id: person.id, label: person.label })),
  modelPosterior: modeOrder.map((mode) => ({ mode, weight: modeWeights[mode] })),
  targetModelPosterior: [
    {
      id: selected.id,
      label: selected.label,
      informative: true,
      posterior: modeOrder.map((mode) => ({ mode, weight: modeWeights[mode] })),
    },
  ],
  modes: modeOrder.map((mode) => ({
    mode,
    ...modeFacts(mode),
    conflicts: [],
    explanation: `Explanation for ${mode}.`,
    validAssignments: 1,
    truncated: false,
    logLikelihood: 0,
    individuals: persons.map((person) => individual(person.id, person.label)),
  })),
};

function renderRail(overrides: Partial<Parameters<typeof ModelsRail>[0]> = {}) {
  const onFocusMode = vi.fn();
  const selectPerson = vi.fn();
  const utils = render(
    <ModelsRail
      active
      selected={selected}
      persons={persons}
      couples={[]}
      report={report}
      reportMatchesSelection
      focusedMode="AutosomalDominant"
      config={DEFAULT_CONFIG}
      onFocusMode={onFocusMode}
      selectPerson={selectPerson}
      {...overrides}
    />,
  );
  return { ...utils, onFocusMode, selectPerson };
}

describe('ModelsRail · probability hierarchy', () => {
  it('shows the matrix column header for verdict and qualified model posterior', () => {
    const { container } = renderRail();
    const head = container.querySelector('.mode-matrix-head');
    expect(head).not.toBeNull();
    expect(head?.textContent).toContain('Verdict');
    expect(head?.textContent).toContain('Model posterior · equal priors');
    expect(container.querySelector('.mode-list')).not.toBeNull();
    expect(container.querySelectorAll('.mode-row')).toHaveLength(6);
    expect(container.querySelectorAll('.mode-posterior')).toHaveLength(6);
    // The displayed values are unchanged: the first row is AD's 60.0% share.
    expect(container.querySelector('.mode-row .mode-posterior')?.textContent).toContain(
      '60.0%',
    );
    expect(container.querySelector('.mode-row .mode-posterior')?.textContent).toContain(
      'model posterior',
    );
  });

  it('places the not-a-disease-probability qualifier next to the focused posterior', () => {
    const { container } = renderRail();
    const readout = container.querySelector('.posterior-readout');
    expect(readout).not.toBeNull();
    expect(readout?.textContent).toContain('Model posterior given this pedigree');
    expect(readout?.textContent).toContain('Not a disease probability');
    expect(container.querySelector('.posterior-readout strong')?.textContent).toBe('60.0%');
    // The detailed help remains available beside the matrix summary.
    expect(container.querySelector('.models-info-panel')?.textContent).toContain(
      'not a disease probability',
    );
  });

  it('labels the focused person genotype readout with its scope', () => {
    const { container } = renderRail();
    const personReadout = container.querySelector('.person-readout');
    expect(personReadout?.textContent).toContain(
      'Genotype distribution for IV-1 under this model',
    );
    expect(personReadout?.textContent).toContain('Most likely genotype(s) for this person');
    expect(personReadout?.querySelector('.person-genotypes')?.textContent).toBe('aa 100.0%');

    // The row repeats the genotype label without the raw percentage; the full
    // distribution remains in its accessible text and tooltip.
    const focusedRow = container.querySelector('.mode-row.is-focused');
    const visibleLabel = focusedRow?.querySelector('.mode-person-genotype-label');
    expect(visibleLabel?.textContent).toBe('aa');
    expect(visibleLabel?.textContent).not.toContain('%');
    expect(focusedRow?.querySelector('.mode-person-genotype')?.textContent).toContain(
      'genotype distribution aa 100.0%',
    );
    expect(focusedRow?.querySelector('.mode-person-genotype')?.getAttribute('title')).toContain(
      'Genotype distribution for IV-1 under Autosomal dominant: aa 100.0%',
    );
  });

  it('keeps selection (aria-pressed) separate from the verdict chip semantics', () => {
    const { container, onFocusMode } = renderRail();
    const rows = [...container.querySelectorAll<HTMLButtonElement>('.mode-row')];
    expect(rows).toHaveLength(6);
    const pressed = rows.filter((row) => row.getAttribute('aria-pressed') === 'true');
    expect(pressed).toHaveLength(1);
    const focused = pressed[0];
    if (!focused) throw new Error('no selected mode row');
    expect(focused.classList.contains('is-focused')).toBe(true);
    expect(focused.querySelector('.mode-code')?.textContent).toBe('AD');

    // Verdict lives in the tail column as a StatusChip with its tooltip and
    // screen-reader label, not as the row's selection treatment.
    const verdicts = container.querySelectorAll('.mode-tail .status');
    expect(verdicts).toHaveLength(6);
    const focusedVerdict = focused.querySelector('.mode-tail .status');
    expect(focusedVerdict?.classList.contains('status-Compatible')).toBe(true);
    expect(focusedVerdict?.getAttribute('title')).toContain('genotype assignment');
    expect(focusedVerdict?.querySelector('.status-label')?.textContent).toBe('Compatible');

    const ruledOut = rows.find((row) => row.querySelector('.status-RuledOut'));
    expect(ruledOut?.querySelector('.status-label')?.textContent).toBe('Ruled out');
    expect(ruledOut?.getAttribute('aria-pressed')).toBe('false');

    const secondRow = rows[1];
    if (!secondRow) throw new Error('missing second mode row');
    fireEvent.click(secondRow);
    expect(onFocusMode).toHaveBeenCalledWith('AutosomalRecessive');
  });
});
