import { afterEach, describe, expect, it, vi } from 'vitest';
import { lockBodyScroll, neighbourIndex, nextTabIndex } from './dialogFocus';

describe('nextTabIndex', () => {
  it('walks forward and wraps', () => {
    expect(nextTabIndex(3, 0, false)).toBe(1);
    expect(nextTabIndex(3, 2, false)).toBe(0);
  });

  it('walks backward and wraps', () => {
    expect(nextTabIndex(3, 1, true)).toBe(0);
    expect(nextTabIndex(3, 0, true)).toBe(2);
  });

  it('pulls focus in when it starts outside', () => {
    expect(nextTabIndex(3, -1, false)).toBe(0);
    expect(nextTabIndex(3, -1, true)).toBe(2);
  });

  it('has nowhere to go in an empty dialog', () => {
    expect(nextTabIndex(0, -1, false)).toBe(-1);
  });
});

describe('neighbourIndex', () => {
  it('focuses the row that took the deleted one’s place', () => {
    expect(neighbourIndex(0, 3)).toBe(0);
    expect(neighbourIndex(1, 3)).toBe(1);
  });

  it('falls back to the new last row when the last one was deleted', () => {
    expect(neighbourIndex(2, 2)).toBe(1);
    expect(neighbourIndex(5, 2)).toBe(1);
  });

  it('has nowhere to focus when no row remains', () => {
    expect(neighbourIndex(0, 0)).toBe(-1);
  });
});

/**
 * A fake body/window pair standing in for the dialog owners' DOM surface:
 * the style bag, the scroll position, and scrollTo/requestAnimationFrame.
 * `scrollTo` records every call, like the real one recording the position it
 * lands on.
 */
function fakeDom(scrollY: number) {
  const style: Record<string, string> = {};
  const scrolls: [number, number][] = [];
  const frames: (() => void)[] = [];
  const body = { style } as unknown as HTMLElement;
  const win = {
    scrollY,
    scrollTo: (x: number, y: number) => {
      scrolls.push([x, y]);
      win.scrollY = y;
    },
  } as unknown as Window & { scrollY: number };
  vi.stubGlobal('document', { body });
  vi.stubGlobal('window', win);
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
    frames.push(callback);
    return frames.length;
  });
  return { style, scrolls, frames, win };
}

describe('lockBodyScroll', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fixes the body at the scroll position and restores it on unlock', () => {
    const dom = fakeDom(120);
    const unlock = lockBodyScroll();
    expect(dom.style).toEqual({ overflow: 'hidden', position: 'fixed', top: '-120px', width: '100%' });

    unlock();
    expect(dom.style).toEqual({ overflow: '', position: '', top: '', width: '' });
    // Restored immediately, then again in the next frame (the shell's clamp
    // guard): the position is re-applied after the dialog leaves the height.
    expect(dom.scrolls).toEqual([[0, 120]]);
    dom.frames.forEach((frame) => frame());
    expect(dom.scrolls).toEqual([
      [0, 120],
      [0, 120],
    ]);
  });

  it('does not unlock while another lock is still held', () => {
    const dom = fakeDom(40);
    const first = lockBodyScroll();
    const second = lockBodyScroll();
    // The second lock must not re-fix the body at the (now zero) scroll
    // position the first lock left behind.
    expect(dom.style.top).toBe('-40px');

    first();
    expect(dom.style.position).toBe('fixed');
    expect(dom.scrolls).toEqual([]);

    second();
    expect(dom.style.position).toBe('');
    expect(dom.scrolls).toEqual([[0, 40]]);
  });

  it('tolerates a double unlock', () => {
    const dom = fakeDom(10);
    const unlock = lockBodyScroll();
    unlock();
    unlock();
    expect(dom.style.position).toBe('');
    expect(dom.scrolls).toEqual([[0, 10]]);
  });

  it('locks again from the new scroll position after a full unlock', () => {
    const dom = fakeDom(0);
    lockBodyScroll()();
    dom.win.scrollY = 300;
    const unlock = lockBodyScroll();
    expect(dom.style.top).toBe('-300px');
    unlock();
    expect(dom.scrolls).toEqual([
      [0, 0],
      [0, 300],
    ]);
  });
});
