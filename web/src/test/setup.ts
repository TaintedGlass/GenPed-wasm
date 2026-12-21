/**
 * Shared setup for every Vitest file.
 *
 * The engine and data suites still run in the node environment; only the
 * component tests opt into jsdom (a per-file `@vitest-environment` docblock),
 * so everything DOM-related here is guarded. What is left in node is a no-op.
 */
import { afterEach } from 'vitest';

afterEach(async () => {
  if (typeof window === 'undefined') return;
  // Vitest runs without `globals`, so Testing Library cannot register its own
  // cleanup: unmount every render here instead of leaking DOM between tests.
  const { cleanup } = await import('@testing-library/react');
  cleanup();
});

if (typeof window !== 'undefined') {
  // jsdom implements neither of these, and the shell's dialogs use both:
  // `lockBodyScroll` restores the scroll position, the workspace tabs move
  // focus on the next frame, and the command palette scrolls its active row
  // into view.
  if (!window.matchMedia) {
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList;
  }
  if (!window.requestAnimationFrame) {
    window.requestAnimationFrame = (callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(performance.now()), 0);
    window.cancelAnimationFrame = (id: number) => window.clearTimeout(id);
  }
  if (!window.scrollTo) {
    window.scrollTo = (() => {}) as typeof window.scrollTo;
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
  // jsdom does no layout, so `offsetParent` is always null and the dialogs'
  // "is this control visible" filter would treat every control as hidden.
  // Reporting the parent element keeps attached controls visible; a detached
  // element still has no parent, so it stays filterable-out.
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      return this.parentElement;
    },
  });
  if (!globalThis.ResizeObserver) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
  }
}
