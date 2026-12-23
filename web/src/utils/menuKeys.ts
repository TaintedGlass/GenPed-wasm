/**
 * Keyboard behaviour shared by every menu in the app.
 *
 * The rule is one rule: focus moves into the menu when it opens, the arrow
 * keys walk the items and wrap, Home and End jump to the edges, and Escape
 * closes and returns to the trigger. Tab also closes, but focus is parked on
 * the trigger first so the next Tab moves on from there instead of restarting
 * at the top of the page. The pure part is separated from the hook so it can
 * be tested without a DOM.
 */
import { useEffect, useRef, type RefObject } from 'react';

export type MenuKeyAction =
  | { type: 'focus'; index: number }
  | { type: 'close'; restoreFocus: boolean }
  | { type: 'none' };

export function menuKeyAction(key: string, index: number, count: number): MenuKeyAction {
  if (key === 'Escape') return { type: 'close', restoreFocus: true };
  if (key === 'Tab') return { type: 'close', restoreFocus: false };
  if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') {
    return { type: 'none' };
  }
  if (count === 0) return { type: 'focus', index: 0 };
  switch (key) {
    case 'ArrowDown':
      return { type: 'focus', index: index < 0 ? 0 : (index + 1) % count };
    case 'ArrowUp':
      return { type: 'focus', index: index < 0 ? count - 1 : (index - 1 + count) % count };
    case 'Home':
      return { type: 'focus', index: 0 };
    default:
      return { type: 'focus', index: count - 1 };
  }
}

const ITEM_SELECTOR = [
  '[role="menuitem"]:not([disabled])',
  '[role="menuitemradio"]:not([disabled])',
  '[role="menuitemcheckbox"]:not([disabled])',
  'button:not([disabled])',
].join(', ');

function itemsOf(menu: HTMLElement | null): HTMLElement[] {
  if (!menu) return [];
  return Array.from(menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR));
}

export interface MenuKeyboardOptions {
  open: boolean;
  onClose: () => void;
  menuRef: RefObject<HTMLElement | null>;
  triggerRef?: RefObject<HTMLElement | null>;
}

export function useMenuKeyboard({
  open,
  onClose,
  menuRef,
  triggerRef,
}: MenuKeyboardOptions): void {
  // The close callback is usually an inline arrow; keeping it in a ref stops a
  // parent re-render from re-running the effect and stealing focus back to the
  // first item while the user is reading the menu.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const items = itemsOf(menu);
    let hadFocus = false;
    const noteFocus = () => {
      hadFocus = true;
    };
    menu?.addEventListener('focusin', noteFocus);
    items[0]?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      // A handler that already acted on this key (an outer trap or a nested
      // menu) has prevented the default; acting again would double-step.
      if (event.defaultPrevented) return;
      const index = items.indexOf(document.activeElement as HTMLElement);
      const action = menuKeyAction(event.key, index, items.length);
      if (action.type === 'focus') {
        event.preventDefault();
        items[action.index]?.focus();
      } else if (action.type === 'close') {
        const trigger = triggerRef?.current ?? null;
        // The menu unmounts as it closes, so a Tab let through would continue
        // from <body> and restart at the top of the page. Park focus on the
        // trigger first: Escape stays there, Tab moves on from it next press.
        if (action.restoreFocus || trigger) event.preventDefault();
        closeRef.current();
        trigger?.focus();
      }
    };

    menu?.addEventListener('keydown', onKeyDown);
    return () => {
      menu?.removeEventListener('keydown', onKeyDown);
      menu?.removeEventListener('focusin', noteFocus);
      // A close that did not come from a key (scroll, resize, an outside
      // click) unmounts the menu with focus inside it: by the time this cleanup
      // runs the item is gone and activeElement has dropped to <body>. Hand
      // focus back to the trigger unless another control already took it.
      const active = document.activeElement;
      if (hadFocus && (!active || active === document.body)) {
        triggerRef?.current?.focus();
      }
    };
  }, [open, menuRef, triggerRef]);
}
