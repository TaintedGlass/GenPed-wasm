/**
 * The notebook's debounced commit.
 *
 * Typing schedules a commit of the editor's HTML; closing the notebook,
 * unmounting it or hiding the page flushes it instead of losing the last
 * keystrokes. A draft remembers the chart it was typed into together with the
 * callback that writes there, so a flush after a tab switch can never write one
 * chart's note into another. Kept free of React and the DOM so the drop/flush
 * rules are tested directly.
 */
export interface NoteDraft {
  /** The chart the text belongs to. */
  chartId: string;
  /** The editor's HTML at the time of the edit. */
  html: string;
}

export interface PendingNote {
  draft: NoteDraft;
  commit: (html: string) => void;
}

export interface NoteCommitQueue {
  /** Replace any pending draft with this one. */
  schedule(draft: NoteDraft, commit: (html: string) => void): void;
  /** Commit the pending draft now, if any; returns whether it did. */
  flush(): boolean;
  /** Drop the pending draft (an external change replaced the note). */
  cancel(): void;
  /** The draft waiting to be committed, for callers and tests. */
  pending(): NoteDraft | null;
}

/** The timer operations, injectable so the queue can be tested without a clock. */
export interface NoteTimers {
  set: (run: () => void, delay: number) => unknown;
  clear: (handle: unknown) => void;
}

const defaultTimers: NoteTimers = {
  set: (run, delay) => setTimeout(run, delay),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createNoteCommitQueue(
  delay: number,
  timers: NoteTimers = defaultTimers,
): NoteCommitQueue {
  let timer: unknown = null;
  let pending: PendingNote | null = null;

  const clearTimer = () => {
    if (timer === null) return;
    timers.clear(timer);
    timer = null;
  };
  const take = (): PendingNote | null => {
    clearTimer();
    const taken = pending;
    pending = null;
    return taken;
  };

  return {
    schedule(draft, commit) {
      pending = { draft, commit };
      clearTimer();
      timer = timers.set(() => {
        timer = null;
        const taken = pending;
        pending = null;
        if (taken) taken.commit(taken.draft.html);
      }, delay);
    },
    flush() {
      const taken = take();
      if (!taken) return false;
      taken.commit(taken.draft.html);
      return true;
    },
    cancel() {
      pending = null;
      clearTimer();
    },
    pending() {
      return pending?.draft ?? null;
    },
  };
}

/**
 * Whether a pending draft still describes the note it was typed into.
 *
 * A chart switch is not a reason to drop it: the draft is flushed into the
 * chart it belongs to. But if the same chart's note was replaced from outside
 * (undo/redo), writing the draft would undo that change.
 */
export function noteDraftIsCurrent(
  draftChartId: string,
  draftBaseHtml: string,
  chartId: string,
  html: string,
): boolean {
  return draftChartId !== chartId || draftBaseHtml === html;
}

/**
 * Flush a pending note, then persist the chart state the commit just wrote.
 *
 * A hidden page can be frozen before React renders the commit, so the unload
 * path must not leave persistence to the debounced tab write: the commit runs
 * first, and the caller persists the state it synchronously updated.
 */
export function flushNoteBeforeUnload(queue: NoteCommitQueue, persist: () => void): void {
  queue.flush();
  persist();
}
