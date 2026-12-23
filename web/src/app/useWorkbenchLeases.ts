import { useEffect, useMemo, useRef } from 'react';
import { openGenomicStore } from '../genomics/store';
import {
  createReleaseRetryQueue,
  dropWorkbenchLease,
  heldWorkbenches,
  historyHeldWorkbenches,
  leasedByOther,
  leasesNeedRenewal,
  nextLeaseHeld,
  persistedFamilyHolders,
  planRelease,
  pruneWorkbenchLeases,
  readWorkbenchLeases,
  renewWorkbenchLeases,
  WORKBENCH_LEASE_RENEW_MS,
  WORKBENCH_RELEASE_RETRY_MS,
  writeWorkbenchLeases,
} from '../utils/workbench';
import {
  readFamilyHolders,
  type FamilyHolder,
  type FamilyStore,
  type SavedFamily,
} from '../utils/families';
import { defaultStorage } from '../utils/storage';
import { newTabId, type FamilyTab } from '../utils/tabs';
import type { History } from './history';

interface Options {
  tabs: FamilyTab[];
  tabsRef: { current: FamilyTab[] };
  familyStore: FamilyStore;
  families: SavedFamily[];
  familiesRef: { current: SavedFamily[] };
  familyUnreadable: boolean;
  familyHolders: { get: () => FamilyHolder[]; invalidate: () => void };
  histories: { current: Map<string, History> };
  refreshGenomics: () => Promise<void> | void;
}

/**
 * Cross-window ownership of genomic workbenches.
 *
 * A workbench's dataset is detached only when no window still needs it, so
 * every window renews a lease while it holds the chart and a release re-checks
 * holders, undo entries and other windows' leases right before detaching.
 */
export function useWorkbenchLeases({
  tabs,
  tabsRef,
  familyStore,
  families,
  familiesRef,
  familyUnreadable,
  familyHolders,
  histories,
  refreshGenomics,
}: Options) {
  /**
   * A fresh id for this window, so its workbench leases can be told apart
   * from another window's. Not persisted: a reload is a new window owner.
   */
  const windowOwner = useRef(newTabId());
  /** When the leases were last scanned and written, for the throttle below. */
  const leaseRenewedAt = useRef(0);
  /** The workbench ids this window wrote into its lease last time. */
  const leaseHeld = useRef<ReadonlySet<string>>(new Set());

  /**
   * Workbenches an undo or redo entry can still restore.
   *
   * Loading a preset moves the tab to a new workbench and pushes the old chart
   * into history. Undo brings the old id back, so the old workbench has to stay
   * leased while any entry references it.
   */
  const historyWorkbenchHolders = () =>
    historyHeldWorkbenches(histories.current.values()).map((workbenchId) => ({ workbenchId }));

  /**
   * Renew this window's workbench leases.
   *
   * Every window holding a chart renews its lease while it is open; a detach
   * checks the leases first, so one window closing a chart cannot detach the
   * genomic rows another window is still reading. The lease lives in
   * localStorage because that is the only thing every window of the origin
   * shares. Each window writes only its own key, so two renewals cannot erase
   * each other.
   *
   * Holders come from the persisted library, never this window's in-memory
   * copy: another window may have deleted a chart this window still remembers,
   * and renewing its lease forever would block that workbench's release.
   * Dead owners' keys are pruned on the same pass.
   */
  useEffect(() => {
    const renew = () => {
      const now = Date.now();
      // Holders first: the held set decides whether the throttle may be
      // bypassed. The family-holder cache makes this cheap on a drag, and the
      // storage scans below still run at most once per second.
      const holders = [
        ...persistedFamilyHolders(familyHolders.get()),
        ...historyWorkbenchHolders(),
      ];
      const held = heldWorkbenches(tabs, holders);
      // This effect re-runs on every tabs change (each pointer move of a
      // drag); the two storage scans and the write are not worth repeating
      // inside one second. The lease TTL is many minutes, so skipping is safe
      // - but a newly held workbench must be leased at once: until it is,
      // another window's release/gc can detach the rows this chart reads.
      if (!leasesNeedRenewal(leaseRenewedAt.current, now, held, leaseHeld.current)) return;
      leaseRenewedAt.current = now;
      const storage = defaultStorage();
      if (!storage) return;
      const leases = renewWorkbenchLeases(
        readWorkbenchLeases(storage),
        held,
        windowOwner.current,
        now,
      );
      const wrote = writeWorkbenchLeases(leases, windowOwner.current, storage, now);
      // A refused write is not a held lease: leave the old set so the next
      // renewal tries again instead of being throttled by a lie.
      leaseHeld.current = nextLeaseHeld(leaseHeld.current, held, wrote);
      pruneWorkbenchLeases(storage, now, windowOwner.current);
    };
    renew();
    const timer = window.setInterval(renew, WORKBENCH_LEASE_RENEW_MS);
    return () => window.clearInterval(timer);
  }, [tabs, familyStore]);

  /**
   * Releases waiting for another window's lease to expire.
   *
   * A release vetoed by a live lease is not retried by anything later: the
   * other window closes its chart, its lease expires, and the workbench would
   * stay attached forever. One timer per workbench re-runs the release after a
   * TTL; if the lease is renewed again the retry simply schedules another.
   */
  const releaseRetries = useMemo(
    () => createReleaseRetryQueue(WORKBENCH_RELEASE_RETRY_MS),
    [],
  );
  const releaseLatest = useRef<(workbenchId: string) => void>(() => {});
  const cancelReleaseRetry = (workbenchId: string) => releaseRetries.cancel(workbenchId);
  const scheduleReleaseRetry = (workbenchId: string) => {
    // The callback runs much later, from a render that may be long gone: go
    // through the latest release function, not this closure's state.
    releaseRetries.schedule(workbenchId, (id) => releaseLatest.current(id));
  };
  useEffect(() => () => releaseRetries.clear(), [releaseRetries]);

  /**
   * Detach a workbench's genomic rows once no open tab or saved family uses it.
   *
   * The library record itself stays: another chart may attach it later, and
   * collecting unused datasets is the explicit way to remove it. The legacy
   * empty id is never released: it is the shared bucket older charts adopt.
   *
   * Three things beyond this window's state can still hold the workbench: a
   * saved family in another window (read from the persisted library), an
   * undo/redo entry (which can restore the id), and another window's lease.
   * The lease is checked again after the store is ready, as late as possible
   * before the detach, because opening it yields and another window may have
   * opened the chart in the meantime. A lease that is still live schedules a
   * retry for when it must have expired.
   */
  const releaseWorkbenchIfUnused = (
    workbenchId: string,
    next: { tabs: FamilyTab[]; families: SavedFamily[] } = { tabs, families },
    justSaved: SavedFamily | null = null,
    ignoringFamilyId: string | null = null,
  ) => {
    if (!workbenchId) return;
    // The saved library could not be read: it may still hold this workbench,
    // so nothing may be detached until the user resets or repairs it.
    if (familyUnreadable) return;
    const storage = defaultStorage();
    const stillLeasedByOther = () =>
      leasedByOther(
        readWorkbenchLeases(storage),
        workbenchId,
        windowOwner.current,
        Date.now(),
      );
    // The holders are recomputed, never remembered: opening the store yields,
    // and in that time another window may have opened the chart, this window
    // may have saved the family, or an undo may have revived its workbench.
    // Only the lease used to be re-checked, so a revived family could lose its
    // attachment.
    const plan = (tabsNow: FamilyTab[], opened: boolean, familiesNow = familiesRef.current) =>
      planRelease({
        workbenchId,
        tabs: tabsNow,
        families: familiesNow,
        persistedFamilies: storage ? readFamilyHolders(storage) : [],
        history: [...histories.current.values()],
        justSaved,
        ignoringFamilyId,
        leased: stillLeasedByOther(),
        opened,
      });
    const before = plan(next.tabs, false, next.families);
    if (before === 'skip') {
      cancelReleaseRetry(workbenchId);
      return;
    }
    if (before === 'wait') {
      // Another window still holds it: closing this one is not the last word.
      scheduleReleaseRetry(workbenchId);
      return;
    }
    cancelReleaseRetry(workbenchId);
    void (async () => {
      const store = openGenomicStore(workbenchId);
      // Opening the store can yield; re-check right before detaching.
      await store.ready();
      if (plan(tabsRef.current, true) !== 'detach') {
        scheduleReleaseRetry(workbenchId);
        return;
      }
      await store.detachDataset();
      const dropped = storage
        ? writeWorkbenchLeases(
            dropWorkbenchLease(readWorkbenchLeases(storage), workbenchId, windowOwner.current),
            windowOwner.current,
            storage,
          )
        : true;
      // A written lease no longer names it: if it is held again (an undo), the
      // next renewal must re-acquire it instead of being throttled. A refused
      // write keeps the old belief, which still matches storage.
      if (dropped) {
        leaseHeld.current = new Set(
          [...leaseHeld.current].filter((id) => id !== workbenchId),
        );
      }
      await refreshGenomics();
    })().catch((error: unknown) => {
      console.warn('The unused genomic workbench could not be detached.', error);
      // A refused open or detach must not leave the workbench attached
      // forever: check again once the other windows' leases must have expired.
      scheduleReleaseRetry(workbenchId);
    });
  };
  // Retries fire outside any render; keep them pointed at the current state.
  useEffect(() => {
    releaseLatest.current = releaseWorkbenchIfUnused;
  });

  return { releaseWorkbenchIfUnused };
}
