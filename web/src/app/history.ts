import type { Rect } from '../engine/layout';
import type { SolverConfig } from '../types/genetics';
import type { ChartState, FamilyTab } from '../utils/tabs';

/** A complete restorable view of a chart, including what the user was looking at. */
export interface Snapshot extends ChartState {
  title: string;
  /** Paper size, so growing the chart is undoable like any other edit. */
  sheet: Rect | null;
  /** Which preset the tab came from, so undo restores that identity too. */
  presetId: string | null;
  /**
   * Identity travels with the content. Loading a preset changes the chart and
   * its workbench together, so undo has to restore both or the calls of one
   * chart reappear under another.
   */
  familyId: string | null;
  workbenchId: string;
  /** The clean state that "unsaved changes" is measured against. */
  baseline: ChartState & { title: string };
}

export interface History {
  past: Snapshot[];
  present: Snapshot;
  future: Snapshot[];
  /** Consecutive changes with the same key (a drag, a slider pull) coalesce. */
  lastKey?: string;
  lastAt?: number;
  /**
   * When the current gesture session began (a slider's first `input`, a
   * drag's first move). While it is set, the same key keeps coalescing
   * however long the pointer pauses: one gesture, one undo step. See
   * `coalesce`.
   */
  sessionAt?: number;
}

export const clone = <T,>(items: T[]): T[] => items.map((item) => ({ ...item }));

export function chartStateOf(tab: FamilyTab): ChartState {
  return {
    persons: tab.persons,
    couples: tab.couples,
    config: tab.config,
    focusedMode: tab.focusedMode,
    overrides: tab.overrides,
    selectedId: tab.selectedId,
    notes: tab.notes,
    declaredMarkers: tab.declaredMarkers,
    weighByQuality: tab.weighByQuality,
  };
}

/** A deep-enough copy for a history entry. */
export function snapshotOf(tab: FamilyTab): Snapshot {
  return {
    persons: clone(tab.persons),
    couples: [...tab.couples],
    config: { ...tab.config },
    focusedMode: tab.focusedMode,
    overrides: { ...tab.overrides },
    selectedId: tab.selectedId,
    notes: tab.notes,
    declaredMarkers: clone(tab.declaredMarkers),
    weighByQuality: tab.weighByQuality,
    title: tab.title,
    sheet: tab.sheet,
    presetId: tab.presetId,
    familyId: tab.familyId,
    workbenchId: tab.workbenchId,
    baseline: {
      ...tab.baseline,
      persons: clone(tab.baseline.persons),
      couples: [...tab.baseline.couples],
      config: { ...tab.baseline.config },
      overrides: { ...tab.baseline.overrides },
      declaredMarkers: clone(tab.baseline.declaredMarkers ?? []),
    },
  };
}

/**
 * The coalescing key for a config change: one key per control, named by the
 * fields the patch touches.
 *
 * All sliders used to share the key `'config'`, so pulling penetrance and
 * then phenocopy within 700 ms merged into one undo step that reverted
 * together. A pull of a single slider keeps one key (sorted field names),
 * so its own continuous change still coalesces — now together with the
 * gesture-session rule below.
 */
export function configHistoryKey(patch: Partial<SolverConfig>): string {
  const fields = Object.keys(patch).sort();
  return fields.length ? `config:${fields.join(',')}` : 'config';
}

/**
 * Whether a history push should replace the present entry instead of
 * recording a new undo step.
 *
 * Coalescing is by gesture, not by wall clock: while a session is in force
 * (`sessionAt` is set — a slider's first `input`, a drag's first move), moves
 * under the same key keep merging however long the pointer pauses, so one
 * drag is one undo step however slowly it is drawn. Outside a session the
 * old `<700ms` sliding window still applies, which is the fallback for the
 * changes that have no begin/end of their own. `sessionAt` is the session's
 * start stamp (0 is stored as `undefined` by callers: a stamp of exactly 0
 * is before any epoch a session could begin in).
 */
export function coalesce(
  lastKey: string | undefined,
  lastAt: number | undefined,
  key: string | undefined,
  now: number,
  sessionAt?: number,
): boolean {
  if (!key || lastKey !== key) return false;
  if (sessionAt !== undefined && sessionAt <= (lastAt ?? 0)) return true;
  return lastAt !== undefined && now - lastAt < 700;
}

/** One live gesture session for `pushHistory`: which key it is merging under, and when it began. */
export type HistorySession = { key: string; at: number };

/**
 * End every `move:` session (a canvas drag is over): a pointerup anywhere
 * means the drag that opened the session has released, so the next drag of
 * the same person opens its own session and its own undo step (FIX-C 1).
 * Without this, `coalesce` kept merging every later move of that person for
 * the tab's lifetime. Returns a copy so the caller's map is never mutated.
 */
export function endMoveSessions(
  sessions: ReadonlyMap<string, HistorySession>,
): Map<string, HistorySession> {
  const kept = new Map<string, HistorySession>();
  for (const [tabId, session] of sessions) {
    if (!session.key.startsWith('move:')) kept.set(tabId, session);
  }
  return kept;
}

/**
 * End the sessions held under one key (a text field blurred): typing under
 * `title`/`notes` coalesces by window while the field has focus, and the
 * blur is what ends that gesture — a session keyed session survives a blur
 * of a different control untouched (FIX-C 1). Returns the same map when no
 * session held the key, so callers can skip a state write.
 */
export function endHistorySessionKey(
  sessions: ReadonlyMap<string, HistorySession>,
  key: string,
): Map<string, HistorySession> {
  let held = false;
  for (const session of sessions.values()) {
    if (session.key === key) {
      held = true;
      break;
    }
  }
  if (!held) return sessions as Map<string, HistorySession>;
  const kept = new Map<string, HistorySession>();
  for (const [tabId, session] of sessions) {
    if (session.key !== key) kept.set(tabId, session);
  }
  return kept;
}

/**
 * Forget the coalescing window of every tab whose gesture session just ended.
 *
 * Ending a session drops it from the session map, but the tab's History still
 * remembers `lastKey`/`lastAt`: two drags (or Shift+Arrow nudges) of the same
 * person less than 700 ms apart then merged into one undo step, contradicting
 * "the next gesture opens its own step" (FIX-C 1). Tabs still in a session keep
 * their window. Returns the same map when no session ended.
 */
export function clearEndedSessionWindows<
  T extends { lastKey?: string; lastAt?: number; sessionAt?: number },
>(
  histories: Map<string, T>,
  before: ReadonlyMap<string, HistorySession>,
  after: ReadonlyMap<string, HistorySession>,
): Map<string, T> {
  let next = histories;
  for (const tabId of before.keys()) {
    if (after.has(tabId)) continue;
    const history = next.get(tabId);
    if (!history) continue;
    if (next === histories) next = new Map(histories);
    next.set(tabId, {
      ...history,
      lastKey: undefined,
      lastAt: undefined,
      sessionAt: undefined,
    });
  }
  return next;
}

/**
 * The undo histories that still belong to an open tab.
 *
 * A tab closed by another window is dropped from the strip by a merge, but
 * its history entry used to stay: every entry counts as a workbench holder,
 * so the lease renewed forever and the map grew for the window's lifetime.
 * Returns the input map itself when nothing was closed.
 */
export function openTabHistories<T>(
  histories: Map<string, T>,
  openTabs: { id: string }[],
): Map<string, T> {
  const open = new Set(openTabs.map((tab) => tab.id));
  if ([...histories.keys()].every((tabId) => open.has(tabId))) return histories;
  const kept = new Map<string, T>();
  for (const [tabId, history] of histories) {
    if (open.has(tabId)) kept.set(tabId, history);
  }
  return kept;
}

/**
 * Whether an arrow key's `keyup` ends a keyboard nudge's history session
 * (cycle-2 fix 4): a Shift+Arrow nudge pushes under `move:<id>`, but the
 * session only ever ended at pointerup, so it lived for the tab's lifetime.
 * While the key is held, keydown repeats keep arriving under the live
 * session and coalesce; the keyup at release ends it, so a later separate
 * nudge - or a pointer drag of the same person - opens its own step.
 * Any other key's keyup ends nothing. Pure, tested in `appHistory.test.ts`.
 *
 * An arrow released over a text field (`inTextField` — the same typing
 * guard the global keydown uses) ends nothing (S3-3): the user is typing,
 * and releasing an arrow there must not split the step of a pointer drag
 * still in progress in the canvas. The one-argument form keeps the
 * cycle-2 behavior for keyups outside any field.
 */
export function keyupEndsMoveSession(key: string, inTextField?: boolean): boolean {
  if (inTextField) return false;
  return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown';
}
