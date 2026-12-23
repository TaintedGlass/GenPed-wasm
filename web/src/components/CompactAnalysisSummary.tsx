import type { AnalysisReport, InheritanceMode, Person } from '../types/genetics';
import { formatPercent } from '../utils/percent';
import { modeStatusOf } from '../utils/modeStatus';
import { MODE_META, StatusChip } from './inspector/common';

interface CompactAnalysisSummaryProps {
  selected: Person | null;
  focusedMode: InheritanceMode;
  report: AnalysisReport;
  isComputing: boolean;
  onOpenAnalysis: () => void;
}

export function CompactAnalysisSummary({
  selected,
  focusedMode,
  report,
  isComputing,
  onOpenAnalysis,
}: CompactAnalysisSummaryProps) {
  if (report.modes.length === 0) return null;

  const modeReport = report.modes.find((entry) => entry.mode === focusedMode) ?? report.modes[0]!;
  const mode = modeReport.mode;
  const posterior = report.modelPosterior.find((entry) => entry.mode === mode)?.weight ?? 0;

  return (
    <section
      className="compact-analysis-summary"
      aria-label="Compact analysis summary"
      aria-busy={isComputing}
    >
      <div className="compact-summary-head">
        <span className="compact-summary-person">
          {selected ? selected.label || selected.id : 'Whole pedigree'}
        </span>
        <button type="button" className="text-button compact-summary-open" onClick={onOpenAnalysis}>
          Open analysis
        </button>
      </div>
      <div className="compact-summary-result">
        <strong className="compact-summary-mode">{MODE_META.get(mode)?.name ?? mode}</strong>
        <StatusChip status={modeStatusOf(modeReport)} />
        {isComputing && (
          <span className="compact-summary-updating" role="status">
            Updating…
          </span>
        )}
      </div>
      <div className="compact-summary-posterior">
        <span className="compact-summary-posterior-label">Model posterior · equal priors</span>
        <strong>{formatPercent(posterior)}</strong>
        <span className="compact-summary-note">not a disease probability</span>
      </div>
    </section>
  );
}
