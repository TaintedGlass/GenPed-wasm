import type { Dispatch, SetStateAction } from 'react';
import type { Preset } from '../engine/presets';
import { at } from '../utils/at';
import { closeTabWorkbenches } from '../utils/workbench';
import { isTabDirty, makeTab, newTabId, type ChartState, type FamilyTab } from '../utils/tabs';
import type { SavedFamily } from '../utils/families';
import { clone, snapshotOf, type History } from './history';
import type { Notice } from './notice';

interface Options {
  activeTab: FamilyTab | null;
  tabs: FamilyTab[];
  tabsRef: { current: FamilyTab[] };
  activeTabIdRef: { current: string | null };
  closedTabIds: { current: ReadonlySet<string> };
  histories: { current: Map<string, History> };
  setTabsNow: (
    next: FamilyTab[] | ((current: FamilyTab[]) => FamilyTab[]),
    options?: { adopted?: boolean },
  ) => void;
  updateActiveTabId: (next: string | null | ((current: string | null) => string | null)) => void;
  pushHistory: (tab: FamilyTab, next: ReturnType<typeof snapshotOf>, key?: string) => string[];
  releaseHistoryDrops: (dropped: string[], tabsNow: FamilyTab[]) => void;
  releaseWorkbenchIfUnused: (
    workbenchId: string,
    next?: { tabs: FamilyTab[]; families: SavedFamily[] },
    justSaved?: SavedFamily | null,
    ignoringFamilyId?: string | null,
  ) => void;
  families: SavedFamily[];
  resetChartLocalIds: () => void;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
  setPendingAction: Dispatch<SetStateAction<{
    label: string;
    tabId: string;
    run: (justSaved?: SavedFamily | null) => void;
  } | null>>;
  setSavePromptError: Dispatch<SetStateAction<string | null>>;
}

/**
 * Opening, closing and switching charts: a new tab, the unsaved-edits guard,
 * a teaching preset and a saved family.
 */
export function useTabActions({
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
  resetChartLocalIds,
  setNotice,
  setPendingAction,
  setSavePromptError,
}: Options) {
  const newTab = (state: ChartState, title: string, presetId: string | null = null) => {
    const tab = makeTab(state, { title, presetId });
    setTabsNow((current) => [...current, tab]);
    updateActiveTabId(tab.id);
    resetChartLocalIds();
    return tab;
  };

  /**
   * Ask before losing edits.
   *
   * A chart with unsaved edits cannot be replaced, closed or overwritten
   * without the user saying what should happen to them.
   */
  const guardEdits = (label: string, run: (justSaved?: SavedFamily | null) => void) => {
    // Read the refs, not this render: an import reads its file first and asks
    // afterwards, so by call time the open chart may not be the one this
    // closure was created with.
    const tab = tabsRef.current.find((item) => item.id === activeTabIdRef.current) ?? null;
    if (!tab || !isTabDirty(tab)) {
      run();
      return;
    }
    setSavePromptError(null);
    setPendingAction({ label, tabId: tab.id, run });
  };

  /**
   * What a save click did.
   *
   * A refused save is not always the browser's refusal: the merge can drop the
   * family because another window deleted it. The caller shows a different
   * sentence for each, so the user is not told to free space for a deletion.
   */


  const closeTab = (tabId: string) => {
    const tab = tabs.find((item) => item.id === tabId);
    if (!tab) return;
    const drop = (justSaved: SavedFamily | null = null) => {
      const remainingTabs = tabsRef.current.filter((item) => item.id !== tabId);
      // A stale write from another window may still list this tab; remember
      // the close until storage agrees, or it comes back.
      closedTabIds.current = new Set([...closedTabIds.current, tabId]);
      // Every workbench the closing tab's undo history could restore is a
      // holder too: deleting the history below would leave it attached.
      const workbenches = closeTabWorkbenches(tab.workbenchId, histories.current.get(tabId));
      setTabsNow(remainingTabs);
      // The closed tab's history goes first: an undo entry that can never be
      // shown again must not keep its workbench from being released.
      histories.current.delete(tabId);
      for (const workbenchId of workbenches) {
        releaseWorkbenchIfUnused(
          workbenchId,
          { tabs: remainingTabs, families },
          justSaved,
        );
      }
      updateActiveTabId((currentId) => {
        if (currentId !== tabId) return currentId;
        return remainingTabs.length ? at(remainingTabs, remainingTabs.length - 1).id : null;
      });
      resetChartLocalIds();
    };
    if (isTabDirty(tab)) {
      setSavePromptError(null);
      setPendingAction({ label: `Close “${tab.title}”`, tabId, run: drop });
      return;
    }
    drop();
  };

  const selectTab = (tabId: string) => {
    updateActiveTabId(tabId);
    // A link source id is chart-local; carrying it across a tab switch could
    // silently connect an unrelated person who happens to share the id.
    resetChartLocalIds();
  };

  /**
   * Open a teaching preset.
   *
   * A preset is a template, so it never writes to the library. If the preset
   * is already open it is focused rather than opened twice, and an empty
   * chart takes the preset's model in place, which is the seamless case.
   */
  const openPreset = (preset: Preset) => {
    const alreadyOpen = tabs.find((tab) => tab.presetId === preset.id);
    if (alreadyOpen) {
      selectTab(alreadyOpen.id);
      setNotice({ text: `“${preset.name}” is already open.`, kind: 'ok' });
      return;
    }
    guardEdits(`Open “${preset.name}”`, (justSaved) => {
      const state: ChartState = {
        persons: clone(preset.persons),
        couples: [],
        config: { ...preset.config },
        focusedMode: preset.focusMode,
        overrides: {},
        selectedId: preset.probandId,
        notes: '',
        // Evidence declarations belong to the pedigree being replaced. The
        // preset's person ids are a different family, so keeping them would
        // apply the old markers to the new chart.
        declaredMarkers: [],
        weighByQuality: false,
      };
      // An unedited chart simply takes the preset's model: nothing is lost and
      // nothing is asked. Choosing a preset is not an edit, so the chart reads
      // clean afterwards and the next preset swaps in just as easily. This is
      // what lets the user skim the teaching cases without filling the screen
      // with tabs or the library with copies.
      if (activeTab) {
        const nextTab: FamilyTab = {
          ...activeTab,
          ...state,
          presetId: preset.id,
          title: preset.name,
          // A preset is a fresh template: the previous chart's paper size
          // would leave it drawn small in a corner of an oversized sheet. It
          // is fitted to the new cast by the layout effect.
          sheet: null,
          // A preset is not the saved family that tab was showing: keeping
          // its identity would make the next Save overwrite that family and
          // the genomic workbench would still point at its data. `familyDeleted`
          // is cleared with it: a tab detached by a deletion would otherwise
          // stay permanently "unsaved" (and warn on unload) after a preset swap.
          familyId: null,
          familyDeleted: false,
          workbenchId: newTabId(),
          baseline: { ...state, title: preset.name },
        };
        const dropped = pushHistory(activeTab, snapshotOf(nextTab), `preset:${preset.id}`);
        const nextTabs = tabsRef.current.map((tab) =>
          tab.id === activeTab.id ? nextTab : tab,
        );
        setTabsNow(nextTabs);
        releaseHistoryDrops(dropped, nextTabs);
        releaseWorkbenchIfUnused(activeTab.workbenchId, { tabs: nextTabs, families }, justSaved);
        // The chart was replaced under the same tab id, so `selectTab`'s reset
        // never runs: link source/target and the partner choice are local to
        // the old cast, and presets reuse ids like p1 - a stale link source
        // would connect an unrelated person on the next canvas click.
        resetChartLocalIds();
        setNotice({ text: `Loaded “${preset.name}”`, kind: 'ok' });
        return;
      }
      newTab(state, preset.name, preset.id);
      setNotice({ text: `Opened “${preset.name}” in a new tab.`, kind: 'ok' });
    });
  };

  const openSavedFamily = (family: SavedFamily) => {
    // A chart that is already open is focused, not opened again, so clicking
    // it repeatedly cannot fill the tab strip with copies of one chart.
    const alreadyOpen = tabs.find((tab) => tab.familyId === family.id);
    if (alreadyOpen) {
      selectTab(alreadyOpen.id);
      setNotice({ text: `“${family.name}” is already open.`, kind: 'ok' });
      return;
    }
    guardEdits(`Open “${family.name}”`, () => {
      const state: ChartState = {
        persons: clone(family.persons),
        couples: [...family.couples],
        config: { ...family.config },
        focusedMode: family.focusedMode,
        overrides: { ...family.overrides },
        selectedId: family.selectedId,
        notes: family.notes ?? '',
      };
      const tab = makeTab(state, {
        title: family.name,
        familyId: family.id,
        workbenchId: family.workbenchId || null,
        declaredMarkers: family.declaredMarkers,
        weighByQuality: family.weighByQuality,
      });
      setTabsNow((current) => [...current, tab]);
      updateActiveTabId(tab.id);
      resetChartLocalIds();
    });
  };

  /**
   * Persist one library change and only then adopt it.
   *
   * Rename, pin and delete used to update state and toast success at once;
   * the write landed later in the persist effect, so a quota refusal left a
   * lying “Deleted” beside the storage banner. Like `saveTabAsFamily`, the
   * change is merged with storage and written here, synchronously, and the
   * caller is told whether it landed: success toasts only on success, and a
   * refusal shows the failure sentence instead.
   */
  return { newTab, guardEdits, closeTab, selectTab, openPreset, openSavedFamily };
}
