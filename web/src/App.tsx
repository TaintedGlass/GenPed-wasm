import { useRef } from 'react';
import {
  clearEndedSessionWindows,
  coalesce,
  configHistoryKey,
  endHistorySessionKey,
  endMoveSessions,
  keyupEndsMoveSession,
  openTabHistories,
} from './app/history';
import {
  activeTabAfterMerge,
  detachedAfterFamilyDelete,
  nextSyncedTabIds,
  shouldArmMergeSuppression,
  storeReadProtected,
  tabsMergeWriteBackSuppressed,
  tabsWriteEndsSuppression,
} from './app/tabSync';
import {
  importedChartFingerprint,
  importedPersonRefusal,
  MAX_IMPORTED_PERSONS,
  quickAddPersonRefusal,
  sameImportedContent,
} from './app/importChart';
import {
  isTextEntryTarget,
  mayTogglePalette,
  notebookFocusOutEndsNotesSession,
} from './app/dom';
import { personPatchChanges } from './app/people';
import { useHistoryStore } from './app/useHistoryStore';
import { useLinkState } from './app/useLinkState';
import { usePersistenceNotices } from './app/usePersistenceNotices';
import { useFamilyLibrary } from './app/useFamilyLibrary';
import { useDeclaredEvidence } from './app/useDeclaredEvidence';
import { useSolver } from './app/useSolver';
import { useChartEdits } from './app/useChartEdits';
import { useShellUi } from './app/useShellUi';
import { useLibraryActions } from './app/useLibraryActions';
import { useTabActions } from './app/useTabActions';
import { usePedigreeEdits } from './app/usePedigreeEdits';
import { useLinkMode } from './app/useLinkMode';
import { useTitleEditor } from './app/useTitleEditor';
import { useChartFiles } from './app/useChartFiles';
import { useModalFocus } from './app/useModalFocus';
import { useShellKeyboard } from './app/useShellKeyboard';
import { useStoredIdNotice } from './app/useStoredIdNotice';
import { useStorageReset } from './app/useStorageReset';
import { useFamilyTabReconcile } from './app/useFamilyTabReconcile';
import { useShellEffects } from './app/useShellEffects';
import { usePaletteCommands } from './app/usePaletteCommands';
import { AppTopBar } from './app/AppChrome';
import { AppDialogs } from './app/AppDialogs';
import { AppShell } from './app/AppShell';
import { useWorkbenchLeases } from './app/useWorkbenchLeases';
import { useTabsStore } from './app/useTabsStore';
import { useWorkspaceBackup } from './app/useWorkspaceBackup';
import {
  EMPTY_CONFIG,
  EMPTY_MARKERS,
  EMPTY_OVERRIDES,
} from './app/report';
import { useGenomics } from './genomics/useGenomics';
import type { DeclaredMarker } from './genomics/declaredEvidence';
import {
  isTabDirty,
} from './utils/tabs';

// The selector-string escape lives in `utils/selector` so components can
// use it without importing the App; re-exported here for its existing tests.
export { attrSelector, familySelector } from './utils/selector';

// The shell's pure helpers moved under `app/`; re-exported here for their
// existing tests, which import them from the shell.
export {
  activeTabAfterMerge,
  clearEndedSessionWindows,
  coalesce,
  configHistoryKey,
  detachedAfterFamilyDelete,
  endHistorySessionKey,
  endMoveSessions,
  importedChartFingerprint,
  importedPersonRefusal,
  isTextEntryTarget,
  keyupEndsMoveSession,
  MAX_IMPORTED_PERSONS,
  mayTogglePalette,
  nextSyncedTabIds,
  notebookFocusOutEndsNotesSession,
  openTabHistories,
  personPatchChanges,
  quickAddPersonRefusal,
  sameImportedContent,
  shouldArmMergeSuppression,
  storeReadProtected,
  tabsMergeWriteBackSuppressed,
  tabsWriteEndsSuppression,
};

export default function App() {
  const shell = useShellUi();
  const {
    notice, setNotice, exportOpen, setExportOpen, theme, setTheme,
    pendingAction, setPendingAction, savePromptError, setSavePromptError,
    renameTarget, setRenameTarget, renameName, setRenameName, renameError, setRenameError,
    zoomMode, setZoomMode, quickAddOpen, setQuickAddOpen, paletteOpen, setPaletteOpen,
    recentCommandIds, setRecentCommandIds, shortcutsOpen, setShortcutsOpen,
    titleEditing, setTitleEditing, titleDraft, setTitleDraft, notebookOpen, setNotebookOpen,
    workspace, setWorkspace, canvasHintHidden, setCanvasHintHidden, visitedWorkspaces,
    importOpen, setImportOpen, svgRef, fileRef, chartNameRef, titleInputRef,
    exportTriggerRef, exportMenuRef, lastOutsideFocus, renameRestoreFamilyId,
    titleCancel, titleFinishing, titleFocusReturn,
  } = shell;
  // --- Open tabs ------------------------------------------------------------
  // Storage is read once at boot. An unreadable value starts a fresh chart but
  // is never written over: the flag below keeps the autosave away from it
  // until the user explicitly resets it.
  const notices = usePersistenceNotices();
  const { storageNotice, setStorageNotice, persistFailures, setPersistFailures, storageFailed } =
    notices;
  const { histories, retitleHistory, pruneClosedHistories, endSessions, pushHistory } =
    useHistoryStore();
  const link = useLinkState();
  const {
    targetPartnerId,
    setTargetPartnerId,
    linking,
    setLinking,
    linkSource,
    setLinkSource,
    linkTarget,
    setLinkTarget,
  } = link;
  const {
    tabs,
    setTabs,
    tabsRef,
    activeTabId,
    activeTabIdRef,
    tabsUnreadable,
    setTabsUnreadable,
    lastStorageRaw,
    updateActiveTabId,
    setTabsNow,
    persistTabsNow,
    markLocalEdit,
    closedTabIds,
  } = useTabsStore({
    pruneClosedHistories,
    onPersist: (stored) => notices.record('tabs', stored),
    onStorageRefused: notices.showStorageNotice,
    onChartLocalReset: link.reset,
  });

  // --- The saved-chart library ---------------------------------------------
  const {
    familyStore,
    setFamilyStore,
    families,
    familiesRef,
    familyUnreadable,
    setFamilyUnreadable,
    familyHolders,
    unreadableStoreText,
  } = useFamilyLibrary({
    activeTabFamilyId: tabs.find((tab) => tab.id === activeTabId)?.familyId ?? null,
    tabsUnreadable,
    onPersist: (stored) => notices.record('families', stored),
    onStorageRefused: notices.showStorageNotice,
  });

  useStoredIdNotice({ families, tabs, setNotice });

  /**
   * The next `persons` change came from undo/redo: the snapshot restores the
   * sheet too, so the auto-fit effect must not grow it straight back.
   */
  const suppressSheetFit = useRef(false);
  /** Tabs whose sheet the user deliberately enlarged, so auto-fit leaves it alone. */
  const manuallyGrown = useRef(new Set<string>());

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  const persons = activeTab?.persons ?? [];
  const couples = activeTab?.couples ?? [];
  // Genomics and Inheritance belong to the chart, not to the browser: person ids
  // are local to a chart, so a marker declared for one family must not appear as
  // evidence for the next one. The workbench id rides with the tab and is saved
  // with the chart.
  const genomics = useGenomics(activeTab?.workbenchId ?? 'no-chart', persons);
  const { releaseWorkbenchIfUnused } = useWorkbenchLeases({
    tabs,
    tabsRef,
    familyStore,
    families,
    familiesRef,
    familyUnreadable,
    familyHolders,
    histories,
    refreshGenomics: genomics.refresh,
  });

  // Whole-workspace backup and restore: the durability story for libraries that
  // live only in this browser. The format and merge rules are in
  // utils/workspaceBackup; this hook only drives the UI state.
  const workspaceBackup = useWorkspaceBackup({
    familyStore,
    setFamilyStore,
    tabsRef,
    setTabsNow,
    persistTabsNow,
    activeTabIdRef,
    genomics,
    setNotice,
    setExportOpen,
    storageProtected: familyUnreadable || tabsUnreadable,
  });

  const {
    patchTab,
    commitChart,
    undo,
    redo,
    releaseHistoryDrops,
  } = useChartEdits({
    activeTabId,
    tabsRef,
    setTabs,
    setTabsNow,
    markLocalEdit,
    histories,
    pushHistory,
    families,
    releaseWorkbenchIfUnused,
    suppressSheetFit,
  });
  // A marker becomes evidence only once the user says which allele is the
  // disease allele. The app never infers that from frequency or annotation.
  /** Markers declared as evidence for this chart, in the order they were added. */
  const declaredMarkers = activeTab?.declaredMarkers ?? EMPTY_MARKERS;
  const setDeclaredMarkers = (next: DeclaredMarker[]) => {
    // Declaring evidence changes the report, so it goes through history: it
    // must make the chart dirty and be undoable like any other edit.
    commitChart({ declaredMarkers: next });
  };
  /** Weigh every call by the quality it was reported with, not one batch rate. */
  const weighByQuality = activeTab?.weighByQuality ?? false;
  const setWeighByQuality = (next: boolean) => {
    commitChart({ weighByQuality: next });
  };
  const { evidence, dosageByMarker } = useDeclaredEvidence({
    genomics,
    persons,
    declaredMarkers,
    weighByQuality,
    setNotice,
  });
  const config = activeTab?.config ?? EMPTY_CONFIG;
  const focusedMode = activeTab?.focusedMode ?? 'AutosomalDominant';
  const overrides = activeTab?.overrides ?? EMPTY_OVERRIDES;
  const sheet = activeTab?.sheet ?? null;
  const selectedId = activeTab?.selectedId ?? null;
  const dirty = activeTab ? isTabDirty(activeTab) : false;
  const history = activeTabId ? histories.current.get(activeTabId) : undefined;

  const {
    report,
    reportIsStale,
    displayedEngine,
    reportMatchesSelection,
    isComputing,
    retrySolve,
    cancelSolve,
    solveDeadline,
    reportState,
  } = useSolver({
    activeTabId,
    persons,
    couples,
    config,
    evidence,
    selectedId,
    targetPartnerId,
  });
  const selected = persons.find((p) => p.id === selectedId) ?? null;

  const {
    saveTabAsFamily,
    saveActiveTab,
    renameFamily,
    deleteFamily,
    togglePin,
  } = useLibraryActions({
    activeTab,
    tabs,
    families,
    familyStore,
    familyUnreadable,
    tabsRef,
    histories,
    setTabsNow,
    retitleHistory,
    releaseWorkbenchIfUnused,
    setNotice,
    setFamilyStore,
    setFamilyUnreadable,
    setPersistFailures,
    setStorageNotice,
  });
  const {
    newTab,
    guardEdits,
    closeTab,
    selectTab,
    openPreset,
    openSavedFamily,
  } = useTabActions({
    activeTab,
    tabs,
    tabsRef,
    activeTabIdRef,
    closedTabIds,
    histories,
    setTabsNow,
    updateActiveTabId,
    pushHistory,
    releaseHistoryDrops,
    releaseWorkbenchIfUnused,
    families,
    resetChartLocalIds: link.reset,
    setNotice,
    setPendingAction,
    setSavePromptError,
  });
  const {
    updatePerson,
    addPerson,
    addPartner,
    addChild,
    deletePerson,
    linkPartner,
    unlinkPartner,
    linkTwin,
    unlinkTwin,
    addChildOfCouple,
    addChildOfSingleParent,
  } = usePedigreeEdits({
    activeTab,
    activeTabId,
    persons,
    couples,
    overrides,
    selectedId,
    selected,
    tabsRef,
    commitChart,
    newTab,
    setLinking,
    setLinkSource,
    setNotice,
  });
  const { cancelLink, toggleLinkMode, handleCanvasSelect } = useLinkMode({
    activeTabId,
    persons,
    linking,
    setLinking,
    linkSource,
    setLinkSource,
    setLinkTarget,
    patchTab,
    setNotice,
  });

  const { beginTitleEdit, commitTitleEdit, cancelTitleEdit } = useTitleEditor({
    activeTab,
    activeTabId,
    titleEditing,
    setTitleEditing,
    titleDraft,
    setTitleDraft,
    titleInputRef,
    chartNameRef,
    titleCancel,
    titleFinishing,
    titleFocusReturn,
    setNotebookOpen,
    commitChart,
    endSessions,
  });
  const {
    onImport,
    exportJson,
    exportRepro,
    exportMethods,
    exportSvgFile,
    exportPngFile,
    exportPedFile,
    runExport,
  } = useChartFiles({
    activeTab,
    persons,
    couples,
    config,
    tabsRef,
    svgRef,
    exportTriggerRef,
    report,
    reportIsStale,
    reportMatchesSelection,
    genomicsDataset: genomics.dataset,
    evidence: {
      requests: evidence.requests,
      tables: evidence.tables,
      recordsByRequest: evidence.recordsByRequest,
    },
    guardEdits,
    selectTab,
    newTab,
    setNotice,
    setExportOpen,
  });
  /**
   * Explicitly discard a stored library or tab list this build cannot read.
   *
   * Nothing is overwritten before this click: the unreadable value may be the
   * only copy of the user's charts. Removing the key lets the normal persist
   * effects write the current in-memory state instead.
   */
  const { resetUnreadableStores } = useStorageReset({
    familyUnreadable,
    setFamilyUnreadable,
    tabsUnreadable,
    setTabsUnreadable,
    setTabsNow,
    lastStorageRaw,
    setNotice,
  });

  useFamilyTabReconcile({
    familyStore,
    familyUnreadable,
    families,
    tabsRef,
    setTabsNow,
    retitleHistory,
    setNotice,
  });

  const { modalOpen } = useModalFocus({
    hasActiveTab: Boolean(activeTab),
    pendingAction: Boolean(pendingAction),
    renameTarget: Boolean(renameTarget),
    linkTarget: Boolean(linkTarget),
    quickAddOpen,
    paletteOpen,
    shortcutsOpen,
    notebookOpen,
    importOpen,
    restorePrompt: Boolean(workspaceBackup.restorePrompt),
    lastOutsideFocus,
    renameRestoreFamilyId,
  });

  useShellKeyboard({
    modalOpen,
    quickAddOpen,
    setQuickAddOpen,
    shortcutsOpen,
    setShortcutsOpen,
    importOpen,
    setImportOpen,
    setLinking,
    setLinkSource,
    setZoomMode,
    setWorkspace,
    undo,
    redo,
    paletteOpen,
    setPaletteOpen,
    lastOutsideFocus,
    saveActiveTab,
    pendingAction: Boolean(pendingAction),
    setPendingAction,
    setSavePromptError,
    renameTarget: Boolean(renameTarget),
    setRenameTarget,
    setRenameError,
    linkTarget: Boolean(linkTarget),
    cancelLink,
  });

  const { changeTheme } = useShellEffects({
    notice,
    setNotice,
    dirty,
    persons,
    couples,
    selectedId,
    linkSource,
    setLinkSource,
    linkTarget,
    setLinkTarget,
    targetPartnerId,
    setTargetPartnerId,
    exportOpen,
    setExportOpen,
    exportMenuRef,
    exportTriggerRef,
    theme,
    setTheme,
  });

  const { paletteCommands } = usePaletteCommands({
    addPerson,
    setQuickAddOpen,
    newTab,
    fileRef,
    saveActiveTab,
    linking,
    toggleLinkMode,
    commitChart,
    undo,
    redo,
    setWorkspace,
    zoomMode,
    setZoomMode,
    setShortcutsOpen,
    exportSvgFile,
    exportPngFile,
    exportJson,
    exportMethods,
    exportRepro,
    exportPedFile,
    openPreset,
    families,
    openSavedFamily,
    persons,
    activeTabId,
    patchTab,
    recentCommandIds,
    setRecentCommandIds,
  });

  return (
    <div className="app">
      <AppTopBar
        workspace={workspace}
        activeTab={activeTab}
        openPreset={openPreset}
        setPaletteOpen={setPaletteOpen}
        theme={theme}
        changeTheme={changeTheme}
        exportOpen={exportOpen}
        setExportOpen={setExportOpen}
        exportTriggerRef={exportTriggerRef}
        exportMenuRef={exportMenuRef}
        runExport={runExport}
        exportSvgFile={exportSvgFile}
        exportPngFile={exportPngFile}
        exportJson={exportJson}
        exportMethods={exportMethods}
        exportRepro={exportRepro}
        exportPedFile={exportPedFile}
        fileRef={fileRef}
        onImport={onImport}
        backupBusy={workspaceBackup.backupBusy !== null}
        backupFileRef={workspaceBackup.backupFileRef}
        onBackupWorkspace={() => void workspaceBackup.backupWorkspace()}
        onRestoreBackup={workspaceBackup.openRestorePicker}
        onRestoreFile={(file) => void workspaceBackup.chooseRestoreFile(file)}
      />

      <AppShell
        setWorkspace={setWorkspace}
        activeTab={activeTab}
        activeTabId={activeTabId}
        addChildOfSingleParent={addChildOfSingleParent}
        addPerson={addPerson}
        beginTitleEdit={beginTitleEdit}
        cancelLink={cancelLink}
        cancelTitleEdit={cancelTitleEdit}
        cancelSolve={cancelSolve}
        canvasHintHidden={canvasHintHidden}
        chartNameRef={chartNameRef}
        commitChart={commitChart}
        commitTitleEdit={commitTitleEdit}
        dirty={dirty}
        displayedEngine={displayedEngine}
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
        report={report}
        reportIsStale={reportIsStale}
        reportState={reportState}
        retrySolve={retrySolve}
        saveActiveTab={saveActiveTab}
        selected={selected}
        selectedId={selectedId}
        setCanvasHintHidden={setCanvasHintHidden}
        setNotebookOpen={setNotebookOpen}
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
        workspace={workspace}
        zoomMode={zoomMode}
        unreadableStoreText={unreadableStoreText}
        resetUnreadableStores={resetUnreadableStores}
        storageNotice={storageNotice}
        setStorageNotice={setStorageNotice}
        tabsUnreadable={tabsUnreadable}
        tabs={tabs}
        selectTab={selectTab}
        closeTab={closeTab}
        newTab={newTab}
        tabsRef={tabsRef}
        setTabs={setTabs}
        visitedWorkspaces={visitedWorkspaces}
        evidence={evidence}
        dosageByMarker={dosageByMarker}
        weighByQuality={weighByQuality}
        setWeighByQuality={setWeighByQuality}
        setDeclaredMarkers={setDeclaredMarkers}
        patchTab={patchTab}
        families={families}
        openSavedFamily={openSavedFamily}
        renameRestoreFamilyId={renameRestoreFamilyId}
        setRenameTarget={setRenameTarget}
        setRenameName={setRenameName}
        setRenameError={setRenameError}
        deleteFamily={deleteFamily}
        togglePin={togglePin}
        couples={couples}
        reportMatchesSelection={reportMatchesSelection}
        config={config}
        targetPartnerId={targetPartnerId}
        setTargetPartnerId={setTargetPartnerId}
        setImportOpen={setImportOpen}
        updatePerson={updatePerson}
        deletePerson={deletePerson}
        addPartner={addPartner}
        addChild={addChild}
        linkPartner={linkPartner}
        unlinkPartner={unlinkPartner}
        linkTwin={linkTwin}
        unlinkTwin={unlinkTwin}
        suppressSheetFit={suppressSheetFit}
        manuallyGrown={manuallyGrown}
      />

      <AppDialogs
        activeTab={activeTab}
        displayedEngine={displayedEngine}
        addChildOfCouple={addChildOfCouple}
        addChildOfSingleParent={addChildOfSingleParent}
        cancelLink={cancelLink}
        endSessions={endSessions}
        genomics={genomics}
        history={history}
        importOpen={importOpen}
        linkPartner={linkPartner}
        linkTarget={linkTarget}
        notebookOpen={notebookOpen}
        notice={notice}
        paletteCommands={paletteCommands}
        paletteOpen={paletteOpen}
        setPendingAction={setPendingAction}
        pendingAction={pendingAction}
        persistFailures={persistFailures}
        persistTabsNow={persistTabsNow}
        persons={persons}
        quickAddOpen={quickAddOpen}
        redo={redo}
        renameError={renameError}
        renameName={renameName}
        renameFamily={renameFamily}
        renameTarget={renameTarget}
        savePromptError={savePromptError}
        saveTabAsFamily={saveTabAsFamily}
        selectedId={selectedId}
        setImportOpen={setImportOpen}
        setNotebookOpen={setNotebookOpen}
        setNotice={setNotice}
        setPaletteOpen={setPaletteOpen}
        setQuickAddOpen={setQuickAddOpen}
        setRenameError={setRenameError}
        setRenameName={setRenameName}
        setRenameTarget={setRenameTarget}
        setSavePromptError={setSavePromptError}
        setShortcutsOpen={setShortcutsOpen}
        shortcutsOpen={shortcutsOpen}
        tabs={tabs}
        undo={undo}
        commitChart={commitChart}
        newTab={newTab}
        restorePrompt={workspaceBackup.restorePrompt}
        restoreBusy={workspaceBackup.backupBusy === 'restore'}
        restoreProgress={workspaceBackup.backupProgress}
        restoreError={workspaceBackup.restoreError}
        cancelRestore={workspaceBackup.cancelRestore}
        confirmRestore={() => void workspaceBackup.confirmRestore()}
      />
    </div>
  );
}
