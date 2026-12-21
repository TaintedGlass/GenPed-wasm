/**
 * Focus behaviour for a modal dialog that is not owned by the app shell.
 *
 * The shell traps focus for its own dialogs; a dialog rendered deep inside a
 * workspace (the dataset library's delete confirmation) needs the same three
 * rules: focus moves in when it opens, Tab cycles inside it, Escape closes it,
 * and focus returns to the opener when it closes. The index arithmetic is pure
 * so it is tested without a DOM; the hook itself is browser-only.
 * `lockBodyScroll` below is the app shell modal's body scroll-lock, extracted
 * for dialogs rendered inside a workspace.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { at } from './at';

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  // The notebook's editor is a contentEditable div, the dialog's main control.
  // Without it here, one Tab out of the editor made it unreachable by keyboard.
  // The app shell's own trap already lists it.
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * The item Tab should land on, wrapping at both ends.
 *
 * `current` is -1 when focus is outside the list: forward goes to the first
 * item and backward to the last. Returns -1 for an empty list.
 */
export function nextTabIndex(count: number, current: number, shift: boolean): number {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) return shift ? count - 1 : 0;
  return (current + (shift ? -1 : 1) + count) % count;
}

/**
 * The row to focus after row `removedAt` disappeared from a list that now has
 * `remaining` rows.
 *
 * The opener of a delete confirmation is the row's own button, so confirming
 * the delete removes the element focus came from. Rather than dropping focus
 * to the body, the next row takes it; the last row falls back to its new last
 * neighbour. -1 means there is nothing left to focus.
 */
export function neighbourIndex(removedAt: number, remaining: number): number {
  if (remaining <= 0) return -1;
  return Math.max(0, Math.min(removedAt, remaining - 1));
}

/**
 * The element to restore focus to when a dialog closes: the tracked opener
 * while it is still in the document, else the caller's fallback.
 *
 * The tracked opener can be gone by cleanup time without anyone removing the
 * dialog's trigger deliberately: a portalled context-menu item that launched
 * the dialog unmounts as the dialog opens (Rename), and an empty-state
 * button unmounts when the workspace it opened the dialog from swaps to its
 * populated state (a committed import). Restoring such an opener is a silent
 * no-op that drops focus to `<body>`; picking the fallback instead keeps the
 * keyboard where the user was working. `null` means neither is connected, so
 * the caller leaves focus where the browser puts it. Pure over `isConnected`.
 */
export function pickRestoreTarget(
  tracked: HTMLElement | null | undefined,
  fallback: HTMLElement | null | undefined,
): HTMLElement | null {
  if (tracked?.isConnected) return tracked;
  if (fallback?.isConnected) return fallback;
  return null;
}

/**
 * How many callers currently hold the body scroll lock, and the scroll
 * position the outermost lock fixed the body at. Module state, so overlapping
 * locks (a workspace dialog opened over a shell dialog) share one lock: only
 * the outermost lock touches the body styles, and only the last release
 * restores them.
 */
let scrollLockCount = 0;
let lockedScrollY = 0;

/**
 * Stop the page scrolling behind a modal, and return the unlock.
 *
 * This is the app shell's modal scroll-lock (App.tsx's `modalOpen` effect),
 * verbatim: the body is fixed at the current scroll position so the page
 * cannot move under the dialog, and on release the styles clear and the
 * position is restored once immediately and again in the next frame, because
 * the dialog was part of the document height and the post-close page would
 * otherwise clamp the position. Refcounted: a second lock while one is held
 * is a no-op (re-fixing would read the frozen `scrollY` of 0 and lose the
 * position), and the body is only freed when the last holder releases.
 * Double-releasing one lock is a no-op.
 */
export function lockBodyScroll(): () => void {
  if (scrollLockCount === 0) {
    lockedScrollY = window.scrollY;
    document.body.style.overflow = 'hidden';
    document.body.style.position = 'fixed';
    document.body.style.top = `-${lockedScrollY}px`;
    document.body.style.width = '100%';
  }
  scrollLockCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    scrollLockCount -= 1;
    if (scrollLockCount > 0) return;
    document.body.style.overflow = '';
    document.body.style.position = '';
    document.body.style.top = '';
    document.body.style.width = '';
    window.scrollTo(0, lockedScrollY);
    // The dialog was part of the document height; restoring in the next
    // frame avoids clamping the position to the shorter, post-close page.
    requestAnimationFrame(() => window.scrollTo(0, lockedScrollY));
  };
}

/**
 * Trap focus in `dialogRef` while `open`, and close on Escape.
 *
 * The close callback is kept in a ref so a re-render with a new inline arrow
 * does not re-run the effect and steal focus back to the first control.
 * `restoreFallback` is only consulted when the opener is gone (a row deleted
 * by the dialog itself); it should find a sensible neighbour.
 */
export function useDialogFocus(
  open: boolean,
  dialogRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  restoreFallback?: () => HTMLElement | null,
): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const fallbackRef = useRef(restoreFallback);
  fallbackRef.current = restoreFallback;

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    const previous = typeof document !== 'undefined' ? document.activeElement : null;
    const focusable = (): HTMLElement[] =>
      dialog
        ? [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
            (element) => element.offsetParent !== null || element === document.activeElement,
          )
        : [];
    // A dialog whose own content already took focus (an autofocused field, the
    // notebook's editor) keeps it; stealing it back would undo that.
    if (dialog && !dialog.contains(document.activeElement)) focusable()[0]?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        // Once this dialog has handled Escape, no outer handler should act on
        // it: the shell's window handler would close the dialog a second time,
        // bypassing its own guards (the import wizard's busy check and discard
        // confirmation).
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      // Another trap on the same dialog may have handled Tab first (the shell
      // also traps the import wizard). Moving focus again would undo its wrap.
      if (event.defaultPrevented) return;
      const items = focusable();
      const index = items.indexOf(document.activeElement as HTMLElement);
      const next = nextTabIndex(items.length, index, event.shiftKey);
      if (next < 0) return;
      event.preventDefault();
      at(items, next).focus();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      // `document.body` is "connected" but focusing it is a no-op, so it is
      // not an opener: with nothing focused at open (a non-focusable click
      // target, or Safari not focusing a clicked button) the fallback is the
      // only way to keep the keyboard where the user was working.
      const opener =
        previous instanceof HTMLElement && previous !== document.body ? previous : null;
      if (opener?.isConnected) {
        opener.focus();
        return;
      }
      // The opener itself was removed (the confirmed delete): focus the
      // nearest remaining row instead of dropping to the body.
      fallbackRef.current?.()?.focus();
    };
  }, [open, dialogRef]);
}
