import { DEFAULT_PRESET, PRESETS } from '../engine/presets';
import { Inspector } from '../components/Inspector';
import { GenomicPanel } from '../components/GenomicPanel';
import { configHistoryKey } from './history';
import { useChart } from './context/ChartContext';
import { useSolverContext } from './context/SolverContext';
import { useShellUiContext } from './context/ShellUiContext';

/** The analysis rail: the Inspector sections, the genomic slot and the case note. */
export function InspectorColumn() {
  const chart = useChart();
  const solver = useSolverContext();
  const shell = useShellUiContext();
  const {
    selected,
    persons,
    couples,
    config,
    focusedMode,
    targetPartnerId,
    setTargetPartnerId,
    activeTabId,
    patchTab,
    commitChart,
    activeTab,
    activePreset,
    updatePerson,
    deletePerson,
    addPartner,
    addChild,
    linkPartner,
    unlinkPartner,
    linkTwin,
    unlinkTwin,
  } = chart;
  const { report, reportMatchesSelection, reportIsStale, evidence } = solver;
  const { workspace, genomics, setImportOpen } = shell;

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
