/**
 * The palette-to-canvas reveal bridge: one handler, one pending request, and
 * ownership that survives a canvas being replaced by the next one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerCanvasReveal, resetCanvasReveal, revealPersonOnCanvas } from './canvasReveal';

describe('canvasReveal', () => {
  afterEach(() => resetCanvasReveal());

  it('delivers a request straight to the registered canvas', () => {
    const reveal = vi.fn();
    registerCanvasReveal(reveal);
    revealPersonOnCanvas('p1');
    expect(reveal).toHaveBeenCalledWith('p1');
  });

  it('keeps a request made before a canvas exists and delivers it on registration', () => {
    revealPersonOnCanvas('p2');
    const reveal = vi.fn();
    registerCanvasReveal(reveal);
    expect(reveal).toHaveBeenCalledWith('p2');
    // The pending request is consumed once.
    revealPersonOnCanvas('p3');
    expect(reveal).toHaveBeenCalledTimes(2);
    expect(reveal).toHaveBeenLastCalledWith('p3');
  });

  it('drops the registration on cleanup, so a later request is not lost', () => {
    const first = vi.fn();
    const unregister = registerCanvasReveal(first);
    unregister();
    revealPersonOnCanvas('p4');
    const second = vi.fn();
    registerCanvasReveal(second);
    expect(second).toHaveBeenCalledWith('p4');
    expect(first).not.toHaveBeenCalled();
  });

  it('lets only the current canvas unregister itself', () => {
    const first = vi.fn();
    const unregisterFirst = registerCanvasReveal(first);
    const second = vi.fn();
    registerCanvasReveal(second);
    // The first canvas unmounts after the second one mounted: its cleanup
    // must not clear the live registration.
    unregisterFirst();
    revealPersonOnCanvas('p5');
    expect(second).toHaveBeenCalledWith('p5');
    expect(first).not.toHaveBeenCalled();
  });
});
