import { useRef } from 'react';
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
import { PrintReport } from './components/PrintReport';
import { useWorkbenchLeases } from './app/useWorkbenchLeases';
import { useTabsStore } from './app/useTabsStore';
import { useWorkspaceBackup } from './app/useWorkspaceBackup';
import { ChartContext } from './app/context/ChartContext';
import { SolverContext } from './app/context/SolverContext';
import { ShellUiContext } from './app/context/ShellUiContext';
import { PRESETS } from './engine/presets';
import {
  EMPTY_CONFIG,
  EMPTY_COUPLES,
  EMPTY_MARKERS,
  EMPTY_OVERRIDES,
  EMPTY_PERSONS,
} from './app/report';
import { useGenomics } from './genomics/useGenomics';
import type { DeclaredMarker } from './genomics/declaredEvidence';
import {
  isTabDirty,
} from './utils/tabs';

export default function App() {
  const shell = useShellUi();
  const {
    notice, setNotice, exportOpen, setExportOpen, theme, setTheme,
    pendingAction, setPendingAction, savePromptError, setSavePromptError,
    renameTarget, setRenameTarget, renameName, setRenameName, renameError, setRenameError,
    zoomMode, setZoomMode, quickAddOpen, setQuickAddOpen, paletteOpen, setPaletteOpen,
    recentCommandIds, setRecentCommandIds, shortcutsOpen, setShortcutsOpen,
    titleEditing, setTitleEditing, titleDraft, setTitleDraft,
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
  const { storageNotice, setStorageNotice, setPersistFailures, storageFailed } = notices;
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
  const activePreset = activeTab?.presetId
    ? PRESETS.find((preset) => preset.id === activeTab.presetId) ?? null
    : null;
  const persons = activeTab?.persons ?? EMPTY_PERSONS;
  const couples = activeTab?.couples ?? EMPTY_COUPLES;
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
    solverFailure,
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
  /**
   * Start link mode from a person's context menu: that person is the source,
   * so the next click picks whom to link them to. Selection follows the source
   * so the inspector edits the same person the menu opened on.
   */
  const beginLinkFrom = (personId: string) => {
    setLinking(true);
    setLinkSource(personId);
    setLinkTarget(null);
    if (activeTabId) patchTab(activeTabId, { selectedId: personId });
    const person = persons.find((p) => p.id === personId);
    setNotice({
      text: `${person?.label ?? 'Person'} selected. Click a second person, or add a child of one parent.`,
      kind: 'ok',
    });
  };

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
    shareLink,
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
    pendingAction: Boolean(pendingAction),
    renameTarget: Boolean(renameTarget),
    linkTarget: Boolean(linkTarget),
    quickAddOpen,
    paletteOpen,
    shortcutsOpen,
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
    overrides,
    patchTab,
    recentCommandIds,
    setRecentCommandIds,
  });

  const chartValue = {
    activeTab,
    activeTabId,
    persons,
    couples,
    config,
    overrides,
    sheet,
    selected,
    selectedId,
    focusedMode,
    dirty,
    activePreset,
    targetPartnerId,
    setTargetPartnerId,
    linkSource,
    linkTarget,
    linking,
    canvasHintHidden,
    setCanvasHintHidden,
    zoomMode,
    setZoomMode,
    storageFailed,
    titleEditing,
    titleDraft,
    setTitleDraft,
    chartNameRef,
    titleInputRef,
    titleFocusReturn,
    svgRef,
    commitChart,
    newTab,
    patchTab,
    updatePerson,
    deletePerson,
    addPerson,
    addPartner,
    addChild,
    addChildOfCouple,
    addChildOfSingleParent,
    linkPartner,
    unlinkPartner,
    linkTwin,
    unlinkTwin,
    beginLinkFrom,
    toggleLinkMode,
    cancelLink,
    handleCanvasSelect,
    beginTitleEdit,
    cancelTitleEdit,
    commitTitleEdit,
    saveActiveTab,
    undo,
    redo,
    canUndo: Boolean(history?.past.length),
    canRedo: Boolean(history?.future.length),
    suppressSheetFit,
    manuallyGrown,
  };
  const solverValue = {
    report,
    reportIsStale,
    reportMatchesSelection,
    reportState,
    displayedEngine,
    solverFailure,
    isComputing,
    retrySolve,
    cancelSolve,
    solveDeadline,
    evidence,
    dosageByMarker,
    weighByQuality,
    setWeighByQuality,
    setDeclaredMarkers,
  };
  const shellValue = {
    workspace,
    setWorkspace,
    visitedWorkspaces,
    tabs,
    tabsRef,
    setTabs,
    selectTab,
    closeTab,
    newTab,
    openPreset,
    families,
    familyUnreadable,
    unreadableStoreText,
    resetUnreadableStores,
    storageNotice,
    setStorageNotice,
    tabsUnreadable,
    openSavedFamily,
    renameRestoreFamilyId,
    setRenameTarget,
    setRenameName,
    setRenameError,
    renameName,
    renameError,
    renameTarget,
    deleteFamily,
    togglePin,
    renameFamily,
    saveTabAsFamily,
    savePromptError,
    setSavePromptError,
    pendingAction,
    setPendingAction,
    notice,
    setNotice,
    paletteOpen,
    setPaletteOpen,
    paletteCommands,
    shortcutsOpen,
    setShortcutsOpen,
    quickAddOpen,
    setQuickAddOpen,
    importOpen,
    setImportOpen,
    restorePrompt: workspaceBackup.restorePrompt,
    restoreBusy: workspaceBackup.backupBusy === 'restore',
    restoreProgress: workspaceBackup.backupProgress,
    restoreError: workspaceBackup.restoreError,
    cancelRestore: workspaceBackup.cancelRestore,
    confirmRestore: () => void workspaceBackup.confirmRestore(),
    theme,
    changeTheme,
    genomics,
    exportOpen,
    setExportOpen,
    exportTriggerRef,
    exportMenuRef,
    onOpenFile: () => fileRef.current?.click(),
    fileRef,
    onImport,
    runExport,
    exportSvgFile,
    exportPngFile,
    exportJson,
    exportMethods,
    exportRepro,
    exportPedFile,
    shareLink,
    backupBusy: workspaceBackup.backupBusy !== null,
    backupFileRef: workspaceBackup.backupFileRef,
    onBackupWorkspace: () => void workspaceBackup.backupWorkspace(),
    onRestoreBackup: workspaceBackup.openRestorePicker,
    onRestoreFile: (file: File | undefined) => void workspaceBackup.chooseRestoreFile(file),
  };

  return (
    <ChartContext.Provider value={chartValue}>
      <SolverContext.Provider value={solverValue}>
        <ShellUiContext.Provider value={shellValue}>
          <div className="app">
            <AppTopBar />
            <AppShell />
            <AppDialogs />
            <PrintReport
              title={activeTab?.title ?? 'Untitled chart'}
              report={report}
              persons={persons}
              selected={selected}
              config={config}
              dataset={genomics.dataset}
              evidence={{
                evidence: evidence.requests,
                dosages: evidence.tables,
                records: evidence.recordsByRequest,
              }}
              svgRef={svgRef}
            />
          </div>
        </ShellUiContext.Provider>
      </SolverContext.Provider>
    </ChartContext.Provider>
  );
}
