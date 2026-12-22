import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  bootFamilyStore,
  createHolderCache,
  emptyFamilyStore,
  familyStorageEventAction,
  mergeFamilyStores,
  persistFamilyStore,
  pruneDeleted,
  readFamilyHolders,
  readFamilyStore,
  readFamilyStoreFrom,
  type FamilyStore,
} from '../utils/families';
import { defaultStorage } from '../utils/storage';
import { storeReadProtected } from './tabSync';

interface Options {
  /** The family the open tab claims, kept active in the merged store. */
  activeTabFamilyId: string | null;
  /** Whether the stored tab strip is unreadable, for the banner sentence. */
  tabsUnreadable: boolean;
  /** Record whether the last library write landed. */
  onPersist: (stored: boolean) => void;
  /** Show the "changes may not survive a reload" banner. */
  onStorageRefused: () => void;
}

/**
 * The saved-chart library as this window knows it.
 *
 * Storage is shared by every window, so this store is never written whole:
 * every write merges with the persisted copy first (another window may have
 * added, renamed or deleted a family since this window read it), and an
 * unreadable stored library is left untouched until the user resets it.
 */
export function useFamilyLibrary({
  activeTabFamilyId,
  tabsUnreadable,
  onPersist,
  onStorageRefused,
}: Options) {
  /**
   * The library as this window knows it, plus the tombstones of deletions.
   *
   * It is not written to storage directly: every write merges with the
   * persisted store first, because another window may have added, renamed or
   * deleted a family since this window read it. Whole-array
   * last-writer-wins would erase that other window's work.
   */
  const [familyBoot] = useState(() => bootFamilyStore(readFamilyStoreFrom(defaultStorage())));
  const [familyStore, setFamilyStore] = useState<FamilyStore>(familyBoot.store);
  /**
   * Stored library data exists that this build could not read (damaged JSON,
   * or a store a newer build wrote). The app keeps it untouched: no write-back,
   * no tab reconciliation, and saves are refused until the user resets it.
   */
  const [familyUnreadable, setFamilyUnreadable] = useState(familyBoot.unreadable || familyBoot.tooMany);
  const families = familyStore.families;
  /** What the unreadable-storage banner says, or null when there is nothing to say. */
  const unreadableStoreText = familyUnreadable
    ? tabsUnreadable
      ? 'Saved charts and open tabs in this browser could not be read (they may be damaged or from a newer version). Nothing has been overwritten. Resetting starts a fresh library; charts on screen stay open as unsaved copies.'
      : 'Saved charts in this browser could not be read (they may be damaged or from a newer version). Nothing has been overwritten, and saving is paused. Resetting starts a fresh library; open charts stay open as unsaved copies.'
    : tabsUnreadable
      ? 'Open tabs in this browser could not be read (they may be damaged or from a newer version). Nothing has been overwritten, and tabs are not being saved. Resetting starts from the chart on screen.'
      : null;
  /**
   * The latest library list, for callbacks that outlive their render.
   *
   * A release re-checks its holders after `await store.ready()`, by which time
   * a save or a cross-window merge may have changed the library. Planning with
   * the families of the render that started the release would detach a
   * workbench that a newly saved family now uses.
   */
  const familiesRef = useRef(families);
  // Written after commit, never during render: a render can be discarded, and
  // the ref must not keep a library that was never shown.
  useLayoutEffect(() => {
    familiesRef.current = families;
  }, [families]);
  /**
   * The persisted library's workbench holders, for lease renewal.
   *
   * Renewal runs on every tab change (each pointer move of a drag), and
   * `readFamilyStore` normalises every family. The cache is
   * invalidated when this window's library changes or another window writes,
   * so a drag re-reads nothing.
   */
  const familyHolders = useMemo(
    () => createHolderCache(() => readFamilyHolders(defaultStorage())),
    [],
  );
  useEffect(() => {
    familyHolders.invalidate();
  }, [familyStore, familyHolders]);
  /**
   * Sync the library with other windows.
   *
   * A `storage` event fires only in the windows that did not write, which is
   * exactly the stale ones. Merging by id/updatedAt (and honouring tombstones)
   * pulls in their additions, renames and deletions without dropping this
   * window's unsaved-in-memory changes.
   */
  useEffect(() => {
    const storage = defaultStorage();
    const onStorage = (event: StorageEvent) => {
      // `storage` fires for sessionStorage too. A sessionStorage.clear() from
      // another context would otherwise wipe the saved library and write an
      // empty store back.
      const action = familyStorageEventAction(event, storage);
      if (action === 'ignore') return;
      familyHolders.invalidate();
      if (action === 'clear') {
        // The whole origin's localStorage was cleared elsewhere.
        setFamilyStore(emptyFamilyStore());
        // Nothing unreadable is left to protect.
        setFamilyUnreadable(false);
        return;
      }
      const read = readFamilyStore(event.newValue);
      // A value this build cannot read (a newer version, damaged data), or one
      // holding an over-cap chart it dropped (`tooMany`), is not an empty
      // library: keep what this window has and leave storage alone.
      if (storeReadProtected(read)) {
        setFamilyUnreadable(true);
        return;
      }
      setFamilyUnreadable(false);
      setFamilyStore((current) =>
        mergeFamilyStores(current, read.status === 'ok' ? read.store : emptyFamilyStore()),
      );
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  // The store always mirrors the state above. Writing it from each action
  // instead let a fast second action persist the previous array, which is how
  // a pin could vanish from storage while the rail still showed it. The write
  // is a merge with storage, never this window's array alone: a stale window
  // must not erase another window's family or resurrect a deleted one.
  const persistenceLatest = useRef({ activeTabFamilyId, onPersist, onStorageRefused });
  persistenceLatest.current = { activeTabFamilyId, onPersist, onStorageRefused };
  useEffect(() => {
    // Storage holds a library this build cannot read: writing the in-memory
    // one back would destroy it. Only the explicit reset clears this flag.
    if (familyUnreadable) return;
    const storage = defaultStorage();
    const { activeTabFamilyId, onPersist, onStorageRefused } = persistenceLatest.current;
    // Re-read here, not just at boot: another window may have written an
    // unreadable store since. Discovering it now stops this write too.
    const read = readFamilyStoreFrom(storage);
    // `tooMany` protects too: the readable store has the over-cap entry
    // dropped, and merging + persisting over it would erase that chart.
    if (storeReadProtected(read)) {
      setFamilyUnreadable(true);
      return;
    }
    const persisted = read.status === 'ok' ? read.store : emptyFamilyStore();
    const merged = mergeFamilyStores(familyStore, persisted);
    const activeId =
      activeTabFamilyId && merged.families.some((family) => family.id === activeTabFamilyId)
        ? activeTabFamilyId
        : merged.activeId;
    // Tombstones are pruned only here, on the write path: the merge keeps every
    // one it is given, but a deletion no window can still remember does not
    // need to be re-serialised forever. See TOMBSTONE_TTL_MS for the tradeoff.
    const pruned = pruneDeleted(merged);
    const stored = persistFamilyStore({ ...pruned, activeId }, storage);
    onPersist(stored);
    if (!stored) {
      onStorageRefused();
    }
    // Only adopt the pruned copy once it is what storage holds: after a refused
    // write the persisted tombstones are still there, and dropping them in
    // memory would merge them back on the next pass, forever.
    if (stored) {
      if (pruned !== familyStore) setFamilyStore(pruned);
    } else if (merged !== familyStore) {
      setFamilyStore(merged);
    }
    // `activeTabFamilyId` is read for its familyId only, to keep that family
    // active in the merged store. Depending on it would re-run this whole
    // read-merge-write on every tab switch and selection change; the stored
    // active id is a convenience pointer, and the next real library change
    // writes it.
  }, [familyStore, familyUnreadable]);

  return {
    familyStore,
    setFamilyStore,
    families,
    familiesRef,
    familyUnreadable,
    setFamilyUnreadable,
    familyHolders,
    unreadableStoreText,
  };
}
