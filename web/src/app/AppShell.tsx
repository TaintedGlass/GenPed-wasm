import { lazy, Suspense, useEffect, useState } from 'react';
import { at } from '../utils/at';
import { emptyChartState } from '../utils/tabs';
import { chartTitlesByWorkbench, heldWorkbenches } from '../utils/workbench';
import { IconAlert, IconChevronLeft, IconChevronRight } from '../components/icons';
import { TabStrip } from '../components/TabStrip';
import { CompactAnalysisSummary } from '../components/CompactAnalysisSummary';
import { LibraryRail } from '../components/LibraryRail';
import { InspectorColumn } from './InspectorColumn';
import { PedigreeWorkspace } from './PedigreeWorkspace';
import { useLibraryRail } from './useShellUi';
import { useChart } from './context/ChartContext';
import { useSolverContext } from './context/SolverContext';
import { useShellUiContext } from './context/ShellUiContext';
import type { DeclaredMarker } from '../genomics/declaredEvidence';

const GenomeWorkspace = lazy(() =>
  import('../components/GenomeWorkspace').then((module) => ({ default: module.GenomeWorkspace })),
);
const InheritanceWorkspace = lazy(() =>
  import('../components/InheritanceWorkspace').then((module) => ({
    default: module.InheritanceWorkspace,
  })),
);

/**
 * The shell: the saved-chart rail, the main column (banners, tab strip and the
 * three workspaces) and the analysis inspector. It reads the chart, solver and
 * shell contexts instead of receiving their values as dozens of props.
 */
export function AppShell() {
  const chart = useChart();
  const solver = useSolverContext();
  const shell = useShellUiContext();
  const { activeTab, activeTabId, persons, focusedMode, selectedId, patchTab } = chart;
  const {
    report,
    isComputing,
    evidence,
    dosageByMarker,
    weighByQuality,
    setWeighByQuality,
    setDeclaredMarkers,
  } = solver;
  const {
    families,
    familyUnreadable,
    openSavedFamily,
    renameRestoreFamilyId,
    setRenameTarget,
    setRenameName,
    setRenameError,
    deleteFamily,
    togglePin,
    unreadableStoreText,
    resetUnreadableStores,
    storageNotice,
    setStorageNotice,
    tabsUnreadable,
    tabs,
    tabsRef,
    setTabs,
    selectTab,
    closeTab,
    newTab,
    workspace,
    visitedWorkspaces,
    genomics,
    setImportOpen,
  } = shell;

  const selectedPerson = persons.find((person) => person.id === selectedId) ?? null;
  const [compactLayout, setCompactLayout] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 1120px)').matches
      : false,
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(max-width: 1120px)');
    const updateCompactLayout = () => setCompactLayout(media.matches);
    updateCompactLayout();
    media.addEventListener?.('change', updateCompactLayout);
    return () => media.removeEventListener?.('change', updateCompactLayout);
  }, []);

  // The saved-chart rail folds away on a small library and follows an
  // explicit choice once the user toggles it (see `useLibraryRail`).
  const { railCollapsed, toggleRail } = useLibraryRail(
    families.length,
    familyUnreadable,
    compactLayout && workspace === 'Pedigree',
  );

  const focusAnalysis = () => {
    document.querySelector('.inspector')?.scrollIntoView?.({ block: 'start' });
    const selectedRailTab = document.querySelector(
      '.rail-tabs button[aria-pressed="true"]',
    ) as HTMLElement | null;
    const firstRailTab = document.querySelector('.rail-tabs button') as HTMLElement | null;
    (selectedRailTab ?? firstRailTab)?.focus();
  };

  const declareDemoMarker = (markerId: string) => {
    const declared = activeTab?.declaredMarkers ?? [];
    if (
      declared.some(
        (entry) =>
          entry.markerId === markerId ||
          entry.haplotype?.members.some((member) => member.markerId === markerId),
      )
    ) {
      return;
    }
    const declaration: DeclaredMarker = {
      markerId,
      diseaseAllele: 'ALT',
      errorRate: 0.001,
      minQuality: 0,
    };
    setDeclaredMarkers([...declared, declaration]);
  };

  return (
    <div
      className={`shell ${workspace === 'Pedigree' ? '' : 'is-wide'}${
        railCollapsed ? ' is-rail-collapsed' : ''
      }${compactLayout ? ' is-compact-shell' : ''}`}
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
        The page's one main landmark. Each workspace is a labelled section:
        an explicit role on <main> replaces the implicit landmark, which left
        the app with nested tabpanels and no main at all.
      */}
      <main className="main-column">
        <div className="main-column-banners">
          {unreadableStoreText && (
            <div className="banner storage-notice" role="alert">
              <IconAlert />
              <div>
                <p>{unreadableStoreText}</p>
              </div>
              <button type="button" className="text-button" onClick={resetUnreadableStores}>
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
                  Changes made now may not survive a reload: this browser could not store them. Free
                  up space or allow site data, then keep this tab open.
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

        {persons.length > 0 && (
          <CompactAnalysisSummary
            selected={selectedPerson}
            focusedMode={focusedMode}
            report={report}
            isComputing={isComputing}
            onOpenAnalysis={focusAnalysis}
          />
        )}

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
          <PedigreeWorkspace />

          <section
            className="workspace gx-main"
            hidden={workspace !== 'Genomics'}
            id="ws-panel-Genomics"
            aria-label="Genomics workspace"
            tabIndex={-1}
          >
            {activeTab && visitedWorkspaces.has('Genomics') && (
              <Suspense fallback={null}>
                <GenomeWorkspace
                  api={genomics}
                  persons={persons}
                  onOpenImport={() => setImportOpen(true)}
                  onDemoMarker={declareDemoMarker}
                  chartTitles={chartTitlesByWorkbench(tabs, families)}
                  liveScopes={heldWorkbenches(tabs, families)}
                />
              </Suspense>
            )}
            {!activeTab && (
              <p className="panel-note">
                Open or create a chart to use the genomic workbench. A dataset belongs to a chart, so
                there is nothing to import or attach without one.
              </p>
            )}
          </section>

          <section
            className="workspace gx-main"
            hidden={workspace !== 'Inheritance'}
            id="ws-panel-Inheritance"
            aria-label="Inheritance workspace"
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

      <InspectorColumn />
    </div>
  );
}
