// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AnalysisReport, Person } from '../types/genetics';
import { CompactAnalysisSummary } from './CompactAnalysisSummary';

const selected: Person = {
  id: 'p1',
  label: 'Alex',
  sex: 'Unknown',
  affected: true,
  obligate_carrier: false,
  deceased: false,
};

const report: AnalysisReport = {
  schemaVersion: 1,
  warnings: [],
  individuals: [],
  modelPosterior: [{ mode: 'AutosomalRecessive', weight: 0.5 }],
  targetModelPosterior: [],
  modes: [
    {
      mode: 'AutosomalRecessive',
      tooComplex: false,
      strictFeasible: true,
      currentFeasible: true,
      conflicts: [],
      explanation: '',
      validAssignments: 1,
      truncated: false,
      logLikelihood: 0,
      individuals: [],
    },
  ],
};

function renderSummary(overrides: Partial<Parameters<typeof CompactAnalysisSummary>[0]> = {}) {
  return render(
    <CompactAnalysisSummary
      selected={selected}
      focusedMode="AutosomalRecessive"
      report={report}
      isComputing={false}
      onOpenAnalysis={() => {}}
      {...overrides}
    />,
  );
}

describe('CompactAnalysisSummary', () => {
  it('shows the selected person, focused model, status and posterior', () => {
    const onOpenAnalysis = vi.fn();
    renderSummary({ onOpenAnalysis });

    expect(screen.getByText('Alex')).toBeTruthy();
    expect(screen.getByText('Autosomal recessive')).toBeTruthy();
    expect(screen.getByText('Compatible')).toBeTruthy();
    expect(screen.getByText('Model posterior · equal priors')).toBeTruthy();
    expect(screen.getByText('50.0%')).toBeTruthy();
    expect(screen.getByText('not a disease probability')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Open analysis' }));
    expect(onOpenAnalysis).toHaveBeenCalledTimes(1);
  });

  it('labels an unselected analysis as the whole pedigree', () => {
    renderSummary({ selected: null });
    expect(screen.getByText('Whole pedigree')).toBeTruthy();
  });

  it('renders nothing when the report has no mode results', () => {
    const { container } = renderSummary({ report: { ...report, modes: [] } });
    expect(container.firstChild).toBeNull();
  });

  it('announces an in-progress update without hiding the last status', () => {
    renderSummary({ isComputing: true });
    const summary = screen.getByRole('region', { name: 'Compact analysis summary' });
    expect(summary.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('Updating…');
    expect(screen.getByText('Compatible')).toBeTruthy();
  });
});
