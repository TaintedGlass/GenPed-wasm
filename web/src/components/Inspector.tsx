import { useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  AnalysisReport,
  InheritanceMode,
  MarkerEvidenceRecord,
  Person,
  SolverConfig,
  TwinZygosity,
} from '../types/genetics';
import { phenotypeLabel } from '../types/genetics';
import { GenotypesRail } from './inspector/GenotypesRail';
import { ModelsRail } from './inspector/ModelsRail';
import { PersonRail } from './inspector/PersonRail';
import { SettingsRail } from './inspector/SettingsRail';

interface Props {
  selected: Person | null;
  persons: Person[];
  couples: string[];
  report: AnalysisReport;
  /** True only when the report was solved for the current selection. */
  reportMatchesSelection: boolean;
  /** A later solve failed, so the report describes an earlier version of the chart. */
  reportStale: boolean;
  focusedMode: InheritanceMode;
  config: SolverConfig;
  /**
   * Declared marker evidence in solver-wire shape. The advisor re-solves with
   * the same evidence the chart verdict used, so its advice never describes a
   * phenotype-only solve the screen has already moved past (F4).
   */
  markerEvidence?: MarkerEvidenceRecord[];
  targetPartnerId: string | null;
  onTargetPartnerChange: (id: string | null) => void;
  onFocusMode: (mode: InheritanceMode) => void;
  onConfigChange: (patch: Partial<SolverConfig>) => void;
  onResetConfig: () => void;
  onSelect: (id: string) => void;
  /** Returns a refusal message, or null when the edit was applied. */
  onUpdate: (id: string, patch: Partial<Person>, key?: string) => string | null;
  onDelete: (id: string) => void;
  onAddPartner: () => void;
  onAddChild: () => void;
  onLinkPartner: (a: string, b: string) => void;
  onUnlinkPartner: (a: string, b: string) => void;
  /** Record a symmetric twin link (and its zygosity) on both people. */
  onLinkTwin: (a: string, b: string, zygosity: TwinZygosity) => void;
  /** Clear a twin link on both people. */
  onUnlinkTwin: (a: string, b: string) => void;
  /**
   * Genomic section, mounted by the shell. Kept as a slot so the inspector never
   * learns about markers and the genomic panel never learns about the solver.
   */
  genomicSlot?: ReactNode;
}

/** The inspector's sections, so its rail is one screen instead of four. */
const RAIL_SECTIONS = [
  ['person', 'Person'],
  ['models', 'Models'],
  ['genotypes', 'Genotypes'],
  ['settings', 'Settings'],
] as const;
type RailSection = (typeof RAIL_SECTIONS)[number][0];

/**
 * The analysis inspector: the rail head, plus one of four sections. Each
 * section owns its state and stays mounted while another is shown, so a tab
 * switch does not drop a pending edit, an advisor answer or an open detail.
 */
export function Inspector({
  genomicSlot,
  selected,
  persons,
  couples,
  report,
  reportMatchesSelection,
  reportStale,
  focusedMode,
  config,
  markerEvidence,
  targetPartnerId,
  onTargetPartnerChange,
  onFocusMode,
  onConfigChange,
  onResetConfig,
  onSelect,
  onUpdate,
  onDelete,
  onAddPartner,
  onAddChild,
  onLinkPartner,
  onUnlinkPartner,
  onLinkTwin,
  onUnlinkTwin,
}: Props) {
  const railRef = useRef<HTMLElement | null>(null);
  /** Set when the rail itself chose the person, so the rail does not jump. */
  const fromRail = useRef(false);
  const selectFromRail = (id: string) => {
    // A report can outlive its chart: after a failed solve it still names
    // people who have since been deleted, and selecting one would leave the
    // chart with a selection that no longer exists.
    if (!persons.some((person) => person.id === id)) return;
    // Re-selecting the open person is not a rail choice that should survive
    // into the next chart selection.
    fromRail.current = id !== selected?.id;
    onSelect(id);
  };
  const [railSection, setRailSection] = useState<RailSection>('person');
  /** The selection the rail last reacted to, so tab switches do not scroll. */
  const lastSelectedId = useRef<string | null>(selected?.id ?? null);

  // A new selection from outside updates the active section in place instead
  // of throwing the reader out of the model screen or genotype table. The
  // person editor still starts at the top of the rail, because it is a fresh
  // form; the other sections keep their scroll position.
  useEffect(() => {
    const id = selected?.id ?? null;
    const selectionChanged = id !== lastSelectedId.current;
    lastSelectedId.current = id;
    if (!selectionChanged) return;
    if (!id) {
      // Clearing the selection must not lose the reader's section, and a rail
      // choice that went nowhere must not suppress the next outside scroll.
      fromRail.current = false;
      return;
    }
    if (fromRail.current) {
      // Choosing someone from the model screen or the genotype table should
      // not throw the reader out of the section they are reading, nor scroll
      // the rail back to its top.
      fromRail.current = false;
      return;
    }
    if (railSection === 'person') {
      railRef.current?.scrollTo({ top: 0 });
    }
  }, [selected?.id, railSection]);

  // Spoken selection changes, kept apart from the visible person line: a
  // live region wrapped around the editable name re-reads the whole person
  // on every keystroke of the label field.
  const announcedId = useRef<string | null>(selected?.id ?? null);
  const [selectionAnnouncement, setSelectionAnnouncement] = useState('');
  useEffect(() => {
    const id = selected?.id ?? null;
    if (id === announcedId.current) return;
    announcedId.current = id;
    setSelectionAnnouncement(
      selected
        ? `Selected ${selected.label}, ${selected.sex.toLowerCase()}, ${phenotypeLabel(selected)}`
        : 'No person selected',
    );
  }, [selected]);

  return (
    <aside className="inspector" aria-label="Analysis inspector" ref={railRef}>
      <div className="rail-head">
        <div className="rail-tabs" role="group" aria-label="Inspector sections">
          {RAIL_SECTIONS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={railSection === id}
              className={railSection === id ? 'is-active' : ''}
              onClick={() => setRailSection(id)}
            >
              {label}
            </button>
          ))}
        </div>
        {selected && (
          <div className="rail-person">
            <strong>{selected.label || selected.id}</strong>
            <span>
              Sex: {selected.sex.toLowerCase()} · {phenotypeLabel(selected)}
            </span>
          </div>
        )}
        {/* Announce the selection, not every keystroke of the label field:
            a live region wrapped around the editable name re-reads the whole
            person on each character. */}
        <span className="visually-hidden" aria-live="polite">
          {selectionAnnouncement}
        </span>
      </div>
      {reportStale && (
        <p className="stale-note">
          The last analysis could not be updated, so these results describe an earlier
          version of the chart. Retry from the banner above the chart.
        </p>
      )}
      <PersonRail
        active={railSection === 'person'}
        selected={selected}
        persons={persons}
        couples={couples}
        config={config}
        onUpdate={onUpdate}
        onDelete={onDelete}
        onAddPartner={onAddPartner}
        onAddChild={onAddChild}
        onLinkPartner={onLinkPartner}
        onUnlinkPartner={onUnlinkPartner}
        onLinkTwin={onLinkTwin}
        onUnlinkTwin={onUnlinkTwin}
      />
      <ModelsRail
        active={railSection === 'models'}
        selected={selected}
        persons={persons}
        couples={couples}
        report={report}
        reportMatchesSelection={reportMatchesSelection}
        focusedMode={focusedMode}
        config={config}
        markerEvidence={markerEvidence}
        onFocusMode={onFocusMode}
        selectPerson={selectFromRail}
        onOpenSettings={() => setRailSection('settings')}
      />
      <GenotypesRail
        active={railSection === 'genotypes'}
        selected={selected}
        persons={persons}
        couples={couples}
        report={report}
        reportMatchesSelection={reportMatchesSelection}
        reportStale={reportStale}
        focusedMode={focusedMode}
        config={config}
        targetPartnerId={targetPartnerId}
        onTargetPartnerChange={onTargetPartnerChange}
        selectPerson={selectFromRail}
        genomicSlot={genomicSlot}
      />
      <SettingsRail
        active={railSection === 'settings'}
        persons={persons}
        config={config}
        onConfigChange={onConfigChange}
        onResetConfig={onResetConfig}
      />
    </aside>
  );
}
