import type { Dispatch, SetStateAction } from 'react';
import { FAMILY_STORE_KEY } from '../utils/families';
import { defaultStorage } from '../utils/storage';
import { TABS_STORE_KEY, type FamilyTab } from '../utils/tabs';
import type { Notice } from './notice';

interface Options {
  familyUnreadable: boolean;
  setFamilyUnreadable: (value: boolean) => void;
  tabsUnreadable: boolean;
  setTabsUnreadable: (value: boolean) => void;
  setTabsNow: (next: FamilyTab[] | ((current: FamilyTab[]) => FamilyTab[])) => void;
  lastStorageRaw: { current: string | null };
  setNotice: Dispatch<SetStateAction<Notice | null>>;
}

/**
 * Explicitly discard a stored library or tab list this build cannot read.
 *
 * Nothing is overwritten before this click: the unreadable value may be the
 * only copy of the user's charts. Removing the key lets the normal persist
 * effects write the current in-memory state instead.
 */
export function useStorageReset({
  familyUnreadable,
  setFamilyUnreadable,
  tabsUnreadable,
  setTabsUnreadable,
  setTabsNow,
  lastStorageRaw,
  setNotice,
}: Options) {
  const resetUnreadableStores = () => {
    const storage = defaultStorage();
    let refused = false;
    // No storage is a refusal, not a success: `storage?.removeItem` would
    // remove nothing, throw nothing, and the guards below would then be
    // cleared (and open tabs detached) although the unreadable value is
    // still there.
    const remove = (key: string): boolean => {
      if (!storage) {
        refused = true;
        return false;
      }
      try {
        storage.removeItem(key);
        return true;
      } catch {
        refused = true;
        return false;
      }
    };
    if (familyUnreadable && remove(FAMILY_STORE_KEY)) {
      // The library is being discarded: open charts keep their content but
      // stop claiming a saved entry, and stay "dirty" so closing asks first.
      // The explicit discard is a local edit: `setTabsNow` ends any merge
      // suppression by content (`familyId`/`familyDeleted` change).
      setTabsNow((current) =>
        current.map((tab) =>
          tab.familyId ? { ...tab, familyId: null, familyDeleted: true } : tab,
        ),
      );
      setFamilyUnreadable(false);
    }
    if (tabsUnreadable && remove(TABS_STORE_KEY)) {
      lastStorageRaw.current = null;
      setTabsUnreadable(false);
    }
    if (refused) {
      setNotice({
        text: 'This browser refused to clear the stored data. Allow site data, then try again.',
        kind: 'error',
      });
    }
  };

  return { resetUnreadableStores };
}
