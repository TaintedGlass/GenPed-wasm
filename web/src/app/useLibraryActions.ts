import { useRef, type Dispatch, type SetStateAction } from 'react';
import { PRESETS } from '../engine/presets';
import { defaultStorage } from '../utils/storage';
import { recordPersist, type PersistFailures } from '../utils/persist';
import { saveRefusalMessage, type SaveRefusal } from '../utils/savePrompt';
import {
  deleteFamilyFromStore,
  emptyFamilyStore,
  mergeFamilyStores,
  mergeSavedFamily,
  persistFamilyStore,
  pruneDeleted,
  readFamilyStoreFrom,
  type FamilyStore,
  type SavedFamily,
} from '../utils/families';
import type { FamilyTab } from '../utils/tabs';
import { chartStateOf, clone, type History, type Snapshot } from './history';
import { detachedAfterFamilyDelete, storeReadProtected } from './tabSync';
import type { Notice } from './notice';

interface Options {
  activeTab: FamilyTab | null;
  tabs: FamilyTab[];
  families: SavedFamily[];
  familyStore: FamilyStore;
  familyUnreadable: boolean;
  tabsRef: { current: FamilyTab[] };
  histories: { current: Map<string, History> };
  setTabsNow: (
    next: FamilyTab[] | ((current: FamilyTab[]) => FamilyTab[]),
    options?: { adopted?: boolean },
  ) => void;
  retitleHistory: (tabId: string, title: string) => void;
  releaseWorkbenchIfUnused: (
    workbenchId: string,
    next?: { tabs: FamilyTab[]; families: SavedFamily[] },
    justSaved?: SavedFamily | null,
    ignoringFamilyId?: string | null,
  ) => void;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
  setFamilyStore: Dispatch<SetStateAction<FamilyStore>>;
  setFamilyUnreadable: Dispatch<SetStateAction<boolean>>;
  setPersistFailures: Dispatch<SetStateAction<PersistFailures>>;
  setStorageNotice: Dispatch<SetStateAction<'hidden' | 'shown' | 'dismissed'>>;
}

/** The outcome of one save click (see `saveTabAsFamily`). */
export type SaveTabResult =
  | { kind: 'saved'; family: SavedFamily }
  | { kind: 'refused'; refusal: SaveRefusal };

/**
 * Writes to the saved-chart library: saving the open chart, and the library's
 * Rename, Delete and Pin.
 *
 * Every write persists first and adopts the change only once storage holds it,
 * so a refused write never leaves the rail claiming something that did not
 * happen.
 */
export function useLibraryActions({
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
}: Options) {
  const saveTabAsFamily = (tab: FamilyTab): SaveTabResult => {
    // The stored library could not be read: a save would merge with an empty
    // store and overwrite it. Refuse until the user resets or repairs it.
    if (familyUnreadable) return { kind: 'refused', refusal: 'unreadable' };
    const now = Date.now();
    const existing = tab.familyId
      ? families.find((family) => family.id === tab.familyId)
      : undefined;
    const family: SavedFamily = {
      id:
        existing?.id ??
        `fam-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      // The chart's name is what the user sees, so a renamed chart saves
      // under its new name instead of the one it was created with.
      name: tab.title.trim() || existing?.name || 'Untitled chart',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      // The tag names the case's inheritance headline, so a chart started from
      // a teaching case keeps that case's tag; a chart drawn from scratch has
      // nothing to claim yet.
      // The chart's workbench travels with it: reopening this family has to
      // find the calls that were imported for it, not another family's.
      workbenchId: tab.workbenchId,
      declaredMarkers: tab.declaredMarkers,
      weighByQuality: tab.weighByQuality,
      tag: existing?.tag ?? PRESETS.find((preset) => preset.id === tab.presetId)?.tag ?? 'CUSTOM',
      blurb: existing?.blurb ?? 'A chart you saved in this browser.',
      expectation:
        existing?.expectation ??
        'Saved in this browser. Open it to keep working, or right-click it for Rename, Pin or Delete.',
      sourcePresetId: tab.presetId,
      persons: clone(tab.persons),
      couples: [...tab.couples],
      config: { ...tab.config },
      focusedMode: tab.focusedMode,
      selectedId: tab.selectedId,
      overrides: { ...tab.overrides },
      pinned: existing?.pinned ?? false,
    };
    const next: FamilyStore = {
      version: 1,
      families: existing
        ? families.map((item) => (item.id === family.id ? family : item))
        : [...families, family],
      activeId: family.id,
      ...(familyStore.deleted ? { deleted: familyStore.deleted } : {}),
    };
    // Persist before claiming anything. The in-memory list is not a save: if
    // the browser refuses the write, the draft stays as it is (dirty, with its
    // edits) and the caller says it was not stored. Merge with the persisted
    // store first: another window may have saved or deleted a chart since this
    // window read it, and this save must not erase that.
    const storage = defaultStorage();
    // Re-read: another window may have written an unreadable store since boot.
    // An over-cap entry (`tooMany`) is protected the same way: the readable
    // store lacks it, and this save's merge + persist would erase it.
    const read = readFamilyStoreFrom(storage);
    if (storeReadProtected(read)) {
      setFamilyUnreadable(true);
      return { kind: 'refused', refusal: 'unreadable' };
    }
    // The merge is last-writer-wins and a tombstone wins a tie. This click is
    // a deliberate save, newer than any deletion, so it revives the family
    // rather than silently losing it. A save that still does not survive the
    // merge must not mark the tab saved.
    const { family: stored, merged } = mergeSavedFamily(
      next,
      read.status === 'ok' ? read.store : emptyFamilyStore(),
      family,
    );
    const persistMerged = (): boolean => {
      const persisted = persistFamilyStore(merged, storage);
      if (!persisted) {
        setPersistFailures((current) => recordPersist(current, 'families', false));
        setStorageNotice('shown');
      }
      return persisted;
    };
    if (!stored) {
      // The merge kept a tombstone for this chart: another window deleted it
      // after this one last read the library. Persist the merged view anyway -
      // it may carry that window's other changes - and report the deletion
      // instead of a storage failure the browser never raised.
      const persisted = persistMerged();
      setFamilyStore(merged);
      return { kind: 'refused', refusal: persisted ? 'deleted' : 'storage' };
    }
    if (!persistMerged()) {
      return { kind: 'refused', refusal: 'storage' };
    }
    setFamilyStore(merged);
    // The saved state becomes the tab's baseline, so the tab reads as clean.
    const baseline = { ...chartStateOf(tab), title: tab.title };
    // The history's present entry carries its own copy of the baseline;
    // leaving it stale would make an undo after a save report unsaved
    // changes (or hide real ones). Every entry carries the same baseline,
    // because an undo can land on any of them.
    const history = histories.current.get(tab.id);
    if (history) {
      // The save binds the tab to the stored family; undo/redo must keep that
      // identity or undoing a post-save edit would detach it into a draft.
      const withBaseline = (entry: Snapshot): Snapshot => ({
        ...entry,
        baseline,
        familyId: stored.id,
      });
      histories.current.set(tab.id, {
        ...history,
        past: history.past.map(withBaseline),
        present: withBaseline(history.present),
        future: history.future.map(withBaseline),
        lastKey: undefined,
        lastAt: undefined,
      });
    }
    setTabsNow((current) =>
      current.map((item) =>
        item.id === tab.id
          ? { ...item, familyId: stored.id, familyDeleted: false, baseline }
          : item,
      ),
    );
    return { kind: 'saved', family: stored };
  };

  const savingChartRef = useRef(false);
  const saveActiveTab = (): boolean => {
    if (!activeTab) return false;
    // A same-task double activation (programmatic or AT) would save twice from
    // the same pre-render families closure; block until this task yields.
    if (savingChartRef.current) return false;
    savingChartRef.current = true;
    queueMicrotask(() => {
      savingChartRef.current = false;
    });
    const result = saveTabAsFamily(activeTab);
    if (result.kind === 'refused') {
      setNotice({ text: saveRefusalMessage(result.refusal), kind: 'error' });
      return false;
    }
    setNotice({ text: `Saved “${result.family.name}” to charts.`, kind: 'ok' });
    return true;
  };

  const commitLibraryChange = (
    next: FamilyStore,
    successText: string,
    failureText: string,
  ): boolean => {
    if (familyUnreadable) {
      setNotice({ text: failureText, kind: 'error' });
      return false;
    }
    const storage = defaultStorage();
    const read = readFamilyStoreFrom(storage);
    // An over-cap entry (`tooMany`) is protected identically: merging with
    // the readable store and persisting would erase it.
    if (storeReadProtected(read)) {
      setFamilyUnreadable(true);
      setNotice({ text: failureText, kind: 'error' });
      return false;
    }
    const merged = mergeFamilyStores(
      next,
      read.status === 'ok' ? read.store : emptyFamilyStore(),
    );
    const pruned = pruneDeleted(merged);
    const persisted = persistFamilyStore(pruned, storage);
    setPersistFailures((current) => recordPersist(current, 'families', persisted));
    if (!persisted) {
      setStorageNotice((current) => (current === 'dismissed' ? current : 'shown'));
      setNotice({ text: failureText, kind: 'error' });
      return false;
    }
    setNotice({ text: successText, kind: 'ok' });
    setFamilyStore(pruned);
    return true;
  };

  /**
   * Rename a saved chart.
   *
   * Returns whether the rename was stored. A refused write leaves both the
   * library and the open tab untouched, and the caller keeps the dialog open
   * so the typed name is not lost to a retry.
   */
  const renameFamily = (family: SavedFamily, name: string): boolean => {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const now = Date.now();
    const next: FamilyStore = {
      ...familyStore,
      families: families.map((item) =>
        // The timestamp is the merge order across windows: without it a
        // rename in one window ties with the stale copy in another and
        // could be lost.
        item.id === family.id ? { ...item, name: trimmed, updatedAt: now } : item,
      ),
    };
    if (
      !commitLibraryChange(
        next,
        `Renamed “${family.name}” to “${trimmed}”.`,
        `This browser refused the rename, so “${family.name}” keeps its old name. Free up space or allow site data, then try again.`,
      )
    ) {
      return false;
    }
    // The open tab takes the new name too, and counts it as saved: the
    // library entry it belongs to has already been renamed. Only on success —
    // a refused write leaves the tab's title and baseline as they were.
    // Its undo entries carry the old title as well, so rewrite them: the next
    // Ctrl+Z must not revert the rename on screen while familyId still points
    // at the renamed family (and the next save write the old name back).
    for (const tab of tabsRef.current) {
      if (tab.familyId === family.id) retitleHistory(tab.id, trimmed);
    }
    setTabsNow((current) =>
      current.map((tab) =>
        tab.familyId === family.id
          ? { ...tab, title: trimmed, baseline: { ...tab.baseline, title: trimmed } }
          : tab,
      ),
    );
    return true;
  };

  const deleteFamily = (family: SavedFamily): boolean => {
    // A tombstone, not just a removal: another window still holding the old
    // array would otherwise merge it back on its next write.
    const next = deleteFamilyFromStore(familyStore, family.id);
    if (
      !commitLibraryChange(
        next,
        `Deleted “${family.name}”. Any open tab of it is now unsaved.`,
        `This browser refused the deletion, so “${family.name}” is still in saved charts. Free up space or allow site data, then try again.`,
      )
    ) {
      return false;
    }
    // The workbench release runs only once the deletion is stored: a
    // refused write leaves the chart (and its lease) exactly as it was.
    releaseWorkbenchIfUnused(
      family.workbenchId,
      {
        tabs,
        families: families.filter((item) => item.id !== family.id),
      },
      null,
      // The persisted store still lists this family until the state change
      // above is written; it must not veto its own deletion.
      family.id,
    );
    // A tab bound to a deleted chart becomes a draft rather than vanishing.
    // `familyDeleted` keeps it dirty: without it the tab read clean and its
    // next close dropped the only copy without a prompt.
    setTabsNow((current) =>
      current.map((tab) => detachedAfterFamilyDelete(tab, family.id)),
    );
    return true;
  };

  const togglePin = (family: SavedFamily) => {
    const now = Date.now();
    const next: FamilyStore = {
      ...familyStore,
      families: families.map((item) =>
        item.id === family.id
          ? { ...item, pinned: !item.pinned, updatedAt: now }
          : item,
      ),
    };
    commitLibraryChange(
      next,
      family.pinned
        ? `Unpinned “${family.name}”.`
        : `Pinned “${family.name}” to the top.`,
      `This browser refused the change, so “${family.name}” ${family.pinned ? 'stays pinned' : 'is not pinned'}. Free up space or allow site data, then try again.`,
    );
  };
  return {
    saveTabAsFamily,
    saveActiveTab,
    commitLibraryChange,
    renameFamily,
    deleteFamily,
    togglePin,
  };
}
