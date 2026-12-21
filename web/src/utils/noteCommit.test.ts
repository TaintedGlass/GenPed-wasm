import { describe, expect, it, vi } from 'vitest';
import {
  createNoteCommitQueue,
  flushNoteBeforeUnload,
  noteDraftIsCurrent,
  type NoteTimers,
} from './noteCommit';

/** A hand-driven clock: nothing runs until `fire` is called. */
function manualTimers(): { timers: NoteTimers; fire: () => void; armed: () => number } {
  let next = 1;
  const runs = new Map<number, () => void>();
  return {
    timers: {
      set: (run) => {
        const id = next++;
        runs.set(id, run);
        return id;
      },
      clear: (handle) => void runs.delete(handle as number),
    },
    fire: () => {
      const first = [...runs.entries()][0];
      if (first === undefined) return;
      const [id, run] = first;
      runs.delete(id);
      run();
    },
    armed: () => runs.size,
  };
}

describe('the notebook commit queue', () => {
  it('commits the newest draft once when the delay elapses', () => {
    const clock = manualTimers();
    const queue = createNoteCommitQueue(250, clock.timers);
    const commit = vi.fn();
    queue.schedule({ chartId: 'chart-a', html: '<b>one</b>' }, commit);
    queue.schedule({ chartId: 'chart-a', html: '<b>two</b>' }, commit);
    // Re-scheduling replaces the timer, so a burst is one commit.
    expect(clock.armed()).toBe(1);
    clock.fire();
    expect(commit).toHaveBeenCalledExactlyOnceWith('<b>two</b>');
    expect(queue.pending()).toBeNull();
  });

  it('flushes a pending draft instead of dropping it', () => {
    const clock = manualTimers();
    const queue = createNoteCommitQueue(250, clock.timers);
    const commit = vi.fn();
    queue.schedule({ chartId: 'chart-a', html: 'typed' }, commit);
    expect(queue.flush()).toBe(true);
    expect(commit).toHaveBeenCalledExactlyOnceWith('typed');
    // Nothing is left armed or pending: a second flush is a no-op.
    expect(clock.armed()).toBe(0);
    expect(queue.flush()).toBe(false);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('flushes with the writer captured for the chart the draft came from', () => {
    const clock = manualTimers();
    const queue = createNoteCommitQueue(250, clock.timers);
    const writeA = vi.fn();
    const writeB = vi.fn();
    // The user typed in A; the debounce is still pending when the notebook
    // switches to B. The queue carries A's own writer, not B's.
    queue.schedule({ chartId: 'chart-a', html: 'A text' }, writeA);
    queue.flush();
    expect(writeA).toHaveBeenCalledExactlyOnceWith('A text');
    expect(writeB).not.toHaveBeenCalled();
    queue.schedule({ chartId: 'chart-b', html: 'B text' }, writeB);
    queue.flush();
    expect(writeB).toHaveBeenCalledExactlyOnceWith('B text');
  });

  it('drops the draft when an external change supersedes it', () => {
    const clock = manualTimers();
    const queue = createNoteCommitQueue(250, clock.timers);
    const commit = vi.fn();
    queue.schedule({ chartId: 'chart-a', html: 'stale' }, commit);
    queue.cancel();
    expect(queue.pending()).toBeNull();
    expect(clock.armed()).toBe(0);
    expect(queue.flush()).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  });

  it('commits the pending note before persisting on the unload path', () => {
    // The pagehide probe: the marker was typed, the debounce had not fired, and
    // the tab flush in the same event would otherwise write the old state.
    const clock = manualTimers();
    const queue = createNoteCommitQueue(250, clock.timers);
    let latestTabs = ['<p>before</p>'];
    let persisted: string[] | null = null;
    queue.schedule({ chartId: 'chart-a', html: '<p>typed marker</p>' }, (html) => {
      latestTabs = [html];
    });
    flushNoteBeforeUnload(queue, () => {
      persisted = [...latestTabs];
    });
    expect(persisted).toEqual(['<p>typed marker</p>']);
    // The commit is not left armed to run a second time.
    expect(clock.armed()).toBe(0);
  });

  it('still persists when no note is pending', () => {
    const clock = manualTimers();
    const queue = createNoteCommitQueue(250, clock.timers);
    const persist = vi.fn();
    flushNoteBeforeUnload(queue, persist);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('drops a draft only when the same chart’s note was replaced', () => {
    // Typing does not change the prop: the draft is still current.
    expect(noteDraftIsCurrent('chart-a', '<p>base</p>', 'chart-a', '<p>base</p>')).toBe(true);
    // Undo/redo replaced the note under the pending draft.
    expect(noteDraftIsCurrent('chart-a', '<p>base</p>', 'chart-a', '<p>restored</p>')).toBe(false);
    // A chart switch flushes the draft into the chart it belongs to.
    expect(noteDraftIsCurrent('chart-a', '<p>base</p>', 'chart-b', '<p>other</p>')).toBe(true);
  });
});
