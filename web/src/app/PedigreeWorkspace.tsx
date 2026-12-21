import type { Dispatch, SetStateAction, MutableRefObject, RefObject } from 'react';
import { at } from '../utils/at';
import { MODES } from '../types/genetics';
import { PRESETS, type Preset } from '../engine/presets';
import { modeStatusOf } from '../utils/modeStatus';
import type { AnalysisReport, InheritanceMode, Person } from '../types/genetics';
import type { Point, Rect } from '../engine/layout';
import type { FamilyTab } from '../utils/tabs';
import type { GenomicsApi } from '../genomics/useGenomics';
import type { SolverBackend } from '../wasm/engine';
import { GenomicLegend } from '../components/GenomicControls';
import { PedigreeCanvas, PedigreeKey } from '../components/PedigreeCanvas';
import { WorkspaceInfo } from '../components/WorkspaceInfo';
import type { Workspace } from '../components/WorkspaceNav';
import {
  IconAlert,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconLink,
  IconPencil,
  IconPlus,
  IconReset,
  IconSearch,
  IconX,
} from '../components/icons';
import type { TabPatch } from './useChartEdits';

interface Props {
  activePreset: Preset | null;
  activeTab: FamilyTab | null;
  activeTabId: string | null;
  addChildOfSingleParent: (parentId: string) => void;
  addPerson: () => void;
  beginTitleEdit: () => void;
  cancelLink: () => void;
  cancelSolve: () => void;
  canvasHintHidden: boolean;
  storageFailed: boolean;
  cancelTitleEdit: () => void;
  overrides: Record<string, Point>;
  handleCanvasSelect: (id: string | null) => void;
  growChartSheet: (direction: 'left' | 'right' | 'up' | 'down') => void;
  chartNameRef: RefObject<HTMLButtonElement | null>;
  commitChart: (patch: TabPatch, options?: { key?: string }) => void;
  commitTitleEdit: () => void;
  dirty: boolean;
  displayedEngine: SolverBackend;
  extraCouples: [string, string][];
  familyUnreadable: boolean;
  focusedMode: InheritanceMode;
  genomics: GenomicsApi;
  isComputing: boolean;
  linkSource: string | null;
  linking: boolean;
  openPreset: (preset: Preset) => void;
  persons: Person[];
  positions: Record<string, Point>;
  report: AnalysisReport;
  reportIsStale: boolean;
  reportState: { tabId: string | null };
  retrySolve: () => void;
  saveActiveTab: () => void;
  selected: Person | null;
  selectedId: string | null;
  setCanvasHintHidden: (value: boolean) => void;
  setNotebookOpen: (value: boolean) => void;
  setQuickAddOpen: (value: boolean) => void;
  setTitleDraft: (value: string) => void;
  setZoomMode: Dispatch<SetStateAction<boolean>>;
  sheet: Rect | null;
  solveDeadline: boolean;
  svgRef: RefObject<SVGSVGElement | null>;
  titleDraft: string;
  titleEditing: boolean;
  titleFocusReturn: MutableRefObject<boolean>;
  titleInputRef: RefObject<HTMLInputElement | null>;
  toggleLinkMode: () => void;
  workspace: Workspace;
  zoomMode: boolean;
}

/**
 * The Pedigree workspace: chart head, verdict and banners, the drawing, the
 * genotype overlay bar and the chart footer.
 */
export function PedigreeWorkspace({
  activePreset,
  activeTab,
  activeTabId,
  addChildOfSingleParent,
  addPerson,
  beginTitleEdit,
  cancelLink,
  cancelSolve,
  canvasHintHidden,
  storageFailed,
  cancelTitleEdit,
  overrides,
  handleCanvasSelect,
  growChartSheet,
  chartNameRef,
  commitChart,
  commitTitleEdit,
  dirty,
  displayedEngine,
  extraCouples,
  familyUnreadable,
  focusedMode,
  genomics,
  isComputing,
  linkSource,
  linking,
  openPreset,
  persons,
  positions,
  report,
  reportIsStale,
  reportState,
  retrySolve,
  saveActiveTab,
  selected,
  selectedId,
  setCanvasHintHidden,
  setNotebookOpen,
  setQuickAddOpen,
  setTitleDraft,
  setZoomMode,
  sheet,
  solveDeadline,
  svgRef,
  titleDraft,
  titleEditing,
  titleFocusReturn,
  titleInputRef,
  toggleLinkMode,
  workspace,
  zoomMode,
}: Props) {
  const focusedReport = report.modes.find((m) => m.mode === focusedMode);
  const conflictIds = focusedReport?.conflicts ?? [];
  const compatible = report.modes.filter((m) => modeStatusOf(m) === 'Compatible').length;
  const ruledOut = report.modes.filter((m) => modeStatusOf(m) === 'RuledOut').length;
  const conditional = report.modes.filter(
    (m) => modeStatusOf(m) === 'PossibleWithIncompletePenetranceOrDeNovo',
  ).length;
  const tooComplex = report.modes.filter((m) => modeStatusOf(m) === 'TooComplex').length;
  /** The count that leads the screen gets the ink; a zero stays grey. */
  const leadCount = Math.max(compatible, ruledOut, conditional);
  const warnings = [...new Set(report.warnings)].filter(
    // Before a chart exists the engine's prompt only repeats the empty-state
    // copy in solver jargon; the engine still returns it, the banner stays
    // quiet. This also covers the moment a preset replaces an empty chart,
    // when the previous (empty) report is still the one in state.
    (warning) => !warning.startsWith('Add at least two'),
  );

  return (
          <section
            className="workspace"
            hidden={workspace !== 'Pedigree'}
            id="ws-panel-Pedigree"
            role="tabpanel"
            aria-labelledby="ws-tab-Pedigree"
            tabIndex={-1}
          >
          <div className="chart-head">
            <div className="chart-owner-row">
              <span className="chart-owner">{activePreset?.tag ?? 'CUSTOM'}</span>
              {/* The case's own sentence, on the owner line: the head stays two
                  rows tall and the drawing keeps the height. */}
              <span className="case-index">
                {activePreset ? 'Teaching case' : 'Your chart'}
              </span>
              <span
                className="case-blurb"
                title={
                  activePreset?.blurb ??
                  'Draw a family, mark phenotypes, and compare six Mendelian models side by side.'
                }
              >
                {activePreset?.blurb ??
                  'Draw a family, mark phenotypes, and compare six Mendelian models side by side.'}
              </span>
              <button
                type="button"
                className={`notes-chip ${activeTab?.notes ? 'has-notes' : ''}`}
                onClick={() => activeTab && setNotebookOpen(true)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  if (activeTab) setNotebookOpen(true);
                }}
                disabled={!activeTab}
                aria-haspopup="dialog"
                title={
                  activeTab?.notes
                    ? 'Open this chart’s notes (right-click also opens them)'
                    : 'Write notes for this chart'
                }
              >
                Notes
              </button>
              <span className={`autosave-note ${dirty || storageFailed ? 'is-dirty' : ''}`}>
                {storageFailed
                  ? 'Not stored: this browser refused the save'
                  : dirty || !activeTab?.familyId
                    ? 'Draft kept in this browser'
                    : familyUnreadable
                      ? 'Saved charts unreadable'
                      : 'Saved to charts'}
              </span>
              <WorkspaceInfo kind="pedigree" />
            </div>

            <div className="chart-name-row">
              {titleEditing ? (
                <span className="chart-name-edit">
                <input
                  ref={titleInputRef}
                  id="chart-name"
                  className="chart-name-input"
                  value={titleDraft}
                  placeholder="Untitled chart"
                  maxLength={120}
                  aria-label="Chart name"
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      titleFocusReturn.current = true;
                      commitTitleEdit();
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      titleFocusReturn.current = true;
                      cancelTitleEdit();
                    }
                  }}
                  onBlur={commitTitleEdit}
                />
                <button
                  type="button"
                  className="small-button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    titleFocusReturn.current = true;
                    commitTitleEdit();
                  }}
                >
                  Done
                </button>
                <button
                  type="button"
                  className="small-button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    titleFocusReturn.current = true;
                    cancelTitleEdit();
                  }}
                >
                  Cancel
                </button>
                </span>
              ) : (
                <button
                  ref={chartNameRef}
                  type="button"
                  className="chart-name-scroll"
                  title="Click to rename this chart"
                  aria-label={`Chart name: ${activeTab?.title || 'Untitled chart'}. Click to rename.`}
                  onClick={beginTitleEdit}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    beginTitleEdit();
                  }}
                  onDoubleClick={beginTitleEdit}
                  onKeyDown={(event) => {
                    if (event.key === 'F2') {
                      event.preventDefault();
                      beginTitleEdit();
                    }
                  }}
                >
                  <span className="chart-name-text">
                    {activeTab?.title || 'Untitled chart'}
                  </span>
                  <IconPencil className="chart-name-pencil" width={16} height={16} />
                </button>
              )}
              <div className="case-actions">
                <button type="button" className="small-button" onClick={addPerson}>
                  <IconPlus /> Person
                </button>
                <button
                  type="button"
                  className="small-button"
                  onClick={() => setQuickAddOpen(true)}
                  title="Type a whole family, one person per line"
                >
                  Quick add
                </button>
                <button
                  type="button"
                  className={`small-button ${linking ? 'is-active' : ''}`}
                  aria-pressed={linking}
                  onClick={toggleLinkMode}
                  title="Click two people to connect them as partners"
                >
                  <IconLink />{' '}
                  {linking ? 'Cancel link mode' : 'Link people'}
                </button>
                <button
                  type="button"
                  className="small-button"
                  onClick={() => {
                    // Nothing to reset: pushing an identical snapshot made
                    // Ctrl+Z look broken.
                    if (Object.keys(overrides).length === 0) return;
                    commitChart({ overrides: {} }, { key: 'layout' });
                  }}
                  title="Return every node to the computed layout"
                >
                  <IconReset /> Auto layout
                </button>
              </div>
              <button
                type="button"
                className={`small-button save-button ${dirty ? 'is-dirty' : ''}`}
                onClick={saveActiveTab}
                disabled={!activeTab || (!dirty && Boolean(activeTab.familyId))}
                title={
                  activeTab?.familyId
                    ? dirty
                      ? 'Save these changes to charts'
                      : 'Already saved to charts'
                    : 'Save this chart to charts'
                }
              >
                Save to charts
              </button>
            </div>
          </div>

          {/* One slot for everything that sits between the chart head and
              the canvas: the verdict strip, the stale and link banners, and
              the report's warnings — all in flow, so no banner ever covers
              another's text or buttons, and each wraps to the height it
              needs at any width. (They used to overlay absolutely; the
              warnings gate below is what keeps preset loads shift-free.) */}
          <div className="banner-slot">
          {reportIsStale && (
            <div className="stale-banner" role="alert">
              <IconAlert />
              <p>
                {solveDeadline
                  ? 'The background analysis ran past its 20 second deadline. Large pedigrees with consanguinity loops can be slow; the analysis is capped at 1,000 people. Retrying runs it again.'
                  : report.modes.length > 0
                    ? 'The last analysis could not be updated. These results are from an earlier version of this chart.'
                    : 'The analysis failed, so there is no result for this chart yet.'}
              </p>
              <button type="button" className="small-button" onClick={retrySolve}>
                {solveDeadline ? 'Retry analysis' : 'Retry'}
              </button>
            </div>
          )}

          {/* The verdict line's slot is reserved even on an empty chart, so
              loading a preset paints the same-height strip instead of moving
              the canvas below it. The placeholder is hidden and empty: it has
              no text for the empty-state assertions to mistake for a verdict. */}
          <div
            className={`verdict-strip ${persons.length < 2 ? 'is-placeholder' : ''}`}
            {...(persons.length >= 2
              ? {
                  role: 'status',
                  'aria-live': 'polite',
                  'aria-label': 'Mode summary',
                  'aria-busy': isComputing,
                }
              : { 'aria-hidden': true })}
          >
            {persons.length >= 2 && (
              <>
              {/* One line of plain counts, separated by dots: they read as
                  text, not as three buttons. A zero carries no meaning, so it
                  stays grey; only a count above zero earns its colour. */}
              <p className="verdict-counts">
                <span className={`summary-chip ${leadCount > 0 && compatible === leadCount ? 'is-lead' : ''}`}>
                  <span className="chip-count">{isComputing ? '…' : compatible}</span> compatible
                </span>
                <span className="verdict-sep" aria-hidden>
                  ·
                </span>
                <span className={`summary-chip ${ruledOut > 0 ? 'chip-bad' : ''}`}>
                  <span className="chip-count">{isComputing ? '…' : ruledOut}</span> ruled out
                </span>
                <span className="verdict-sep" aria-hidden>
                  ·
                </span>
                <span className={`summary-chip ${conditional > 0 ? 'chip-warn' : ''}`}>
                  <span className="chip-count">{isComputing ? '…' : conditional}</span> conditional
                </span>
                {tooComplex > 0 && (
                  <>
                    <span className="verdict-sep" aria-hidden>
                      ·
                    </span>
                    <span className="summary-chip chip-warn">
                      <span className="chip-count">{isComputing ? '…' : tooComplex}</span> too complex
                    </span>
                  </>
                )}
              </p>
              {reportIsStale && (
                <span
                  className="summary-chip chip-warn"
                  title="The last analysis could not be updated"
                >
                  stale
                </span>
              )}
              <span className="verdict-tail">
                <span className="verdict-mode">
                  {isComputing ? (
                    <>
                      Processing probability ·{' '}
                      <strong>{MODES.find((m) => m.id === focusedMode)?.name}</strong>…
                    </>
                  ) : (
                    <>
                      Showing <strong>{MODES.find((m) => m.id === focusedMode)?.name}</strong>
                    </>
                  )}
                </span>
                {isComputing && (
                  <button type="button" className="text-button verdict-cancel" onClick={cancelSolve}>
                    Cancel
                  </button>
                )}
              </span>
              </>
            )}
          </div>

          {linking && (
            <div className="link-banner" role="status">
              <IconLink />
              <p>
                {linkSource
                  ? `${persons.find((p) => p.id === linkSource)?.label ?? 'First person'} selected. Click a second person, or add a child of one parent.`
                  : 'Link mode: click the first person, then the second, and choose how they are related.'}
              </p>
              {linkSource && (
                <button
                  type="button"
                  className="small-button"
                  onClick={() => {
                    addChildOfSingleParent(linkSource);
                    cancelLink();
                  }}
                >
                  Child of {persons.find((p) => p.id === linkSource)?.label ?? 'this person'}
                </button>
              )}
              <button type="button" className="text-button" onClick={cancelLink}>
                Cancel link mode
              </button>
            </div>
          )}

          {/* A warning is only shown once a report for this chart exists: on a
              tab switch or a preset load the previous chart's warnings are not
              this chart's to show, and the stale sentence would flash for a
              frame before the new solve lands. */}
          {warnings.length > 0 && reportState.tabId === activeTabId && (
            <div className="banner" role="status">
              <IconAlert />
              <div>
                {warnings.map((warning) => (
                  <p key={warning}>{warning}</p>
                ))}
              </div>
            </div>
          )}

          {displayedEngine === 'typescript' && (
            <div className="banner banner-muted" role="status">
              <IconAlert />
              <div>
                <p>
                  The compiled solver could not be loaded, so the TypeScript reference engine is
                  answering instead. The results are identical — the two engines are checked
                  against each other on every build.
                </p>
              </div>
            </div>
          )}
          </div>

          <div className="canvas-frame">
            <PedigreeCanvas
              key={activeTabId ?? 'none'}
              persons={persons}
              positions={positions}
              selectedId={selectedId}
              evidenceRoles={(() => {
                // Null prototype: a person id like `__proto__` is data, not a key.
                const roles: Record<string, string> = Object.create(null);
                if (selected) roles[selected.id] = 'prediction target';
                if (selected?.mother_id) roles[selected.mother_id] = 'inheritance contributor';
                if (selected?.father_id) roles[selected.father_id] = 'inheritance contributor';
                for (const person of persons) {
                  if (person.mother_id === selected?.id || person.father_id === selected?.id) {
                    roles[person.id] =
                      person.affected === null
                        ? 'phenotype not recorded'
                        : person.affected
                          ? 'affected phenotype evidence'
                          : 'unaffected supporting evidence';
                  }
                }
                for (const id of conflictIds) if (roles[id]) roles[id] += ' · conflicting';
                return roles;
              })()}
              conflictIds={conflictIds}
              showConflicts={Boolean(
                focusedReport && modeStatusOf(focusedReport) !== 'Compatible',
              )}
              onSelect={handleCanvasSelect}
              onMove={(id, x, y) =>
                commitChart(
                  { overrides: { ...overrides, [id]: { x, y } } },
                  { key: `move:${id}` },
                )
              }
              sheet={sheet}
              extraCouples={extraCouples}
              svgRef={svgRef}
              zoomMode={zoomMode}
              onZoomModeChange={setZoomMode}
              markerOverlay={genomics.overlay}
            />
            {persons.length === 0 && (
              <div className="canvas-empty">
                <div className="empty-state canvas-empty-inner">
                  <h2>This chart is empty</h2>
                  <p>
                    Start from a teaching case, or build a family yourself. The chart stays in
                    this browser while it is open; Save to charts adds it to your saved charts.
                  </p>
                  <div className="canvas-empty-actions">
                    <button
                      type="button"
                      className="primary-button"
                      onClick={() => {
                        const starter = at(PRESETS, 0);
                        openPreset(starter);
                      }}
                    >
                      Load the starter trio
                    </button>
                    <button type="button" className="small-button" onClick={addPerson}>
                      <IconPlus /> Add the first person
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* One line. The rest of the gesture list lives in the chart's
                aria-label, where it does not compete with the drawing. */}
            {persons.length > 0 && !canvasHintHidden && (
              <div className="canvas-hint">
                Drag a node to reposition · scroll to zoom
                <button
                  type="button"
                  className="canvas-hint-dismiss"
                  aria-label="Dismiss chart hint"
                  title="Dismiss"
                  onClick={() => setCanvasHintHidden(true)}
                >
                  <IconX />
                </button>
              </div>
            )}
          </div>

          {genomics.overlay && (
            <div className="gx-overlay-bar">
              <span className="gx-overlay-title">
                Genotype overlay · <strong>{genomics.overlay.markerId}</strong>
              </span>
              <GenomicLegend>
                <span className="gx-legend-item gx-status-Absent">
                  <span className="gx-code" aria-hidden>
                    –
                  </span>
                  no record
                </span>
              </GenomicLegend>
              <button type="button" className="small-button" onClick={genomics.clearOverlay}>
                Clear overlay
              </button>
            </div>
          )}

          <div className="chart-footer">
            {/* The key is always in the DOM: on an empty chart it is an
                invisible placeholder, so loading a preset does not grow the
                footer and shrink the canvas under it. */}
            <PedigreeKey placeholder={persons.length === 0} />
            <div className="chart-zoom">
              <button
                type="button"
                className={`small-button ${zoomMode ? 'is-active' : ''}`}
                onClick={() => setZoomMode((v) => !v)}
                aria-pressed={zoomMode}
                title={zoomMode ? 'Exit zoom mode' : 'Enter zoom mode'}
              >
                <IconSearch />{' '}
                {zoomMode ? 'Exit zoom' : 'Zoom'}
              </button>
              {/* The sheet is finite, so more room is a deliberate act: each
                  press adds a whole row or column, and undo takes it back. */}
              <div className="grow-controls" role="group" aria-label="Chart size">
                <button
                  type="button"
                  className="grow-btn"
                  onClick={() => growChartSheet('left')}
                  aria-label="Add a column on the left"
                  title="Add a column on the left"
                >
                  <IconChevronLeft />
                </button>
                <button
                  type="button"
                  className="grow-btn"
                  onClick={() => growChartSheet('right')}
                  aria-label="Add a column on the right"
                  title="Add a column on the right"
                >
                  <IconChevronRight />
                </button>
                <button
                  type="button"
                  className="grow-btn"
                  onClick={() => growChartSheet('up')}
                  aria-label="Add a row above"
                  title="Add a row above"
                >
                  <IconChevronUp />
                </button>
                <button
                  type="button"
                  className="grow-btn"
                  onClick={() => growChartSheet('down')}
                  aria-label="Add a row below"
                  title="Add a row below"
                >
                  <IconChevronDown />
                </button>
              </div>
            </div>
          </div>

          </section>
  );
}