/**
 * Which chart owns a genomic workbench, and what to call it.
 *
 * A workbench id travels with an open tab and with the family saved from it.
 * A chart that was closed but is still in the library keeps its workbench;
 * only when neither holds the id may its genomic rows be detached.
 *
 * Detaching is also the one action that is unsafe across windows: two windows
 * can have the same chart open, and one closing it must not detach the data
 * under the other. A lease in localStorage (shared by every window of the
 * origin) is renewed while a window holds the workbench, and a detach is only
 * allowed when no other live lease exists.
 */
import { defaultStorage } from './storage';

export interface WorkbenchHolder {
  workbenchId: string;
  title?: string;
  name?: string;
}

/** Whether an open tab or a saved family still points at this workbench. */
export function workbenchInUse(
  workbenchId: string,
  tabs: WorkbenchHolder[],
  families: WorkbenchHolder[],
): boolean {
  if (!workbenchId) return false;
  return [...tabs, ...families].some((holder) => holder.workbenchId === workbenchId);
}

/**
 * Whether a workbench may be detached: nothing holds it, not even the chart
 * that was just saved.
 *
 * Saving from the unsaved-edits prompt updates the family library through
 * React state, which has not rendered yet when the prompt's pending action
 * runs. Passing the just-saved family here closes that gap: the old holder
 * list said "unused" while the new library entry still referenced it, and the
 * workbench was detached from under the chart that had just been saved.
 */
export function mayReleaseWorkbench(
  workbenchId: string,
  tabs: WorkbenchHolder[],
  families: WorkbenchHolder[],
  justSaved: WorkbenchHolder | null = null,
): boolean {
  if (!workbenchId) return false;
  if (workbenchInUse(workbenchId, tabs, families)) return false;
  return !justSaved || justSaved.workbenchId !== workbenchId;
}

/** Every workbench an open tab or a saved family still holds. */
export function heldWorkbenches(
  tabs: WorkbenchHolder[],
  families: WorkbenchHolder[],
): string[] {
  const held = new Set<string>();
  for (const holder of [...tabs, ...families]) {
    if (holder.workbenchId) held.add(holder.workbenchId);
  }
  return [...held].sort();
}

/**
 * Workbench id → chart title, for naming attachments in the library.
 *
 * Open tabs win: they are what the user is looking at. Saved families fill in
 * the charts that are closed, so a dataset attached to one is not named by a
 * raw scope id.
 */
export function chartTitlesByWorkbench(
  tabs: WorkbenchHolder[],
  families: WorkbenchHolder[],
): Record<string, string> {
  // Null prototype: a workbench id is external data and may be "__proto__".
  const titles: Record<string, string> = Object.create(null);
  for (const family of families) {
    if (family.workbenchId && family.name) titles[family.workbenchId] = family.name;
  }
  for (const tab of tabs) {
    if (tab.workbenchId && tab.title) titles[tab.workbenchId] = tab.title;
  }
  return titles;
}

// --- Cross-window leases -----------------------------------------------------

/**
 * Prefix of one window's lease key.
 *
 * Each window owns one key, so a renewal is a write to its own key only: two
 * windows can never read-modify-write each other's owner entry away. The key
 * suffix is the window owner id.
 */
export const WORKBENCH_LEASE_PREFIX = 'genped.workbench.lease.v1.';
/**
 * How long a lease survives without a renewal.
 *
 * A hidden tab's timers can be throttled to once a minute, and a frozen one
 * stops them entirely, so the TTL is many renewal periods long rather than a
 * few: a throttled window must not lose its claim between two renewals. A
 * crashed window's leases still expire instead of blocking cleanup forever.
 */
export const WORKBENCH_LEASE_TTL_MS = 10 * 60_000;
/** How often a window renews the leases it holds. */
export const WORKBENCH_LEASE_RENEW_MS = 60_000;
/**
 * How long a release waits before checking a workbench again.
 *
 * A release can be vetoed by another window's lease. That window may close the
 * chart later, and its lease then expires on its own; without a retry nothing
 * would ever detach the workbench afterwards. One TTL plus one renewal period
 * is the first moment the other window's claim is certainly gone.
 */
export const WORKBENCH_RELEASE_RETRY_MS = WORKBENCH_LEASE_TTL_MS + WORKBENCH_LEASE_RENEW_MS;
/**
 * The key an older build wrote its leases under.
 *
 * It held every window's leases in one record, which two windows could erase
 * for each other, so it was replaced by one key per owner. It is removed once
 * on the next renewal instead of being parsed forever.
 */
export const LEGACY_WORKBENCH_LEASE_KEY = 'genped.workbench.leases.v1';

/** workbench id → window owner id → when that window last renewed it. */
export type WorkbenchLeases = Record<string, Record<string, number>>;

/** What one window's lease key holds. */
interface StoredLease {
  /** When the owner last renewed. */
  at: number;
  /** Every workbench that owner holds. */
  workbenches: string[];
}

function ownerKey(owner: string): string {
  return `${WORKBENCH_LEASE_PREFIX}${owner}`;
}

/**
 * A record keyed by ids that come from storage.
 *
 * A plain `{}` inherits `__proto__`, `constructor` and friends: writing a key
 * called `__proto__` would set the prototype instead of storing an entry, and
 * reading one would return an inherited object. A null-prototype record has
 * neither problem.
 */
function idRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/** Copy a record into a null-prototype one, keeping every own key as data. */
function copyIdRecord<T>(source: Record<string, T>): Record<string, T> {
  const copy = idRecord<T>();
  for (const [key, value] of Object.entries(source)) copy[key] = value;
  return copy;
}

/** Every key in storage, since Storage is only readable by index. */
function storageKeys(storage: Storage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null) keys.push(key);
  }
  return keys;
}

/** When one stored lease key was last written, or null when missing or unreadable. */
function storedLeaseAt(raw: string | null): number | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredLease>;
    return typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : null;
  } catch {
    // An unreadable lease protects nothing.
    return null;
  }
}

/** The leases on record, merged from every window's own key. */
export function readWorkbenchLeases(storage: Storage | null = defaultStorage()): WorkbenchLeases {
  if (!storage) return idRecord();
  const leases: WorkbenchLeases = idRecord();
  try {
    for (const key of storageKeys(storage)) {
      if (!key.startsWith(WORKBENCH_LEASE_PREFIX)) continue;
      const owner = key.slice(WORKBENCH_LEASE_PREFIX.length);
      if (!owner) continue;
      const raw = storage.getItem(key);
      if (!raw) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      const record = parsed as Partial<StoredLease>;
      if (typeof record.at !== 'number' || !Number.isFinite(record.at)) continue;
      if (!Array.isArray(record.workbenches)) continue;
      for (const workbenchId of record.workbenches) {
        if (typeof workbenchId !== 'string' || !workbenchId) continue;
        const owners = leases[workbenchId] ?? idRecord<number>();
        owners[owner] = record.at;
        leases[workbenchId] = owners;
      }
    }
    return leases;
  } catch {
    return idRecord();
  }
}

/**
 * Persist one window's leases under its own key.
 *
 * Only this owner's entries are written, so a concurrent renewal in another
 * window is never overwritten. An owner with nothing left drops its key.
 * Returns whether the write succeeded: a full or blocked storage simply stops
 * the guarantee, and the caller must not record the leases as written.
 */
export function writeWorkbenchLeases(
  leases: WorkbenchLeases,
  owner: string,
  storage: Storage | null = defaultStorage(),
  now: number = Date.now(),
): boolean {
  if (!storage || !owner) return false;
  const workbenches = Object.keys(leases)
    .filter((workbenchId) => Object.hasOwn(leases[workbenchId] ?? {}, owner))
    .sort();
  try {
    if (workbenches.length === 0) storage.removeItem(ownerKey(owner));
    else storage.setItem(ownerKey(owner), JSON.stringify({ at: now, workbenches }));
    return true;
  } catch {
    // The lease is an optimisation for cross-window safety; a refused write
    // must not break closing a tab.
    return false;
  }
}

/**
 * The leases this window may believe it holds after a write attempt.
 *
 * Only a successful write counts: remembering a lease that storage refused
 * would skip its next renewal, and another window could then detach the
 * workbench under this one.
 */
export function nextLeaseHeld(
  previous: ReadonlySet<string>,
  held: Iterable<string>,
  wrote: boolean,
): ReadonlySet<string> {
  return wrote ? new Set(held) : previous;
}

/**
 * Drop expired owners, then renew every workbench this window holds.
 *
 * This owner's entries are rebuilt from `held`, so a workbench it no longer
 * holds is dropped rather than lingering until the TTL. Other windows' entries
 * are kept while they are live.
 */
export function renewWorkbenchLeases(
  leases: WorkbenchLeases,
  held: string[],
  owner: string,
  now: number,
): WorkbenchLeases {
  const next: WorkbenchLeases = idRecord();
  for (const [workbenchId, owners] of Object.entries(leases)) {
    const live: Record<string, number> = idRecord();
    for (const [other, at] of Object.entries(owners)) {
      if (other === owner) continue;
      if (now - at < WORKBENCH_LEASE_TTL_MS) live[other] = at;
    }
    if (Object.keys(live).length) next[workbenchId] = live;
  }
  for (const workbenchId of held) {
    if (!workbenchId) continue;
    const owners = next[workbenchId] ?? idRecord<number>();
    owners[owner] = now;
    next[workbenchId] = owners;
  }
  return next;
}

/** Whether another window still holds this workbench with a live lease. */
export function leasedByOther(
  leases: WorkbenchLeases,
  workbenchId: string,
  owner: string,
  now: number,
): boolean {
  const owners = Object.hasOwn(leases, workbenchId) ? leases[workbenchId] : undefined;
  return Object.entries(owners ?? {}).some(
    ([other, at]) => other !== owner && now - at < WORKBENCH_LEASE_TTL_MS,
  );
}

/** Every workbench any window currently leases. */
export function leasedWorkbenches(leases: WorkbenchLeases, now: number): string[] {
  const live = new Set<string>();
  for (const [workbenchId, owners] of Object.entries(leases)) {
    if (Object.values(owners).some((at) => now - at < WORKBENCH_LEASE_TTL_MS)) {
      live.add(workbenchId);
    }
  }
  return [...live].sort();
}

/**
 * The scopes a destructive sweep must keep.
 *
 * This window's tab and family lists cannot see another window's open chart,
 * but that window's lease can. Merging them means "Delete all unused" never
 * removes a dataset a chart somewhere is still reading.
 */
export function liveWorkbenchScopes(
  local: string[],
  leases: WorkbenchLeases,
  now: number,
): string[] {
  return [...new Set([...local, ...leasedWorkbenches(leases, now)])].sort();
}

/** Remove this window's lease after a successful detach. */
export function dropWorkbenchLease(
  leases: WorkbenchLeases,
  workbenchId: string,
  owner: string,
): WorkbenchLeases {
  const owners = copyIdRecord(leases[workbenchId] ?? idRecord<number>());
  delete owners[owner];
  const next = copyIdRecord(leases);
  if (Object.keys(owners).length) next[workbenchId] = owners;
  else delete next[workbenchId];
  return next;
}

/**
 * Remove lease keys no window can still be using.
 *
 * Every window writes only its own key, so a dead window's key would stay in
 * localStorage forever and be parsed by every renewal and every lease check.
 * A key is dead once its last write is older than the TTL (the same rule
 * `leasedByOther` applies to its entries), or when it is unreadable. The
 * pre-owner legacy key is removed once. This window's key is left alone even
 * when stale: the caller is about to rewrite it.
 */
export function pruneWorkbenchLeases(
  storage: Storage | null = defaultStorage(),
  now: number = Date.now(),
  owner: string = '',
): void {
  if (!storage) return;
  try {
    if (storage.getItem(LEGACY_WORKBENCH_LEASE_KEY) !== null) {
      storage.removeItem(LEGACY_WORKBENCH_LEASE_KEY);
    }
    for (const key of storageKeys(storage)) {
      if (!key.startsWith(WORKBENCH_LEASE_PREFIX)) continue;
      if (owner && key === ownerKey(owner)) continue;
      const at = storedLeaseAt(storage.getItem(key));
      if (at !== null && now - at < WORKBENCH_LEASE_TTL_MS) continue;
      // Re-read right before removing: another window may have renewed this
      // key since the read above, and deleting it would drop that window's
      // cross-window protection until its next renewal.
      const latest = storedLeaseAt(storage.getItem(key));
      if (latest === null || now - latest >= WORKBENCH_LEASE_TTL_MS) storage.removeItem(key);
    }
  } catch {
    // Storage may be blocked or full; pruning is housekeeping, not safety.
  }
}

/**
 * What a release attempt should do next.
 *
 * The lease is checked twice: before opening the store and again after it is
 * ready, because opening can yield and another window may have opened the
 * chart in between. `opened` is whether the store is already open for this
 * attempt, so the second check decides between detaching and waiting.
 */
export type ReleaseStep = 'skip' | 'wait' | 'open' | 'detach';

export function planWorkbenchRelease(input: {
  /** A tab, saved family, history entry or just-saved chart still holds it. */
  held: boolean;
  /** Another window's lease is live right now. */
  leased: boolean;
  /** The store has finished opening, so this is the final check. */
  opened: boolean;
}): ReleaseStep {
  if (input.held) return 'skip';
  if (input.leased) return 'wait';
  return input.opened ? 'detach' : 'open';
}

/**
 * Assemble every holder and plan one release step.
 *
 * Called twice per attempt: before opening the store, and again after it is
 * ready. The second call must re-read every holder - a family saved or revived
 * while the store opened is exactly as real as a lease renewed in that time -
 * so the holders are inputs, never a boolean remembered from the first call.
 */
export function planRelease(input: {
  workbenchId: string;
  tabs: WorkbenchHolder[];
  families: WorkbenchHolder[];
  persistedFamilies: StoredWorkbenchHolder[];
  history: WorkbenchHistory[];
  justSaved?: WorkbenchHolder | null;
  ignoringFamilyId?: string | null;
  leased: boolean;
  opened: boolean;
}): ReleaseStep {
  const holders: WorkbenchHolder[] = [
    ...input.families,
    ...persistedFamilyHolders(input.persistedFamilies, input.ignoringFamilyId ?? null),
    ...historyHeldWorkbenches(input.history).map((workbenchId) => ({ workbenchId })),
  ];
  return planWorkbenchRelease({
    held: !mayReleaseWorkbench(input.workbenchId, input.tabs, holders, input.justSaved ?? null),
    leased: input.leased,
    opened: input.opened,
  });
}

/**
 * The workbenches a closing tab may leave behind.
 *
 * A tab's undo history can restore a workbench the tab itself no longer shows
 * (loading a preset moves the tab to a new one). Closing the tab deletes that
 * history, so each id only the history held must be released too, or its
 * genomic rows stay attached forever.
 */
export function closeTabWorkbenches(
  workbenchId: string,
  history: WorkbenchHistory | undefined,
): string[] {
  const held = new Set<string>();
  if (workbenchId) held.add(workbenchId);
  if (history) for (const id of historyHeldWorkbenches([history])) held.add(id);
  return [...held].sort();
}

/**
 * The live scopes for a destructive action, read at click time.
 *
 * `liveScopes` is what this window knew at render time; another window may
 * have opened a chart since, and its lease is the only trace this window can
 * see. The lease reader is passed in so the caller re-reads storage on click
 * instead of reusing a value captured by an earlier render.
 */
export function liveScopesNow(
  liveScopes: string[] | undefined,
  readLeases: () => WorkbenchLeases,
  now: number,
): string[] {
  return liveWorkbenchScopes(liveScopes ?? [], readLeases(), now);
}

// --- What must keep a workbench alive ----------------------------------------

/** One chart's undo/redo stack, as far as workbench ownership cares. */
export interface WorkbenchHistory {
  past: WorkbenchHolder[];
  present: WorkbenchHolder;
  future: WorkbenchHolder[];
}

/**
 * Workbench ids any undo or redo entry can still restore.
 *
 * Loading a preset moves a tab to a new workbench and pushes the old chart
 * into history. Undo brings the old workbench id back, so the old workbench must
 * not be detached while an entry still references it.
 */
export function historyHeldWorkbenches(histories: Iterable<WorkbenchHistory>): string[] {
  const held = new Set<string>();
  for (const history of histories) {
    for (const entry of [...history.past, history.present, ...history.future]) {
      if (entry.workbenchId) held.add(entry.workbenchId);
    }
  }
  return [...held].sort();
}

/**
 * Workbench ids a history edit stopped holding.
 *
 * Trimming the oldest undo entries or discarding the redo future deletes
 * snapshots that may have been the only reference to a workbench. Without
 * releasing those ids the genomic rows stay attached forever. `before` must be
 * the history entries as they were before the edit; the result is the set
 * difference, so an id another entry still holds is not reported.
 */
export function droppedWorkbenches(
  before: Iterable<WorkbenchHistory>,
  after: Iterable<WorkbenchHistory>,
): string[] {
  const still = new Set(historyHeldWorkbenches(after));
  return historyHeldWorkbenches(before).filter((workbenchId) => !still.has(workbenchId));
}

/**
 * Whether a lease renewal is due.
 *
 * Renewal runs from an effect keyed on every tab change, which is every pointer
 * move of a drag. Each run is two full localStorage scans and a write, so a
 * burst of edits is throttled to one renewal per second; the lease TTL is many
 * minutes, so skipping is always safe.
 */
export function shouldRenewLeases(
  lastRenewedAt: number,
  now: number,
  minimumMs = 1000,
): boolean {
  return now - lastRenewedAt >= minimumMs;
}

/**
 * Whether a lease renewal is due, including when a workbench is newly held.
 *
 * The one-second throttle exists to stop a drag from re-scanning storage on
 * every pointer move. It must not delay the first lease of a workbench that
 * just became held: for up to a second another window could release or garbage
 * collect it, detaching the rows this chart is about to read. `lastHeld` is the
 * set of workbench ids this window wrote into its lease last time, so an id
 * that is not in it is new and bypasses the throttle.
 */
export function leasesNeedRenewal(
  lastRenewedAt: number,
  now: number,
  held: Iterable<string>,
  lastHeld: ReadonlySet<string>,
  minimumMs = 1000,
): boolean {
  if (shouldRenewLeases(lastRenewedAt, now, minimumMs)) return true;
  for (const workbenchId of held) {
    if (workbenchId && !lastHeld.has(workbenchId)) return true;
  }
  return false;
}

// --- Retrying a release ------------------------------------------------------

/** Timer operations, injectable so the queue is tested without a clock. */
export interface RetryTimers {
  set: (run: () => void, delay: number) => unknown;
  clear: (handle: unknown) => void;
}

export interface ReleaseRetryQueue {
  /** Schedule one retry for `id`; a call while one is pending is a no-op. */
  schedule: (id: string, run: (id: string) => void) => boolean;
  cancel: (id: string) => void;
  /** The ids with a retry pending. */
  pending: () => string[];
  /** Drop every timer (unmount). */
  clear: () => void;
}

/**
 * One timer per workbench whose release has to be tried again.
 *
 * A release vetoed by another window's lease is not retried by anything else:
 * the other window closes its chart, its lease expires, and the workbench would
 * stay attached forever. The queue keeps at most one timer per id, so repeated
 * vetoes do not pile up, and firing removes the id before running, so the
 * retry itself may schedule the next one.
 */
export function createReleaseRetryQueue(
  delay: number,
  timers: RetryTimers = {
    set: (run, ms) => setTimeout(run, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
): ReleaseRetryQueue {
  const timersById = new Map<string, { handle: unknown; run: (id: string) => void }>();
  return {
    schedule(id, run) {
      if (!id || timersById.has(id)) return false;
      const entry = {
        handle: undefined as unknown,
        run,
      };
      // Register before setting the timer: an injected timer may fire the
      // callback synchronously, and a re-schedule made inside run() would
      // otherwise be overwritten by this stale entry - pending() would list an
      // id with no timer and later schedule() calls would no-op.
      timersById.set(id, entry);
      entry.handle = timers.set(() => {
        timersById.delete(id);
        run(id);
      }, delay);
      return true;
    },
    cancel(id) {
      const entry = timersById.get(id);
      if (!entry) return;
      timers.clear(entry.handle);
      timersById.delete(id);
    },
    pending() {
      return [...timersById.keys()].sort();
    },
    clear() {
      for (const entry of timersById.values()) timers.clear(entry.handle);
      timersById.clear();
    },
  };
}

/** A saved family as the family store holds it, across every window. */
export interface StoredWorkbenchHolder extends WorkbenchHolder {
  id: string;
}

/**
 * Saved families from every window, as workbench holders.
 *
 * The in-memory family list only knows this window's library, so a chart saved
 * in another window is invisible here. Reading the persisted store closes that
 * gap; `ignoringId` excludes a family this action is deleting, whose stored
 * copy has not been rewritten yet.
 */
export function persistedFamilyHolders(
  families: StoredWorkbenchHolder[],
  ignoringId: string | null = null,
): WorkbenchHolder[] {
  return families
    .filter((family) => family.id !== ignoringId)
    .map((family) => ({ workbenchId: family.workbenchId, name: family.name }));
}
