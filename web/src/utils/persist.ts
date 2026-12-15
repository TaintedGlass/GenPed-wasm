/**
 * Which automatic writes are currently failing.
 *
 * The banner that warns about a refused write is dismissible, and the answer
 * "did the last write succeed" must not be read off that banner: dismissing it
 * used to make the notebook claim the note was saved. Each persisted store
 * keeps its own flag, set by a failed write and cleared only by a successful
 * one, so a success in one store cannot hide a failure in the other.
 */
export type PersistTarget = 'tabs' | 'families';

export interface PersistFailures {
  tabs: boolean;
  families: boolean;
}

export const NO_PERSIST_FAILURES: PersistFailures = { tabs: false, families: false };

/** The state after a write to `target` returned `stored`. */
export function recordPersist(
  failures: PersistFailures,
  target: PersistTarget,
  stored: boolean,
): PersistFailures {
  const failed = !stored;
  if (failures[target] === failed) return failures;
  return { ...failures, [target]: failed };
}

/** True while any automatic write is failing. */
export function anyPersistFailed(failures: PersistFailures): boolean {
  return failures.tabs || failures.families;
}

/**
 * Whether the notebook's own store is failing.
 *
 * The notebook is part of the open-tab state, not of the saved-chart library.
 * A failed families write must not tell the notebook its note was lost: that
 * warning clears only when the store that actually holds the note writes
 * again.
 */
export function notebookStorageError(failures: PersistFailures): boolean {
  return failures.tabs;
}
