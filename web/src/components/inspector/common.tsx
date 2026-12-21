import type { IndividualPosterior, InheritanceMode, ModeStatus } from '../../types/genetics';
import { MODES } from '../../types/genetics';
import { modeStatusLabel, modeStatusMeaning } from '../../utils/modeStatus';
import { formatPercent } from '../../utils/percent';
import { IconAlert, IconCheck, IconX } from '../icons';

export const MODE_META = new Map(MODES.map((m) => [m.id, m]));

/** Modes whose genotype space is split by sex. */
export const SEX_LINKED_MODES = new Set<InheritanceMode>([
  'XLinkedDominant',
  'XLinkedRecessive',
  'YLinked',
]);

export function StatusChip({ status }: { status: ModeStatus }) {
  const icon =
    status === 'Compatible' ? (
      <IconCheck />
    ) : status === 'RuledOut' ? (
      <IconX />
    ) : (
      <IconAlert />
    );
  return (
    <span className={`status status-${status}`} title={modeStatusMeaning(status)}>
      {icon}
      <span className="status-label">{modeStatusLabel(status)}</span>
    </span>
  );
}

/** The visible genotype distribution for one person under one model. */
export function genotypeSummary(entry: IndividualPosterior | undefined): string {
  if (!entry) return '—';
  const nonzero = entry.posteriors.filter((g) => g.prob > 0).sort((a, b) => b.prob - a.prob);
  if (nonzero.length === 0) return 'no possible genotype';
  const shown = nonzero.filter((g) => g.prob >= 0.0005);
  return (shown.length > 0 ? shown : nonzero.slice(0, 1))
    .map((g) => `${g.label} ${formatPercent(g.prob)}`)
    .join(' · ');
}

/** Hand focus to a stable neighbour after the control that held it unmounts. */
export function restoreFocus(target: HTMLElement | null) {
  requestAnimationFrame(() => target?.focus());
}
