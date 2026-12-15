/**
 * How long a notice stays on screen.
 *
 * A confirmation is transient: it says something happened, and the screen has
 * already changed to prove it. An error is not: it says something did *not*
 * happen, and the user may need to read it, act on it, or copy it somewhere.
 * Errors therefore stay until dismissed; only confirmations time out.
 */
export const NOTICE_TIMEOUT_MS = 4200;

export function autoDismisses(kind: 'ok' | 'error'): boolean {
  return kind === 'ok';
}

/** How long this notice lives, or null when it waits to be dismissed. */
export function noticeLifetime(kind: 'ok' | 'error'): number | null {
  return autoDismisses(kind) ? NOTICE_TIMEOUT_MS : null;
}
