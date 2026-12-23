import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { at } from '../utils/at';
import { MODES, type Person } from '../types/genetics';
import { PRESETS } from '../engine/presets';
import { coupleFromKey } from '../engine/relationships';
import { layoutPedigree, type Point } from '../engine/layout';
import { modeStatusOf } from '../utils/modeStatus';
import { GenomicLegend } from '../components/GenomicControls';
import { nodeMenuPatch, type NodeMenuAction } from '../components/canvas/NodeContextMenu';
import { PedigreeCanvas, PedigreeKey } from '../components/PedigreeCanvas';
import { WorkspaceInfo } from '../components/WorkspaceInfo';
import {
  IconAlert,
  IconBolt,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconLink,
  IconPencil,
  IconPlus,
  IconReset,
  IconX,
} from '../components/icons';
import { useSheetAutoFit } from './useSheetAutoFit';
import { useChart } from './context/ChartContext';
import { useSolverContext } from './context/SolverContext';
import { useShellUiContext } from './context/ShellUiContext';

/**
 * The Pedigree workspace: chart head, verdict and banners, the drawing, the
 * genotype overlay bar and the chart footer.
 */
export function PedigreeWorkspace() {
  const chart = useChart();
  const solver = useSolverContext();
  const shell = useShellUiContext();
  const {
    activePreset,
    activeTab,
    activeTabId,
    addChild,
    addChildOfSingleParent,
    addPartner,
    addPerson,
    beginLinkFrom,
    beginTitleEdit,
    cancelLink,
    cancelTitleEdit,
    canvasHintHidden,
    chartNameRef,
    commitChart,
    commitTitleEdit,
    couples,
    deletePerson,
    dirty,
    focusedMode,
    handleCanvasSelect,
    linkSource,
    linking,
    overrides,
    persons,
    patchTab,
    saveActiveTab,
    selected,
    selectedId,
    setCanvasHintHidden,
    setTitleDraft,
    setZoomMode,
    sheet,
    storageFailed,
    suppressSheetFit,
    manuallyGrown,
    svgRef,
    titleDraft,
    titleEditing,
    titleFocusReturn,
    titleInputRef,
    toggleLinkMode,
    updatePerson,
    zoomMode,
  } = chart;
  const {
    report,
    reportIsStale,
    reportState,
    retrySolve,
    solverFailure,
    isComputing,
    cancelSolve,
    solveDeadline,
  } = solver;
  const { familyUnreadable, genomics, openPreset, setQuickAddOpen, workspace } = shell;
  const [justSaved, setJustSaved] = useState(false);
  const saveTooltipId = useId();
  const savedTimer = useRef<number | null>(null);
  const clearSavedTimer = () => {
    if (savedTimer.current !== null) {
      window.clearTimeout(savedTimer.current);
      savedTimer.current = null;
    }
  };
  useEffect(() => {
    setJustSaved(false);
    return clearSavedTimer;
  }, [activeTabId]);
  const handleSaveClick = () => {
    if (!saveActiveTab()) return;
    setJustSaved(true);
    clearSavedTimer();
    savedTimer.current = window.setTimeout(() => {
      setJustSaved(false);
      savedTimer.current = null;
    }, 1000);
  };
  const saveStatus = storageFailed
    ? 'Not stored: this browser refused the save'
    : dirty || !activeTab?.familyId
      ? 'Draft kept in this browser'
      : familyUnreadable
        ? 'Saved charts unreadable'
        : 'Saved to charts';

  const extraCouples = useMemo(
    () =>
      couples.flatMap((key) => {
        const pair = coupleFromKey(key);
        return pair ? [pair] : [];
      }),
    [couples],
  );
  const autoLayout = useMemo(() => layoutPedigree(persons, extraCouples), [persons, extraCouples]);
  const positions = useMemo(() => {
    const merged: Record<string, Point> = Object.assign(Object.create(null), autoLayout.positions);
    for (const [id, point] of Object.entries(overrides)) {
      if (Object.hasOwn(merged, id)) merged[id] = point;
    }
    return merged;
  }, [autoLayout, overrides]);
  const { growChartSheet } = useSheetAutoFit({
    activeTabId,
    persons,
    positions,
    sheet,
    patchTab,
    commitChart,
    suppressSheetFit,
    manuallyGrown,
  });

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

  /**
   * The node context menu's actions: the state toggles map onto
   * `updatePerson`, and the rest onto the same edits the inspector uses. Add
   * partner and add child act on the selection the menu set when it opened.
   */
  const handleNodeAction = (action: NodeMenuAction, person: Person) => {
    const patch = nodeMenuPatch(action, person);
    if (patch) {
      updatePerson(person.id, patch);
      return;
    }
    switch (action) {
      case 'add-partner':
        addPartner();
        break;
      case 'add-child':
        addChild();
        break;
      case 'link':
        beginLinkFrom(person.id);
        break;
      case 'delete':
        deletePerson(person.id);
        break;
    }
  };

  return (
          <section
            className="workspace"
            hidden={workspace !== 'Pedigree'}
            id="ws-panel-Pedigree"
            aria-label="Pedigree workspace"
            tabIndex={-1}
          >
          <div className="chart-head">
            <div className="chart-head-row">
              <span className="chart-owner">{activePreset?.tag ?? 'CUSTOM'}</span>
              <button
                ref={chartNameRef}
                type="button"
                className={`chart-name-scroll ${titleEditing ? 'is-editing' : ''}`}
                title={`${activeTab?.title || 'Untitled chart'} — click to rename`}
                aria-label={`Chart name: ${activeTab?.title || 'Untitled chart'}. Click to rename.`}
                aria-expanded={titleEditing}
                onMouseDown={(event) => {
                  if (titleEditing) event.preventDefault();
                }}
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
              <span className="save-wrap">
                <button
                  type="button"
                  className={`small-button save-button ${dirty ? 'is-dirty' : ''}${
                    justSaved ? ' is-just-saved' : ''
                  }`}
                  onClick={handleSaveClick}
                  disabled={!activeTab || (!dirty && Boolean(activeTab.familyId))}
                  aria-describedby={saveTooltipId}
                >
                  {justSaved ? (
                    <>
                      <IconCheck />
                      Saved!
                    </>
                  ) : (
                    'Save to charts'
                  )}
                </button>
                <span
                  id={saveTooltipId}
                  className={`save-tooltip ${dirty || storageFailed ? 'is-dirty' : ''}`}
                  role="tooltip"
                >
                  {saveStatus}
                </span>
              </span>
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
                  <IconBolt /> Quick add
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
            </div>
            {titleEditing && (
              <div className="chart-name-edit" role="dialog" aria-label="Edit chart name">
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
                <div className="chart-name-actions">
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
                </div>
              </div>
            )}
          </div>

          {/* One slot for the stale, link and warning banners in flow, so no
              banner ever covers another's text or buttons. */}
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

          {solverFailure !== null && (
            <div className="banner banner-muted" role="status">
              <IconAlert />
              <div>
                <p>
                  {solverFailure === 'load-failed'
                    ? 'The compiled solver could not be loaded, so the TypeScript reference engine is answering instead. The results are identical — the two engines are checked against each other on every build.'
                    : 'The compiled solver stopped producing usable results, so the TypeScript reference engine is answering instead. The results are identical — the two engines are checked against each other on every build.'}
                </p>
              </div>
            </div>
          )}
          </div>

          <div className="canvas-stage">
          <div className="canvas-frame">
            {persons.length >= 2 && (
              <div
                className="verdict-strip"
                role="status"
                aria-live="polite"
                aria-label="Mode summary"
                aria-busy={isComputing}
              >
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
              </div>
            )}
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
              onInteract={() => {
                if (!canvasHintHidden) setCanvasHintHidden(true);
              }}
              markerOverlay={genomics.overlay}
              onNodeAction={handleNodeAction}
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
          </div>
          <div className="canvas-info">
            <WorkspaceInfo
              kind="pedigree"
              placement="above"
              notes={
                activePreset?.blurb ??
                'Draw a family, mark phenotypes, and compare six Mendelian models side by side.'
              }
            />
          </div>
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
            {persons.length > 0 && !canvasHintHidden && (
              <span className="canvas-hint">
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
              </span>
            )}
            {/* The sheet is finite, so more room is a deliberate act: each
                press adds a whole row or column, and undo takes it back. */}
            <div className="grow-controls" role="group" aria-label="Chart size">
              <span className="grow-label" aria-hidden>
                Expand sheet
              </span>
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

          </section>
  );
}