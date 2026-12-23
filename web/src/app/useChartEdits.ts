import { at } from '../utils/at';
import { droppedWorkbenches } from '../utils/workbench';
import { restoredFamilyId, type SavedFamily } from '../utils/families';
import type { ChartState, FamilyTab } from '../utils/tabs';
import type { Rect } from '../engine/layout';
import type { DeclaredMarker } from '../genomics/declaredEvidence';
import { snapshotOf, type History, type Snapshot } from './history';

interface Options {
  activeTabId: string | null;
  tabsRef: { current: FamilyTab[] };
  setTabs: (next: FamilyTab[]) => void;
  setTabsNow: (
    next: FamilyTab[] | ((current: FamilyTab[]) => FamilyTab[]),
    options?: { adopted?: boolean },
  ) => void;
  /** Ends any merge write-back suppression (a genuine local edit). */
  markLocalEdit: () => void;
  histories: { current: Map<string, History> };
  pushHistory: (tab: FamilyTab, next: Snapshot, key?: string) => string[];
  families: SavedFamily[];
  releaseWorkbenchIfUnused: (
    workbenchId: string,
    next?: { tabs: FamilyTab[]; families: SavedFamily[] },
    justSaved?: SavedFamily | null,
    ignoringFamilyId?: string | null,
  ) => void;
  /** Set when undo/redo restored a sheet: the auto-fit must skip this render. */
  suppressSheetFit: { current: boolean };
}

/** Tab-level fields a patch may set: the chart, its name, and its workbench. */
export type TabPatch = Partial<ChartState> & {
  title?: string;
  sheet?: Rect | null;
  declaredMarkers?: DeclaredMarker[];
  weighByQuality?: boolean;
  familyId?: string | null;
};

/**
 * Chart mutations and the undo/redo stack that records them.
 *
 * Every chart mutation goes through `commitChart`: people, partner links,
 * child creation, the sliders, model focus, node positions and the chart
 * name. Consecutive changes with the same key coalesce, so one drag or one
 * slider pull is a single undo step rather than a hundred.
 */
export function useChartEdits({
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
}: Options) {
  const patchTab = (tabId: string, patch: TabPatch) => {
    setTabsNow((current) => current.map((tab) => (tab.id === tabId ? { ...tab, ...patch } : tab)));
  };

  const applySnapshot = (tabId: string, snapshot: Snapshot) => {
    // The snapshot is a whole view, sheet included: undoing a deliberate
    // grow keeps the smaller paper, so the auto-fit skips this render. A null
    // sheet was never fitted (e.g. a preset loaded before the people arrived),
    // so let the auto-fit give the restored cast its real paper.
    suppressSheetFit.current = snapshot.sheet !== null;
    setTabsNow((current) =>
      current.map((tab) => {
        if (tab.id !== tabId) return tab;
        // Selection is not an edit, so it is not part of what undo restores:
        // keep the current person when they still exist in the restored chart.
        const keep =
          tab.selectedId && snapshot.persons.some((person) => person.id === tab.selectedId)
            ? tab.selectedId
            : snapshot.selectedId;
        // The family may have been deleted while this entry waited in the
        // undo stack: a dead id would make the tab claim it is saved.
        return {
          ...tab,
          ...snapshot,
          familyId: restoredFamilyId(snapshot.familyId, families),
          selectedId: keep,
        };
      }),
    );
  };

  const releaseHistoryDrops = (dropped: string[], tabsNow: FamilyTab[]) => {
    for (const workbenchId of dropped) {
      releaseWorkbenchIfUnused(workbenchId, { tabs: tabsNow, families });
    }
  };

  const commitChart = (
    patch: TabPatch,
    options: { key?: string } = {},
  ) => {
    if (!activeTabId) return;
    // The base comes from the ref, not this render. A debounced note commit can
    // run 250 ms after an undo; rebuilding from the render closure would put
    // the pre-undo chart back and push a bogus history entry.
    const base = tabsRef.current.find((tab) => tab.id === activeTabId);
    if (!base) return;
    const nextTab: FamilyTab = { ...base, ...patch };
    const dropped = pushHistory(base, snapshotOf(nextTab), options.key);
    // The unload flush may run before React renders this update, and a state
    // updater would not have run yet: compute the next array now, keep the ref
    // current, and hand React the value.
    const nextTabs = tabsRef.current.map((tab) => (tab.id === activeTabId ? nextTab : tab));
    tabsRef.current = nextTabs;
    setTabs(nextTabs);
    // A commit is a local edit: it ends any merge write-back suppression
    // (FIX-C 2), so this window's strip persists again from here on.
    markLocalEdit();
    releaseHistoryDrops(dropped, nextTabs);
  };

  const undo = () => {
    if (!activeTabId) return;
    const current = histories.current.get(activeTabId);
    if (!current?.past.length) return;
    const before = [...histories.current.values()];
    const previous = at(current.past, current.past.length - 1);
    histories.current.set(activeTabId, {
      past: current.past.slice(0, -1),
      present: previous,
      future: [current.present, ...current.future].slice(0, 80),
      lastKey: undefined,
      lastAt: undefined,
    });
    applySnapshot(activeTabId, previous);
    releaseHistoryDrops(droppedWorkbenches(before, histories.current.values()), tabsRef.current);
  };

  const redo = () => {
    if (!activeTabId) return;
    const current = histories.current.get(activeTabId);
    if (!current?.future.length) return;
    const before = [...histories.current.values()];
    const next = at(current.future, 0);
    const rest = current.future.slice(1);
    histories.current.set(activeTabId, {
      past: [...current.past, current.present].slice(-80),
      present: next,
      future: rest,
      lastKey: undefined,
      lastAt: undefined,
    });
    applySnapshot(activeTabId, next);
    releaseHistoryDrops(droppedWorkbenches(before, histories.current.values()), tabsRef.current);
  };
  return { patchTab, applySnapshot, releaseHistoryDrops, commitChart, undo, redo };
}
