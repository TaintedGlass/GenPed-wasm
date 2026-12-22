import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { reconcileTabsWithFamilies, type FamilyTab } from '../utils/tabs';
import type { FamilyStore, SavedFamily } from '../utils/families';
import type { Notice } from './notice';

interface Options {
  familyStore: FamilyStore;
  familyUnreadable: boolean;
  families: SavedFamily[];
  tabsRef: { current: FamilyTab[] };
  setTabsNow: (
    next: FamilyTab[] | ((current: FamilyTab[]) => FamilyTab[]),
    options?: { adopted?: boolean },
  ) => void;
  retitleHistory: (tabId: string, title: string) => void;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
}

/**
 * Mirror library changes into the open tab strip: a rename adopted into a
 * clean tab, or a deleted family detached into an unsaved draft.
 */
export function useFamilyTabReconcile({
  familyStore,
  familyUnreadable,
  families,
  tabsRef,
  setTabsNow,
  retitleHistory,
  setNotice,
}: Options) {
  const latest = useRef({ families, tabsRef, setTabsNow, retitleHistory, setNotice });
  latest.current = { families, tabsRef, setTabsNow, retitleHistory, setNotice };

  // A rename in another window arrives through the merged family store. The
  // open tab still carries the old title, and its next save would write that
  // stale title back with a fresh updatedAt. Clean tabs adopt the library name.
  useEffect(() => {
    // A library that could not be read is not an empty one: detaching every
    // tab from it would drop their saved identity for a store that is
    // probably still there.
    if (familyUnreadable) return;
    const { families, tabsRef, setTabsNow, retitleHistory, setNotice } = latest.current;
    const before = tabsRef.current;
    const next = reconcileTabsWithFamilies(before, families);
    if (next === before) return;
    // S3-1: this only mirrors storage state (a rename adopted into a clean
    // tab, or a deleted family detached) — it is not a local chart edit, so
    // it must not disarm a merge suppression armed by the tabs listener.
    // Declared `adopted`; the next genuine edit self-heals the persist.
    setTabsNow(next, { adopted: true });
    // The tab's undo entries carry the old title too: without this the next
    // Ctrl+Z restores it while the tab stays bound to the renamed family.
    for (const tab of next) {
      const previous = before.find((item) => item.id === tab.id);
      if (previous && previous.title !== tab.title) retitleHistory(tab.id, tab.title);
    }
    // The tab stays open as an unsaved copy; say so once, because its next
    // close now asks first instead of dropping the chart silently.
    const wasBound = new Map(before.map((tab) => [tab.id, tab.familyDeleted === true]));
    const detached = next.filter((tab) => tab.familyDeleted && !wasBound.get(tab.id));
    if (detached.length) {
      const names = detached.map((tab) => `“${tab.title}”`).join(', ');
      setNotice({
        text: `${names} ${detached.length === 1 ? 'was' : 'were'} deleted in another window. ${
          detached.length === 1 ? 'It is' : 'They are'
        } still open as unsaved ${detached.length === 1 ? 'copy' : 'copies'}; save again to keep ${
          detached.length === 1 ? 'it' : 'them'
        }.`,
        kind: 'ok',
      });
    }
  }, [familyStore, familyUnreadable]);
}
