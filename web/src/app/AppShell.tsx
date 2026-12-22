import { lazy, Suspense, useMemo, type Dispatch, type SetStateAction, type MutableRefObject, type RefObject } from 'react';
import { at } from '../utils/at';
import { emptyChartState, type FamilyTab } from '../utils/tabs';
import { PRESETS, type Preset } from '../engine/presets';
import { coupleFromKey } from '../engine/relationships';
import { layoutPedigree, type Point, type Rect } from '../engine/layout';
import type { Workspace } from '../components/WorkspaceNav';
import type { GenomicsApi } from '../genomics/useGenomics';
import type { DeclaredEvidence, DeclaredMarker } from '../genomics/declaredEvidence';
import type { DosageTable } from '../genomics/markerEvidence';
import type { AnalysisReport, InheritanceMode, Person, SolverConfig, TwinZygosity } from '../types/genetics';
import type { SolverBackend } from '../wasm/engine';
import type { SavedFamily } from '../utils/families';
import { chartTitlesByWorkbench, heldWorkbenches } from '../utils/workbench';
import { IconAlert, IconChevronLeft, IconChevronRight } from '../components/icons';
import { WorkspaceNav } from '../components/WorkspaceNav';
import { TabStrip } from '../components/TabStrip';
import { LibraryRail } from '../components/LibraryRail';
import { InspectorColumn } from './InspectorColumn';
import { PedigreeWorkspace } from './PedigreeWorkspace';
import { useSheetAutoFit } from './useSheetAutoFit';
import { useLibraryRail } from './useShellUi';
import type { TabPatch } from './useChartEdits';

const GenomeWorkspace = lazy(() =>
  import('../components/GenomeWorkspace').then((module) => ({ default: module.GenomeWorkspace })),
);
const InheritanceWorkspace = lazy(() =>
  import('../components/InheritanceWorkspace').then((module) => ({
    default: module.InheritanceWorkspace,
  })),
);

interface Props {
  activeTab: FamilyTab | null;
  activeTabId: string | null;
  addChildOfSingleParent: (parentId: string) => void;
  addPerson: () => void;
  beginLinkFrom: (personId: string) => void;
  beginTitleEdit: () => void;
  cancelLink: () => void;
  cancelTitleEdit: () => void;
  cancelSolve: () => void;
  canvasHintHidden: boolean;
  chartNameRef: RefObject<HTMLButtonElement | null>;
  commitChart: (patch: TabPatch, options?: { key?: string }) => void;
  commitTitleEdit: () => void;
  dirty: boolean;
  displayedEngine: SolverBackend;
  handleCanvasSelect: (id: string | null) => void;
  familyUnreadable: boolean;
  focusedMode: InheritanceMode;
  genomics: GenomicsApi;
  isComputing: boolean;
  linkSource: string | null;
  linking: boolean;
  openPreset: (preset: Preset) => void;
  persons: Person[];
  overrides: Record<string, Point>;
  report: AnalysisReport;
  reportIsStale: boolean;
  reportState: { tabId: string | null };
  retrySolve: () => void;
  saveActiveTab: () => void;
  selected: Person | null;
  selectedId: string | null;
  setCanvasHintHidden: (value: boolean) => void;
  setQuickAddOpen: (value: boolean) => void;
  setTitleDraft: (value: string) => void;
  setZoomMode: Dispatch<SetStateAction<boolean>>;
  sheet: Rect | null;
  solveDeadline: boolean;
  storageFailed: boolean;
  svgRef: RefObject<SVGSVGElement | null>;
  titleDraft: string;
  titleEditing: boolean;
  titleFocusReturn: MutableRefObject<boolean>;
  titleInputRef: RefObject<HTMLInputElement | null>;
  toggleLinkMode: () => void;
  workspace: Workspace;
  setWorkspace: (value: Workspace) => void;
  zoomMode: boolean;
  unreadableStoreText: string | null;
  resetUnreadableStores: () => void;
  storageNotice: 'hidden' | 'shown' | 'dismissed';
  setStorageNotice: Dispatch<SetStateAction<'hidden' | 'shown' | 'dismissed'>>;
  tabsUnreadable: boolean;
  tabs: FamilyTab[];
  selectTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  newTab: (state: ReturnType<typeof emptyChartState>, title: string) => unknown;
  tabsRef: MutableRefObject<FamilyTab[]>;
  setTabs: (next: FamilyTab[]) => void;
  visitedWorkspaces: Set<Workspace>;
  evidence: DeclaredEvidence;
  dosageByMarker: Map<string, DosageTable>;
  weighByQuality: boolean;
  setWeighByQuality: (next: boolean) => void;
  setDeclaredMarkers: (next: DeclaredMarker[]) => void;
  patchTab: (tabId: string, patch: TabPatch) => void;
  families: SavedFamily[];
  openSavedFamily: (family: SavedFamily) => void;
  renameRestoreFamilyId: MutableRefObject<string | null>;
  setRenameTarget: Dispatch<SetStateAction<SavedFamily | null>>;
  setRenameName: Dispatch<SetStateAction<string>>;
  setRenameError: Dispatch<SetStateAction<string>>;
  deleteFamily: (family: SavedFamily) => boolean;
  togglePin: (family: SavedFamily) => void;
  couples: string[];
  reportMatchesSelection: boolean;
  config: SolverConfig;
  targetPartnerId: string | null;
  setTargetPartnerId: (value: string | null) => void;
  setImportOpen: (value: boolean) => void;
  updatePerson: (id: string, patch: Partial<Person>, key?: string) => string | null;
  deletePerson: (id: string) => void;
  addPartner: () => void;
  addChild: () => void;
  linkPartner: (a: string, b: string) => void;
  unlinkPartner: (a: string, b: string) => void;
  linkTwin: (a: string, b: string, zygosity: TwinZygosity) => void;
  unlinkTwin: (a: string, b: string) => void;
  suppressSheetFit: MutableRefObject<boolean>;
  manuallyGrown: MutableRefObject<Set<string>>;
}

/**
 * The shell: the saved-chart rail, the main column (banners, workspace nav,
 * tab strip and the three workspaces) and the analysis inspector.
 */
export function AppShell({
  activeTab,
  activeTabId,
  addChildOfSingleParent,
  addPerson,
  beginLinkFrom,
  beginTitleEdit,
  cancelLink,
  cancelTitleEdit,
  cancelSolve,
  canvasHintHidden,
  chartNameRef,
  commitChart,
  commitTitleEdit,
  dirty,
  displayedEngine,
  handleCanvasSelect,
  familyUnreadable,
  focusedMode,
  genomics,
  isComputing,
  linkSource,
  linking,
  openPreset,
  persons,
  overrides,
  report,
  reportIsStale,
  reportState,
  retrySolve,
  saveActiveTab,
  selected,
  selectedId,
  setCanvasHintHidden,
  setQuickAddOpen,
  setTitleDraft,
  setZoomMode,
  sheet,
  solveDeadline,
  storageFailed,
  svgRef,
  titleDraft,
  titleEditing,
  titleFocusReturn,
  titleInputRef,
  toggleLinkMode,
  workspace,
  setWorkspace,
  zoomMode,
  unreadableStoreText,
  resetUnreadableStores,
  storageNotice,
  setStorageNotice,
  tabsUnreadable,
  tabs,
  selectTab,
  closeTab,
  newTab,
  tabsRef,
  setTabs,
  visitedWorkspaces,
  evidence,
  dosageByMarker,
  weighByQuality,
  setWeighByQuality,
  setDeclaredMarkers,
  patchTab,
  families,
  openSavedFamily,
  renameRestoreFamilyId,
  setRenameTarget,
  setRenameName,
  setRenameError,
  deleteFamily,
  togglePin,
  couples,
  reportMatchesSelection,
  config,
  targetPartnerId,
  setTargetPartnerId,
  setImportOpen,
  updatePerson,
  deletePerson,
  addPartner,
  addChild,
  linkPartner,
  unlinkPartner,
  linkTwin,
  unlinkTwin,
  suppressSheetFit,
  manuallyGrown,
}: Props) {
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
    // Null prototype, like the layout's own map: a person id is external data
    // and may be "__proto__".
    const merged: Record<string, Point> = Object.assign(Object.create(null), autoLayout.positions);
    for (const [id, point] of Object.entries(overrides)) {
      if (Object.hasOwn(merged, id)) merged[id] = point;
    }
    return merged;
  }, [autoLayout, overrides]);

  const activePreset = activeTab?.presetId
    ? PRESETS.find((p) => p.id === activeTab.presetId) ?? null
    : null;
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
  // The saved-chart rail folds away on an empty library and follows an
  // explicit choice once the user toggles it (see `useLibraryRail`).
  const { railCollapsed, toggleRail } = useLibraryRail(families.length, familyUnreadable);

  return (
      <div
        className={`shell ${workspace === 'Pedigree' ? '' : 'is-wide'}${
          railCollapsed ? ' is-rail-collapsed' : ''
        }`}
      >
        {/*
          The rail's grid slot. It carries the `library` area and is hidden by
          CSS while folded on desktop (a 0px track still keeps the rows in the
          DOM; visibility takes them out of Tab order and the a11y tree). Below
          841 the rail stays a stacked bar with no fold.
        */}
        <div className="library-slot" id="saved-charts-rail">
          <LibraryRail
            families={families}
            activeFamilyId={activeTab?.familyId ?? null}
            unreadable={familyUnreadable}
            onOpen={openSavedFamily}
            onRename={(family) => {
              // Record the row this Rename belongs to before focus moves into
              // the dialog: the shell restore falls back to this row's open
              // button when the tracked opener (the context-menu item that
              // launched it) is already unmounted. See `renameRestoreFamilyId`.
              renameRestoreFamilyId.current = family.id;
              setRenameTarget(family);
              setRenameName(family.name);
              setRenameError('');
            }}
            onDelete={deleteFamily}
            onTogglePin={togglePin}
          />
        </div>
        {/*
          The rail's edge handle. It rides the boundary (`--rail-w`), so it
          stays attached to the rail while the track folds, and it is the one
          control that both opens an empty library and closes a full one.
        */}
        <button
          type="button"
          className={`rail-handle${railCollapsed ? ' is-collapsed' : ''}${
            families.length > 0 ? ' has-charts' : ''
          }`}
          aria-expanded={!railCollapsed}
          aria-controls="saved-charts-rail"
          aria-label={`${railCollapsed ? 'Show' : 'Hide'} saved charts${
            families.length > 0 ? ` (${families.length})` : ''
          }`}
          title={`${railCollapsed ? 'Show' : 'Hide'} saved charts`}
          onClick={toggleRail}
        >
          {railCollapsed ? (
            <IconChevronRight width={12} height={12} />
          ) : (
            <IconChevronLeft width={12} height={12} />
          )}
          {families.length > 0 && (
            <span className="rail-handle-count" aria-hidden>
              {families.length}
            </span>
          )}
        </button>
        {/*
          The page's one main landmark. The workspaces below keep their
          tabpanel role, but as sections: an explicit role on <main> replaces
          the implicit landmark, which left the app with nested tabpanels and
          no main at all.
        */}
        <main className="main-column">
          <div className="main-column-banners">
          {unreadableStoreText && (
            <div className="banner storage-notice" role="alert">
              <IconAlert />
              <div>
                <p>{unreadableStoreText}</p>
              </div>
              <button
                type="button"
                className="text-button"
                onClick={resetUnreadableStores}
              >
                {familyUnreadable
                  ? tabsUnreadable
                    ? 'Reset library and tabs'
                    : 'Reset library'
                  : 'Reset tabs'}
              </button>
            </div>
          )}
          {storageNotice === 'shown' && (
            <div className="banner storage-notice" role="alert">
              <IconAlert />
              <div>
                <p>
                  Changes made now may not survive a reload: this browser could not
                  store them. Free up space or allow site data, then keep this tab open.
                </p>
              </div>
              <button
                type="button"
                className="text-button"
                onClick={() => setStorageNotice('dismissed')}
              >
                Dismiss
              </button>
            </div>
          )}
          </div>
          <WorkspaceNav
            active={workspace}
            onChange={setWorkspace}
            genomicsAvailable={genomics.dataset !== null}
          />
          <TabStrip
            tabs={tabs}
            activeTabId={activeTabId}
            onSelect={selectTab}
            onClose={closeTab}
            onNew={() => newTab(emptyChartState(), 'Untitled chart')}
            onMoveTab={(id, toIndex) => {
              const current = tabsRef.current;
              const from = current.findIndex((tab) => tab.id === id);
              if (from < 0) return;
              const nextTabs = [...current];
              const moved = at(nextTabs.splice(from, 1), 0);
              const target = Math.max(0, Math.min(nextTabs.length, toIndex));
              nextTabs.splice(target, 0, moved);
              tabsRef.current = nextTabs;
              setTabs(nextTabs);
            }}
          />

          <div
            className="workspace-host"
            {...(activeTabId
              ? {
                  id: `panel-${activeTabId}`,
                  role: 'tabpanel',
                  'aria-labelledby': `tab-${activeTabId}`,
                }
              : {})}
          >
          <PedigreeWorkspace
            activePreset={activePreset}
            activeTab={activeTab}
            activeTabId={activeTabId}
            addChild={addChild}
            addChildOfSingleParent={addChildOfSingleParent}
            addPartner={addPartner}
            addPerson={addPerson}
            beginLinkFrom={beginLinkFrom}
            beginTitleEdit={beginTitleEdit}
            cancelLink={cancelLink}
            cancelTitleEdit={cancelTitleEdit}
            cancelSolve={cancelSolve}
            canvasHintHidden={canvasHintHidden}
            chartNameRef={chartNameRef}
            commitChart={commitChart}
            commitTitleEdit={commitTitleEdit}
            deletePerson={deletePerson}
            dirty={dirty}
            displayedEngine={displayedEngine}
            extraCouples={extraCouples}
            growChartSheet={growChartSheet}
            handleCanvasSelect={handleCanvasSelect}
            familyUnreadable={familyUnreadable}
            focusedMode={focusedMode}
            genomics={genomics}
            isComputing={isComputing}
            linkSource={linkSource}
            linking={linking}
            openPreset={openPreset}
            persons={persons}
            overrides={overrides}
            positions={positions}
            report={report}
            reportIsStale={reportIsStale}
            reportState={reportState}
            retrySolve={retrySolve}
            saveActiveTab={saveActiveTab}
            selected={selected}
            selectedId={selectedId}
            setCanvasHintHidden={setCanvasHintHidden}
            setQuickAddOpen={setQuickAddOpen}
            setTitleDraft={setTitleDraft}
            setZoomMode={setZoomMode}
            sheet={sheet}
            solveDeadline={solveDeadline}
            storageFailed={storageFailed}
            svgRef={svgRef}
            titleDraft={titleDraft}
            titleEditing={titleEditing}
            titleFocusReturn={titleFocusReturn}
            titleInputRef={titleInputRef}
            toggleLinkMode={toggleLinkMode}
            updatePerson={updatePerson}
            workspace={workspace}
            zoomMode={zoomMode}
          />

          <section
            className="workspace gx-main"
            hidden={workspace !== 'Genomics'}
            id="ws-panel-Genomics"
            role="tabpanel"
            aria-labelledby="ws-tab-Genomics"
            tabIndex={-1}
          >
            {activeTab && visitedWorkspaces.has('Genomics') && (
              <Suspense fallback={null}>
                <GenomeWorkspace
                  api={genomics}
                  persons={persons}
                  onOpenImport={() => setImportOpen(true)}
                  chartTitles={chartTitlesByWorkbench(tabs, families)}
                  liveScopes={heldWorkbenches(tabs, families)}
                />
              </Suspense>
            )}
            {!activeTab && (
              <p className="panel-note">
                Open or create a chart to use the genomic workbench. A dataset belongs to a
                chart, so there is nothing to import or attach without one.
              </p>
            )}
          </section>

          <section
            className="workspace gx-main"
            hidden={workspace !== 'Inheritance'}
            id="ws-panel-Inheritance"
            role="tabpanel"
            aria-labelledby="ws-tab-Inheritance"
            tabIndex={-1}
          >
            {visitedWorkspaces.has('Inheritance') && (
              <Suspense fallback={null}>
                <InheritanceWorkspace
              api={genomics}
              persons={persons}
              report={report}
              focusedMode={focusedMode}
              selectedId={selectedId}
              onSelect={(id) => activeTabId && patchTab(activeTabId, { selectedId: id })}
              onOpenImport={() => setImportOpen(true)}
              evidence={evidence.requests}
              dosage={dosageByMarker}
              weighByQuality={weighByQuality}
              onWeighByQuality={setWeighByQuality}
              onEvidence={setDeclaredMarkers}
                onFocusMode={(mode) => activeTabId && patchTab(activeTabId, { focusedMode: mode })}
              />
            </Suspense>
            )}
          </section>
          </div>
        </main>

        <InspectorColumn
          selected={selected}
          persons={persons}
          couples={couples}
          report={report}
          reportMatchesSelection={reportMatchesSelection}
          reportIsStale={reportIsStale}
          focusedMode={focusedMode}
          config={config}
          evidence={evidence}
          targetPartnerId={targetPartnerId}
          setTargetPartnerId={setTargetPartnerId}
          activeTabId={activeTabId}
          patchTab={patchTab}
          commitChart={commitChart}
          activeTab={activeTab}
          workspace={workspace}
          genomics={genomics}
          setImportOpen={setImportOpen}
          updatePerson={updatePerson}
          deletePerson={deletePerson}
          addPartner={addPartner}
          addChild={addChild}
          linkPartner={linkPartner}
          unlinkPartner={unlinkPartner}
          linkTwin={linkTwin}
          unlinkTwin={unlinkTwin}
          activePreset={activePreset}
        />
      </div>
  );
}
