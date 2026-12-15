/**
 * Keyboard behaviour shared by every menu in the app.
 *
 * The rule is one rule: focus moves into the menu when it opens, the arrow
 * keys walk the items and wrap, Home and End jump to the edges, Escape closes
 * and returns to the trigger, and Tab closes but is allowed to move on. The
 * pure part is separated from the hook so it can be tested without a DOM.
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
    items[0]?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      const index = items.indexOf(document.activeElement as HTMLElement);
      const action = menuKeyAction(event.key, index, items.length);
      if (action.type === 'focus') {
        event.preventDefault();
        items[action.index]?.focus();
      } else if (action.type === 'close') {
        if (action.restoreFocus) event.preventDefault();
        closeRef.current();
        if (action.restoreFocus) triggerRef?.current?.focus();
      }
    };

    menu?.addEventListener('keydown', onKeyDown);
    return () => menu?.removeEventListener('keydown', onKeyDown);
  }, [open, menuRef, triggerRef]);
}
