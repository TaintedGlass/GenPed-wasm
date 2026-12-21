import { DEFAULT_PRESET, PRESETS, type Preset } from '../engine/presets';
import { Inspector } from '../components/Inspector';
import { GenomicPanel } from '../components/GenomicPanel';
import type { Workspace } from '../components/WorkspaceNav';
import type { GenomicsApi } from '../genomics/useGenomics';
import type { DeclaredEvidence } from '../genomics/declaredEvidence';
import type {
  AnalysisReport,
  InheritanceMode,
  Person,
  SolverConfig,
  TwinZygosity,
} from '../types/genetics';
import type { FamilyTab } from '../utils/tabs';
import { configHistoryKey } from './history';
import type { TabPatch } from './useChartEdits';

interface Props {
  selected: Person | null;
  persons: Person[];
  couples: string[];
  report: AnalysisReport;
  reportMatchesSelection: boolean;
  reportIsStale: boolean;
  focusedMode: InheritanceMode;
  config: SolverConfig;
  evidence: DeclaredEvidence;
  targetPartnerId: string | null;
  setTargetPartnerId: (value: string | null) => void;
  activeTabId: string | null;
  patchTab: (tabId: string, patch: TabPatch) => void;
  commitChart: (patch: TabPatch, options?: { key?: string }) => void;
  activeTab: FamilyTab | null;
  workspace: Workspace;
  genomics: GenomicsApi;
  setImportOpen: (value: boolean) => void;
  updatePerson: (id: string, patch: Partial<Person>, key?: string) => string | null;
  deletePerson: (id: string) => void;
  addPartner: () => void;
  addChild: () => void;
  linkPartner: (a: string, b: string) => void;
  unlinkPartner: (a: string, b: string) => void;
  linkTwin: (a: string, b: string, zygosity: TwinZygosity) => void;
  unlinkTwin: (a: string, b: string) => void;
  activePreset: Preset | null;
}

/** The analysis rail: the Inspector sections, the genomic slot and the case note. */
export function InspectorColumn({
  selected,
  persons,
  couples,
  report,
  reportMatchesSelection,
  reportIsStale,
  focusedMode,
  config,
  evidence,
  targetPartnerId,
  setTargetPartnerId,
  activeTabId,
  patchTab,
  commitChart,
  activeTab,
  workspace,
  genomics,
  setImportOpen,
  updatePerson,
  deletePerson,
  addPartner,
  addChild,
  linkPartner,
  unlinkPartner,
  linkTwin,
  unlinkTwin,
  activePreset,
}: Props) {
  return (
        <div className="inspector-column">
          <Inspector
            selected={selected}
            persons={persons}
            couples={couples}
            report={report}
            reportMatchesSelection={reportMatchesSelection}
            reportStale={reportIsStale}
            focusedMode={focusedMode}
            config={config}
            markerEvidence={evidence.records}
            targetPartnerId={targetPartnerId}
            onTargetPartnerChange={setTargetPartnerId}
            onFocusMode={(mode) => activeTabId && patchTab(activeTabId, { focusedMode: mode })}
            onConfigChange={(patch) =>
              commitChart(
                { config: { ...config, ...patch } },
                { key: configHistoryKey(patch) },
              )
            }
            onResetConfig={() => {
              const preset = activeTab?.presetId
                ? PRESETS.find((p) => p.id === activeTab.presetId)
                : undefined;
              commitChart({ config: { ...(preset?.config ?? DEFAULT_PRESET.config) } });
            }}
            onSelect={(id) => activeTabId && patchTab(activeTabId, { selectedId: id })}
            onUpdate={updatePerson}
            onDelete={deletePerson}
            onAddPartner={addPartner}
            onAddChild={addChild}
            onLinkPartner={linkPartner}
            onUnlinkPartner={unlinkPartner}
            onLinkTwin={linkTwin}
            onUnlinkTwin={unlinkTwin}
            genomicSlot={
              // The Inspector column is display:none in the wide genomic
              // workspaces; do not keep its hidden GenomicPanel mounted and
              // querying markers in the background there.
              workspace === 'Pedigree' && selected ? (
                <GenomicPanel
                  api={genomics}
                  person={selected}
                  onOpenImport={() => setImportOpen(true)}
                />
              ) : null
            }
          />
          {/* The case note sits at the foot of the analysis column instead of
              under the drawing: at 1440x900 it used to start below the fold,
              where nobody read it, and it was the last 47px the chart needed.
              It starts collapsed so it does not permanently take 120px of the
              340px rail; its summary carries the label and the footer counts,
              and opening it shows the expectation plus the full case blurb. */}
          <details className="case-note inspector-case-note">
            <summary className="case-note-summary">
              <span className="note-label">{activePreset ? 'Case note' : 'Chart note'}</span>
              <span className="note-meta">
                {persons.length === 0
                  ? 'empty chart · schema v1'
                  : `${persons.length} people · ${report.modes.length} models · schema v1`}
              </span>
            </summary>
            <p>
              {activePreset?.expectation ??
                'Your chart is kept in this browser while it is open. Choose Save to charts to keep it in the library.'}
            </p>
            {activePreset && <p className="case-note-blurb">{activePreset.blurb}</p>}
          </details>
        </div>
  );
}
