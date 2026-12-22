/**
 * A one-slot bridge from app-level commands to the mounted canvas viewport.
 *
 * The command palette lives in the app shell and the viewport lives inside
 * `PedigreeCanvas`; neither imports the other. The canvas registers one
 * handler while it is mounted, and a command that runs before the canvas
 * exists (a workspace switch, a test that jumps first) is kept as a pending
 * request and delivered on registration instead of being dropped.
 *
 * Deliberately tiny: this carries "show me this person", nothing else. Every
 * edit still goes through the app's own edit functions.
 */
export type CanvasReveal = (personId: string) => void;

let handler: CanvasReveal | null = null;
let pending: string | null = null;

/**
 * Register the mounted canvas's reveal function. Returns a cleanup that only
 * clears the slot if this registration is still the current one, so an
 * unmounting canvas cannot unregister the canvas that replaced it.
 */
export function registerCanvasReveal(next: CanvasReveal): () => void {
  handler = next;
  if (pending !== null) {
    const personId = pending;
    pending = null;
    next(personId);
  }
  return () => {
    if (handler === next) handler = null;
  };
}

/** Centre the canvas on a person, now or as soon as a canvas registers. */
export function revealPersonOnCanvas(personId: string): void {
  if (handler) {
    handler(personId);
    return;
  }
  pending = personId;
}

/** Test helper: drop the registration and any pending request. */
export function resetCanvasReveal(): void {
  handler = null;
  pending = null;
}
