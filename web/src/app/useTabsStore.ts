import { useEffect, useRef, useState } from 'react';
import {
  activeTabAfterMerge,
  nextSyncedTabIds,
  shouldArmMergeSuppression,
  storeReadProtected,
  tabsMergeWriteBackSuppressed,
  tabsWriteEndsSuppression,
} from './tabSync';
import { defaultStorage } from '../utils/storage';
import { PRESETS, presetChartState } from '../engine/presets';
import { clampConfig } from '../engine/genetics';
import { coupleKey } from '../engine/relationships';
import { decodeChartShare, readCasePresetId } from '../utils/shareUrl';
import {
  bootTabs,
  loadActiveTabId,
  makeTab,
  mergeTabsForPersistIfChanged,
  mergeTabsFromStorage,
  persistActiveTabId,
  persistTabsRaw,
  readTabsCached,
  readTabsFrom,
  resolveActiveTabId,
  tabsStorageEventAction,
  tabsToWrite,
  TABS_STORE_KEY,
  type ChartState,
  type FamilyTab,
  type TabsRead,
  type TabsReadCache,
} from '../utils/tabs';

interface Options {
  /** Drop undo history for tabs a merge closed (see `useHistoryStore`). */
  pruneClosedHistories: (openTabs: FamilyTab[]) => void;
  /** Record whether the last tabs write landed (`recordPersist`). */
  onPersist: (stored: boolean) => void;
  /** Show the "changes may not survive a reload" banner. */
  onStorageRefused: () => void;
  /** Drop chart-local ids (link source/target, partner choice) on a merge-driven tab change. */
  onChartLocalReset: () => void;
}

/**
 * The open-tab strip: boot from storage, every write path, and the
 * cross-window merge.
 *
 * Storage is the shared document and this hook is its only writer. It owns
 * the refs that must move with the state in the same call (`tabsRef`,
 * `activeTabIdRef`, the merge write-back marker) so an unload flush never
 * reads a render behind.
 */
export function useTabsStore({
  pruneClosedHistories,
  onPersist,
  onStorageRefused,
  onChartLocalReset,
}: Options) {
  // --- Open tabs ------------------------------------------------------------
  // Storage is read once at boot. An unreadable value starts a fresh chart but
  // is never written over: the flag below keeps the autosave away from it
  // until the user explicitly resets it.
  const [tabsBoot] = useState(() => {
    const storage = defaultStorage();
    let raw: string | null = null;
    try {
      raw = storage?.getItem(TABS_STORE_KEY) ?? null;
    } catch {
      // The read below reports the unreadable store; there is no raw to keep.
      raw = null;
    }
    const read = readTabsFrom(storage);
    const booted = bootTabs(read);
    let tabs = booted.tabs;
    let initialActiveTabId: string | null = null;
    if (typeof window !== 'undefined') {
      const caseId = readCasePresetId(window.location.search);
      const preset = caseId ? PRESETS.find((entry) => entry.id === caseId) : undefined;
      if (preset) {
        const existing = tabs.find((tab) => tab.presetId === preset.id);
        if (existing) {
          initialActiveTabId = existing.id;
        } else {
          const tab = makeTab(presetChartState(preset), {
            title: preset.name,
            presetId: preset.id,
          });
          // A stored strip keeps its tabs; a fresh/empty boot adopts the case as
          // its one tab instead of leaving an Untitled chart beside it.
          tabs = read.status !== 'ok' || read.tabs.length === 0 ? [tab] : [...tabs, tab];
          initialActiveTabId = tab.id;
        }
      }
    }
    return {
      tabs,
      unreadable: booted.unreadable,
      tooMany: booted.tooMany,
      initialActiveTabId,
      // The ids storage actually held at boot, in strip order. A fresh chart
      // started over an absent (or unreadable) store was never synced, so the
      // write path knows it may publish it.
      syncedIds: new Set(
        read.status === 'ok' ? read.tabs.map((tab) => tab.id) : [],
      ) as ReadonlySet<string>,
      // The exact value those ids came from: the first persist can then tell
      // "nothing changed in storage" from "another window wrote since boot".
      raw,
    };
  });
  const [tabs, setTabs] = useState<FamilyTab[]>(tabsBoot.tabs);
  /** Stored tabs exist that this build could not read: do not save over them. */
  const [tabsUnreadable, setTabsUnreadable] = useState(tabsBoot.unreadable || tabsBoot.tooMany);
  /**
   * The tab ids that were in this window's strip at the last sync, in strip
   * order (a Set iterates in insertion order). The write path uses it to tell
   * "closed elsewhere" from "opened here since the last write", and a reorder
   * from a stale layout. Updated after a successful persist, after adopting a
   * storage event, and at boot.
   */
  const syncedTabIds = useRef<ReadonlySet<string>>(tabsBoot.syncedIds);
  /** Locally closed ids, kept until storage no longer lists them. */
  const closedTabIds = useRef<ReadonlySet<string>>(new Set());
  /**
   * The last tabs value this window read or wrote, with its parsed strip.
   * `persistTabsNow` re-reads the whole store on every flush just to merge;
   * when storage still holds exactly this string, the parse is skipped.
   */
  const tabsReadCache = useRef<TabsReadCache | null>(null);
  /**
   * The exact tabs raw value storage held when this window last read or wrote
   * it. A persist whose fresh read still matches has no remote change to
   * merge against: the stored strip is this window's own older value, and
   * letting it win over a clean local tab would revert a preset loaded in
   * place or a chart just saved. Updated after a successful write and when the
   * storage listener adopts a remote value; never when a write is refused.
   */
  const lastStorageRaw = useRef<string | null>(tabsBoot.raw);
  const [activeTabId, setActiveTabId] = useState<string | null>(
    () => tabsBoot.initialActiveTabId ?? resolveActiveTabId(tabs, loadActiveTabId()),
  );

  // --- Tab persistence ------------------------------------------------------
  // Open charts are kept in this browser automatically, so a reload brings
  // back the tabs that were open. Saving to the library is a separate,
  // deliberate act.
  //
  // `pagehide` can run before React renders the next chart edit, so the unload
  // flush reads a ref, not the render's closure. `commitChart` updates the ref
  // synchronously with the state.
  const tabsRef = useRef(tabs);
  const activeTabIdRef = useRef(activeTabId);
  /**
   * Whether the last tabs change came from adopting another window's strip
   * (FIX-C 2), and the raw storage value that merge was based on.
   *
   * While `origin` is `'merge'` and storage still holds `baseRaw`, the
   * persist path skips writing the merged strip back — the write is what
   * would resurrect a tab the other window closed (this window keeps it as
   * a dirty survivor). A genuine local edit (see `tabsWriteEndsSuppression`)
   * moves `origin` to `'local'`, and a newer storage value ends the
   * suppression in `persistTabsNow` itself. Adopting the active-tab fallback for a tab
   * the merge dropped is part of the merge, NOT a local edit: it goes
   * through `setActiveTabAfterMerge`, which leaves `origin`/`localEdit`
   * untouched, so the suppression survives it (cycle-2 fix 2).
   */
  const mergeWriteBack = useRef<{
    baseRaw: string | null;
    origin: 'merge' | 'local' | null;
    localEdit: boolean;
  }>({ baseRaw: null, origin: null, localEdit: false });

  const sharedDecodeStarted = useRef(false);

  /** A genuine local edit ends any merge write-back suppression (FIX-C 2). */
  const markLocalEdit = () => {
    mergeWriteBack.current = { ...mergeWriteBack.current, origin: 'local', localEdit: true };
  };

  /**
   * The one way the active tab changes.
   *
   * The unload flush reads `activeTabIdRef`, not this render's closure, and a
   * tab switch schedules the flush before React's passive effects run: an
   * effect that copied the state into the ref would be too late. Every write
   * goes through here so the ref is never a render behind. `tabsRef` needs no
   * such effect: every tab write is ref-backed (`setTabsNow`, `commitChart`).
   */
  const updateActiveTabId = (
    next: string | null | ((current: string | null) => string | null),
  ) => {
    const value = typeof next === 'function' ? next(activeTabIdRef.current) : next;
    activeTabIdRef.current = value;
    setActiveTabId(value);
    // Switching tabs locally is an intervention too (FIX-C 2): the active-id
    // write belongs to this window, so the persist may write again.
    markLocalEdit();
  };
  /**
   * Adopt the active-tab fallback for a tab closed in another window.
   *
   * Same ref/state writes as `updateActiveTabId`, but deliberately NOT a
   * local edit (cycle-2 fix 2): the fallback is part of the storage merge,
   * so it must not end the merge write-back suppression the handler just
   * armed - writing the merged strip back would resurrect the tab the
   * other window closed (the dirty survivor rides along). Genuine local
   * switches (`selectTab`, `closeTab`, ...) still go through
   * `updateActiveTabId` and do end the suppression.
   */
  const setActiveTabAfterMerge = (next: string | null) => {
    const fallback = activeTabAfterMerge(activeTabIdRef.current, tabsRef.current);
    const value = next ?? fallback;
    if (value === activeTabIdRef.current) return;
    activeTabIdRef.current = value;
    setActiveTabId(value);
    // The displayed chart changed without `selectTab`, so its chart-local
    // state must be dropped exactly as a tab switch drops it: an id kept from
    // the closed chart could link an unrelated person sharing the id.
    onChartLocalReset();
  };
  /**
   * The one way tabs change.
   *
   * The unload flush and the debounced note commit read `tabsRef`, not this
   * render's closure, so the ref must move with the state in the same call.
   * Setting state directly left the ref one render behind: a closed tab could
   * be written back by the flush, or an undo lost.
   *
   * INVARIANT (S3-1): `origin`/`localEdit` flip ONLY on a genuine local edit.
   * This used to flip on every call, so any non-handler traffic after a
   * cross-window merge — the sheet auto-fit effect, a selection patch, the
   * family reconcile adopting a rename — disarmed the merge write-back
   * suppression, and the next persist wrote the merged strip back,
   * resurrecting a tab deliberately closed in another window (the dirty
   * survivor rode along). `tabsWriteEndsSuppression` classifies the write
   * by content: chart content, saved identity and strip membership end the
   * suppression; ephemeral patches (selection, focused mode, the sheet
   * auto-fit — the sheet never votes here, and a deliberate grow arrives
   * through `commitChart` instead) and no-op writes never do. Callers
   * that only adopt storage state pass `{ adopted: true }` and never end
   * it, whatever the shape. Genuine chart edits still go through
   * `commitChart`, which sets `localEdit` directly; explicit tab ops
   * (open/close/select/save, undo/redo) end it by content or through
   * `updateActiveTabId`. When unsure, preserve suppression: a missed
   * persist self-heals on the next genuine edit, a wrongful persist
   * resurrects closed tabs.
   */
  const setTabsNow = (
    next: FamilyTab[] | ((current: FamilyTab[]) => FamilyTab[]),
    options: { adopted?: boolean } = {},
  ) => {
    const before = tabsRef.current;
    const value = typeof next === 'function' ? next(before) : next;
    tabsRef.current = value;
    setTabs(value);
    if (tabsWriteEndsSuppression(before, value, options.adopted === true)) {
      markLocalEdit();
    }
  };
  /**
   * Write the open tabs now. Every flush path goes through here — the
   * debounced effect, `pagehide` and `visibilitychange` — so every guard runs
   * on every path.
   *
   * Returns whether the strip (and the active-tab id) landed. A refusal is
   * not a storage failure: discovering protected storage or a live merge
   * suppression is this window correctly leaving storage alone.
   */
  const persistTabsNow = (): boolean => {
    // Unreadable stored tabs are left exactly as they are until the user
    // resets them: saving this window's tabs would destroy the only copy.
    if (tabsUnreadable) return false;
    // S3-2: re-read storage synchronously before writing, exactly like the
    // families persist effect. `tabsUnreadable` is state the storage
    // listener updates asynchronously; a debounce or `pagehide` flush can
    // fire before that listener runs, after another window wrote an
    // unreadable (or over-cap — `tooMany`, or lossy — `dropped`) value over
    // ours. Writing now would overwrite the protected entry, so the fresh
    // read refuses first — before the merge-suppression check below, because
    // a protected storage must never be written regardless of suppression.
    //
    // The read is cached against the exact raw string this window last read
    // or wrote: when storage still holds it, the value cannot have become
    // protected meanwhile, so the parse can be skipped. A different (or
    // unreadable) raw always takes the full `readTabs` path, so the guard is
    // never bypassed; a cached read is only ever stored when it was complete
    // and unprotected.
    const storage = defaultStorage();
    let raw: string | null = null;
    let read: TabsRead;
    try {
      raw = storage?.getItem(TABS_STORE_KEY) ?? null;
      const cached = readTabsCached(raw, tabsReadCache.current);
      read = cached.read;
      tabsReadCache.current = cached.cache;
    } catch {
      read = { status: 'unreadable' };
      tabsReadCache.current = null;
    }
    if (storeReadProtected(read)) {
      setTabsUnreadable(true);
      return false;
    }
    // FIX-C 2: while the only change since the last write is a storage merge
    // this window adopted, writing the merged strip back would resurrect a
    // tab the other window deliberately closed (the dirty survivor rides
    // along). Skip until a local edit intervenes or storage moves on. The
    // comparison uses the raw value read above — the same instant, so it is
    // the value the read just vetted.
    const merge = mergeWriteBack.current;
    if (merge.origin === 'merge') {
      if (tabsMergeWriteBackSuppressed(merge.baseRaw, raw, merge.origin, merge.localEdit)) {
        return false;
      }
      mergeWriteBack.current = { baseRaw: null, origin: null, localEdit: false };
    }
    // Merge the strip just re-read, never write this window's array alone:
    // another window may have written between our last persist and this
    // flush (debounce, `pagehide`) before its storage event reached us, and
    // writing `tabsRef.current` over it would erase that write. The merge
    // is the write path's own rule (`mergeTabsForPersist`): dirty local
    // tabs survive, clean ones follow the stored strip, tabs written only
    // elsewhere are adopted, and tabs only here (not yet published) stand.
    // The last-synced ids let it tell a tab opened here (publish) from one
    // closed elsewhere (drop), and a stale order from a real reorder.
    // An absent store is not an empty strip — nothing was written elsewhere
    // to merge against, so the local strip stands (a cleared store is
    // written back whole).
    // A raw unchanged since this window's last read or write is not a remote
    // strip at all: merging would let this window's own older value win over
    // a clean local tab that simply is not published yet (a preset loaded in
    // place, a chart just saved). Only a value we have not seen can carry a
    // remote change, and a genuine remote close still goes through the merge.
    const localTabs = tabsRef.current;
    const synced = syncedTabIds.current;
    const storageChanged = raw !== lastStorageRaw.current;
    const mergedTabs =
      read.status === 'ok'
        ? mergeTabsForPersistIfChanged(
            localTabs,
            read.tabs,
            storageChanged,
            synced,
            closedTabIds.current,
          )
        : localTabs;
    // A dirty draft whose tab was closed elsewhere stays on screen but is held
    // back from storage (see `tabsToWrite`): writing it would resurrect the
    // close. Everything else in the merge is published.
    const writeableTabs =
      read.status === 'ok' ? tabsToWrite(mergedTabs, read.tabs, synced) : mergedTabs;
    const writtenRaw = persistTabsRaw(writeableTabs, storage);
    const stored = writtenRaw !== null;
    onPersist(stored);
    if (writtenRaw === null) {
      onStorageRefused();
      return false;
    }
    // The write carries whatever local edit armed the suppression, so the
    // next storage event starts from a clean slate; leaving localEdit true
    // here would disable suppression for every later merge.
    mergeWriteBack.current = { baseRaw: null, origin: null, localEdit: false };
    // What storage now holds is the new sync point: its order is the next
    // flush's reference, and a held-back draft stays "known" so it is not
    // mistaken for a tab opened since the last write or published back over
    // the close it survived. Derived from the tabs actually written, not the
    // merged strip: a tab the merge kept in memory but `tabsToWrite` held
    // back was never persisted.
    syncedTabIds.current = nextSyncedTabIds(
      mergedTabs,
      new Set(writeableTabs.map((tab) => tab.id)),
      synced,
    );
    lastStorageRaw.current = writtenRaw;
    tabsReadCache.current = {
      raw: writtenRaw,
      read: { status: 'ok', tabs: writeableTabs, tooMany: false, dropped: false },
    };
    if (mergedTabs !== localTabs) {
      // Adopt what was written, as storage state (never a local edit, so a
      // merge suppression is not disarmed by our own write-back), and fall
      // back if the merge dropped the active tab — the listener's rule.
      setTabsNow(mergedTabs, { adopted: true });
      // A tab closed by another window is gone from the strip; its undo
      // history must go too, or it keeps renewing a workbench lease.
      pruneClosedHistories(mergedTabs);
      const active = activeTabIdRef.current;
      if (active && !mergedTabs.some((tab) => tab.id === active)) {
        setActiveTabAfterMerge(mergedTabs[0]?.id ?? null);
      }
    }
    persistActiveTabId(activeTabIdRef.current);
    return true;
  };

  const effectLatest = useRef({
    setTabsNow,
    updateActiveTabId,
    setActiveTabAfterMerge,
    pruneClosedHistories,
    persistTabsNow,
  });
  effectLatest.current = {
    setTabsNow,
    updateActiveTabId,
    setActiveTabAfterMerge,
    pruneClosedHistories,
    persistTabsNow,
  };

  useEffect(() => {
    if (typeof window === 'undefined' || sharedDecodeStarted.current) return;
    const hash = window.location.hash;
    if (!hash.startsWith('#v1=')) return;
    sharedDecodeStarted.current = true;
    const { setTabsNow, updateActiveTabId } = effectLatest.current;
    void decodeChartShare(hash).then((file) => {
      if (!file) return;
      const state: ChartState = {
        persons: file.persons,
        couples: file.couples.map(([a, b]) => coupleKey(a, b)),
        config: clampConfig(file.config),
        focusedMode: 'AutosomalDominant',
        overrides: {},
        selectedId:
          file.persons.find((person) => person.affected === true)?.id ??
          file.persons[0]?.id ??
          null,
      };
      const tab = makeTab(state, { title: 'Shared chart' });
      setTabsNow((current) => [...current, tab]);
      updateActiveTabId(tab.id);
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${window.location.search}`,
      );
    });
  }, []);

  /**
   * Sync the open tabs with other windows (F10).
   *
   * Tabs persist as one whole array, so window B's next write would erase
   * window A's unsaved draft tab from storage. A `storage` event on the tabs
   * key merges by tab id (`mergeTabsFromStorage`): a dirty local tab is
   * never overwritten, a clean local tab adopts the other window's copy,
   * and a tab closed elsewhere is honoured only when it is clean here.
   * Mirrors the families listener: sessionStorage events are ignored
   * (`tabsStorageEventAction`), and unreadable values are left alone.
   */
  useEffect(() => {
    const storage = defaultStorage();
    const { setTabsNow, setActiveTabAfterMerge, pruneClosedHistories } = effectLatest.current;
    const onStorage = (event: StorageEvent) => {
      const action = tabsStorageEventAction(event, storage);
      if (action === 'ignore') return;
      if (action === 'clear') {
        // The whole origin's localStorage was cleared elsewhere, or the tabs
        // key was removed (both mean "no stored strip", not an empty one —
        // `tabsStorageEventAction` routes a null `newValue` here). The local
        // tabs stay open in memory and nothing is merged or suppressed; the
        // next persist writes them back. There is no unreadable value left.
        tabsReadCache.current = null;
        lastStorageRaw.current = null;
        setTabsUnreadable(false);
        return;
      }
      // A value this build cannot read is not an empty strip: keep what this
      // window has and leave storage alone (the unreadable banner covers it).
      // An over-cap tab dropped from the read (`tooMany`), or any other entry
      // the reader refused (`dropped`), is protected the same way: adopting
      // the strip without it and persisting would erase the protected chart
      // (cycle-2 fix 1).
      const cached = readTabsCached(event.newValue, tabsReadCache.current);
      const read = cached.read;
      tabsReadCache.current = cached.cache;
      if (storeReadProtected(read)) {
        setTabsUnreadable(true);
        return;
      }
      setTabsUnreadable(false);
      // This event's value is what storage now holds: the next persist must
      // not merge against it again as if it were an unseen remote change.
      // Set only after the protected check above - an unreadable value must
      // keep looking remote so the persist path's own refusal still runs.
      lastStorageRaw.current = event.newValue ?? null;
      const before = tabsRef.current;
      const incoming = read.status === 'ok' ? read.tabs : [];
      const syncedBefore = syncedTabIds.current;
      // Arm suppression whenever the incoming raw differs from what this
      // window would write back (FINAL-FIX-STORAGE 1), BEFORE the identity
      // early-return below: the identity merge is exactly the dirty-survivor
      // case — `mergeTabsFromStorage` returns `local` itself, nothing would
      // arm suppression, and the next persist would write the survivor back
      // over the deliberate close that caused this event, resurrecting it.
      if (shouldArmMergeSuppression(event.newValue, JSON.stringify(before))) {
        // A local edit made inside the persist debounce is still pending: keep
        // its flag, or suppression would skip the very write that carries it
        // (and a reload would lose the edit).
        mergeWriteBack.current = {
          baseRaw: event.newValue,
          origin: 'merge',
          localEdit: mergeWriteBack.current.localEdit,
        };
      }
      const next = mergeTabsFromStorage(
        before,
        incoming,
        syncedBefore,
        closedTabIds.current,
      );
      // Once storage no longer lists a closed tab, the close is recorded
      // there and the guard has nothing left to protect.
      const incomingIds = new Set(incoming.map((tab) => tab.id));
      closedTabIds.current = new Set(
        [...closedTabIds.current].filter((id) => incomingIds.has(id)),
      );
      // Storage, not the merged strip, is the new sync point: a clean tab
      // opened here since the last write is absent from storage and must not
      // be marked synced, or the next merge reads it as closed elsewhere and
      // drops it. A dirty survivor that WAS synced stays "known" so the write
      // path still holds it back instead of resurrecting the remote close.
      syncedTabIds.current = nextSyncedTabIds(next, incomingIds, syncedBefore);
      if (next === before) return;
      // The adoption is storage state, not a local edit (S3-1): declared
      // `adopted` so `setTabsNow` leaves `origin`/`localEdit` untouched, and
      // the suppression below is armed directly against the raw value just
      // read — the persist path must not write the merged strip back over
      // the close (or open) that caused it (FIX-C 2).
      setTabsNow(next, { adopted: true });
      // Same rule as the write-back path: a remotely closed tab's history
      // must not keep its workbench leased for this window's lifetime.
      pruneClosedHistories(next);
      // Keep a pending local edit armed as one: the merge adoption itself is
      // not a local edit (S3-1), but it must not overwrite one either.
      mergeWriteBack.current = {
        baseRaw: event.newValue,
        origin: 'merge',
        localEdit: mergeWriteBack.current.localEdit,
      };
      // If the active tab was closed elsewhere and this window honoured it,
      // fall back to a remaining tab rather than pointing at a gone one.
      // The fallback is part of this merge, not a local switch: it goes
      // through `setActiveTabAfterMerge`, which does not touch `origin`/
      // `localEdit`, so the suppression armed above survives it (cycle-2
      // fix 2). `updateActiveTabId` here would mark a local edit and let
      // the next persist resurrect the closed tab.
      const active = activeTabIdRef.current;
      if (active && !next.some((tab) => tab.id === active)) {
        setActiveTabAfterMerge(next[0]?.id ?? null);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // Both flush paths — this debounce (and the `pagehide`/`visibilitychange`
  // listeners below) — go through `persistTabsNow`, so the S3-2 synchronous
  // re-read and the FIX-C 2 suppression guard run on every one of them;
  // neither can be bypassed by racing the storage listener.
  useEffect(() => {
    const flush = () => effectLatest.current.persistTabsNow();
    const timer = window.setTimeout(flush, 280);
    // A reload or a hidden tab can arrive before the debounce fires; flush then.
    window.addEventListener('pagehide', flush);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [tabs, activeTabId, tabsUnreadable]);

  return {
    tabs,
    setTabs,
    tabsRef,
    activeTabId,
    activeTabIdRef,
    tabsUnreadable,
    setTabsUnreadable,
    lastStorageRaw,
    updateActiveTabId,
    setActiveTabAfterMerge,
    setTabsNow,
    persistTabsNow,
    markLocalEdit,
    closedTabIds,
  };
}
