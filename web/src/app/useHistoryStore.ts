import { useEffect, useRef } from 'react';
import {
  clearEndedSessionWindows,
  coalesce,
  endHistorySessionKey,
  endMoveSessions,
  keyupEndsMoveSession,
  openTabHistories,
  snapshotOf,
  type History,
  type HistorySession,
  type Snapshot,
} from './history';
import { notebookFocusOutEndsNotesSession } from './dom';
import { droppedWorkbenches } from '../utils/workbench';
import type { FamilyTab } from '../utils/tabs';

/**
 * The undo/redo histories, one per tab, plus the gesture sessions that decide
 * how consecutive edits coalesce into a single undo step.
 *
 * It owns only the maps and the pure bookkeeping around them; what an undo
 * means for the tab strip is the caller's (see `useChartEdits`).
 */
export function useHistoryStore() {
  // Undo and redo belong to the chart, so each tab keeps its own history.
  const histories = useRef(new Map<string, History>());

  /**
   * Rewrite the title every undo entry of one tab restores.
   *
   * A rename outside `commitChart` (the library's Rename dialog, or a rename
   * adopted from another window) changes the tab and its baseline but leaves
   * the history snapshots carrying the old title. The next Ctrl+Z would then
   * spread an old Snapshot back over the tab, reverting the visible title
   * while `familyId` still names the renamed family, and a later save would
   * write the old name over the rename.
   */
  const retitleHistory = (tabId: string, title: string) => {
    const history = histories.current.get(tabId);
    if (!history) return;
    const withTitle = (entry: Snapshot): Snapshot => ({
      ...entry,
      title,
      baseline: { ...entry.baseline, title },
    });
    histories.current.set(tabId, {
      ...history,
      past: history.past.map(withTitle),
      present: withTitle(history.present),
      future: history.future.map(withTitle),
      lastKey: undefined,
      lastAt: undefined,
    });
  };

  /** Forget undo history for tabs a merge closed; keep every open one. */
  const pruneClosedHistories = (openTabs: FamilyTab[]) => {
    histories.current = openTabHistories(histories.current, openTabs);
  };

  /**
   * Gesture sessions for history coalescing.
   *
   * A slider pull is one gesture: its first `input` opens a session under
   * the control's key, and the session ends when the control changes or
   * blurs (see the capture listeners below). While a session is in force,
   * further moves under the same key merge into the one undo step however
   * long the pointer pauses — the wall clock no longer splits a slow drag
   * or a thoughtful slider pull. Outside a session the `<700ms` window in
   * `coalesce` still rules, which covers the changes with no begin/end.
   *
   * The invariant is "session ends at gesture end", and every keyed gesture
   * has an end the shell can hear (FIX-C 1):
   * - sliders/numbers: `change`/`focusout` on the inspector control;
   * - canvas drags (`move:<id>`): a capture-phase `pointerup` anywhere (the
   *   canvas captures the pointer on the SVG, but a window listener still
   *   sees it; `pointercancel` ends an interrupted drag the same way);
   * - keyboard nudges (`move:<id>` from Shift+Arrow): the arrow key's
   *   capture-phase `keyup` - held-key repeats coalesce under the live
   *   session, and the release ends it, so a later nudge or drag of the
   *   same person opens its own step (cycle-2 fix 4). An arrow released
   *   over a text field ends nothing (S3-3, the global keydown's typing
   *   guard): typing must not split a pointer drag's step. And if the
   *   window blurs or hides while the key is still held, the keyup is
   *   lost off-window, so `blur`/`visibilitychange(hidden)` end the
   *   session as the fallback (S3-3);
   * - text fields (`title`, `notes`): their `focusout` (chart-name input
   *   included — it sits outside `.inspector-column`, so the listener scope
   *   covers the chart header too).
   * Without the drag end, a `move:` session lived for the tab's lifetime and
   * every later drag of that person merged into the first drag's undo step.
   */
  const historySessions = useRef(new Map<string, HistorySession>());

  /**
   * End gesture sessions and close the coalescing window they held open.
   *
   * The session map alone was not enough: `endMoveSessions` and
   * `endHistorySessionKey` drop the session, but the tab's History kept
   * `lastKey`/`lastAt`, so a second drag (or nudge) of the same person within
   * 700 ms still merged into the finished gesture's undo step. Ending a
   * session means the gesture is over: clear its window so the next one opens
   * its own step (FIX-C 1).
   */
  const endSessions = (
    end: (sessions: Map<string, HistorySession>) => Map<string, HistorySession>,
  ) => {
    const before = historySessions.current;
    const after = end(before);
    histories.current = clearEndedSessionWindows(histories.current, before, after);
    historySessions.current = after;
  };

  useEffect(() => {
    const end = (event: FocusEvent | PointerEvent) => {
      const target = event.target as HTMLElement | null;
      // A control change is a session boundary for every range/number input
      // in the inspector, whichever one the gesture touched.
      if (target?.closest('.inspector-column') && target.matches('input[type="range"], input[type="number"]')) {
        endSessions(() => new Map());
        return;
      }
      // A text blur ends that field's own keyed session (title/notes typing):
      // the chart-name input lives in the header, outside the inspector, so
      // its scope is the chart head — and a blur of any other field (search
      // boxes, dialogs) ends nothing.
      if (target?.closest('.chart-head, .inspector-column') && target.matches('input, textarea, [contenteditable="true"]')) {
        endSessions((sessions) => endHistorySessionKey(sessions, 'title'));
        endSessions((sessions) => endHistorySessionKey(sessions, 'notes'));
      }
      // FINAL-FIX-STORAGE 3: the notebook editor (`.notebook-editor` inside
      // `.notebook-scroll`) is outside both scopes above, so the `notes`
      // session never ended and every note edit for the tab's lifetime
      // coalesced into one undo step. A focusout from anywhere inside
      // `.notebook` ends it: two separated note edits are two undo steps.
      if (notebookFocusOutEndsNotesSession(target)) {
        endSessions((sessions) => endHistorySessionKey(sessions, 'notes'));
      }
    };
    const onPointerUp = () => {
      // A drag released: end the `move:` sessions (see `endMoveSessions`).
      endSessions(endMoveSessions);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      // Shift+Arrow nudges push `move:<id>` sessions (the canvas's onMove);
      // only keydown ever fires for them while the key is held, so without
      // this the session lived for the tab's lifetime and merged every
      // later nudge - and any later pointer drag of that person - into
      // step one. Held-key repeats still coalesce under the live session;
      // the keyup at release ends it (cycle-2 fix 4). Any other key ends
      // nothing: a pointer drag's session must survive unrelated keyups.
      // An arrow released over a text field ends nothing (S3-3): the same
      // typing guard as the global keydown (input/textarea/select/
      // contentEditable) — typing must not split a pointer drag's step.
      const target = event.target as HTMLElement | null;
      const typing = Boolean(
        target &&
          typeof target.closest === 'function' &&
          target.closest('input, textarea, select, [contenteditable="true"]'),
      );
      if (keyupEndsMoveSession(event.key, typing)) {
        endSessions(endMoveSessions);
      }
    };
    // S3-3: a key held through a window blur (Alt-Tab, a click away) loses
    // its keyup off-window, so the session would stay open and later
    // nudges/drags of that person would coalesce into the stale step
    // forever. Blur and hiding are the gesture's real end when the keyup
    // never arrives here.
    const onBlur = () => {
      endSessions(endMoveSessions);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') onBlur();
    };
    const onFocusOut = (event: FocusEvent) => end(event);
    const onChange = (event: Event) => end(event as unknown as PointerEvent);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('change', onChange, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerUp, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('change', onChange, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerUp, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const pushHistory = (tab: FamilyTab, next: Snapshot, key?: string): string[] => {
    const existing = histories.current.get(tab.id) ?? {
      past: [],
      present: snapshotOf(tab),
      future: [],
    };
    const before = [...histories.current.values()];
    const now = Date.now();
    const session = historySessions.current.get(tab.id);
    const sessionAt = session && session.key === key ? session.at : undefined;
    const merging = coalesce(existing.lastKey, existing.lastAt, key, now, sessionAt);
    // A fresh step under a session key starts its session now: the first
    // `input` of a pull is what opens the gesture, and the session then
    // carries this push and every later move of the pull. While a session
    // is in force for this key, its start is what lets the merge test see
    // the gesture is still running however long the pause.
    if (key && !merging && (sessionAt === undefined || sessionAt > now)) {
      historySessions.current.set(tab.id, { key, at: now });
    }
    if (merging) {
      histories.current.set(tab.id, {
        ...existing,
        present: next,
        lastAt: now,
        sessionAt: existing.sessionAt ?? sessionAt,
        future: [],
      });
    } else {
      histories.current.set(tab.id, {
        past: [...existing.past, existing.present].slice(-80),
        present: next,
        future: [],
        lastKey: key,
        lastAt: now,
        // Carried from the session while one is in force for this key, so
        // the merge test above knows the gesture is still running. A push
        // with no session in force leaves it unset and the window rules.
        sessionAt: sessionAt !== undefined ? sessionAt : key ? now : undefined,
      });
    }
    return droppedWorkbenches(before, histories.current.values());
  };

  return {
    histories,
    retitleHistory,
    pruneClosedHistories,
    endSessions,
    pushHistory,
  };
}
