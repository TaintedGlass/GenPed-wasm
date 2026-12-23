import { Fragment, useEffect, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { Person } from '../../types/genetics';
import { useMenuKeyboard } from '../../utils/menuKeys';

/**
 * What a node's context menu can ask the app to do.
 *
 * The menu owns the vocabulary and the labels; the app owns the edits. The
 * handler that consumes these actions maps each one onto the same functions
 * the inspector uses (`addPartner`, `addChild`, `updatePerson`, `deletePerson`,
 * link mode), so the menu is a second entry point, never a second
 * implementation.
 */
export type NodeMenuAction =
  | 'add-partner'
  | 'add-child'
  | 'toggle-affected'
  | 'toggle-carrier'
  | 'toggle-deceased'
  | 'link'
  | 'delete';

export interface NodeMenuEntry {
  action: NodeMenuAction;
  label: string;
  /** Draw a rule above this entry, grouping the menu into families of actions. */
  startsGroup?: boolean;
  danger?: boolean;
}

/**
 * The menu, in the roadmap's order: two adds, three state toggles, then the
 * relationship entry and the destructive one. Exported so a test can assert
 * the rendered set against the one list.
 */
export const NODE_MENU_ENTRIES: readonly NodeMenuEntry[] = [
  { action: 'add-partner', label: 'Add partner' },
  { action: 'add-child', label: 'Add child' },
  { action: 'toggle-affected', label: 'Toggle affected', startsGroup: true },
  { action: 'toggle-carrier', label: 'Toggle known carrier' },
  { action: 'toggle-deceased', label: 'Toggle deceased' },
  { action: 'link', label: 'Link to…', startsGroup: true },
  { action: 'delete', label: 'Delete person', danger: true },
];

/**
 * The person fields a toggle changes, ready for `updatePerson`.
 *
 * Phenotype has three states, not two: the toggle walks
 * not recorded → affected → unaffected → not recorded, so the menu can always
 * reach "not recorded" again instead of guessing between affected and
 * unaffected. Every other action is not a plain person patch and returns null.
 */
export function nodeMenuPatch(action: NodeMenuAction, person: Person): Partial<Person> | null {
  switch (action) {
    case 'toggle-affected':
      return {
        affected: person.affected === null ? true : person.affected ? false : null,
      };
    case 'toggle-carrier':
      return { obligate_carrier: !person.obligate_carrier };
    case 'toggle-deceased':
      return { deceased: !person.deceased };
    default:
      return null;
  }
}

/** The open menu: which person, and where the pointer or keyboard asked for it. */
export interface NodeMenuState {
  personId: string;
  x: number;
  y: number;
}

interface Props {
  /** The open menu, or null when closed. */
  menu: NodeMenuState | null;
  /** The person the menu belongs to; null once they are gone from the chart. */
  person: Person | null;
  onClose: () => void;
  onAction: (action: NodeMenuAction, person: Person) => void;
  /** Where focus returns when the menu closes (the node it opened from). */
  triggerRef: RefObject<HTMLElement | null>;
}

/** Room the menu needs, for clamping it inside the window. Estimates from the
 *  menu's own styles: a 33px row, a 9px rule per group, 10px of padding and
 *  border. Precise enough that the menu never opens past the viewport edge. */
const MENU_WIDTH = 208;
const ROW_HEIGHT = 33;
const SEPARATOR_HEIGHT = 9;
const MENU_CHROME = 10;
const MENU_HEIGHT =
  NODE_MENU_ENTRIES.length * ROW_HEIGHT +
  NODE_MENU_ENTRIES.filter((entry) => entry.startsGroup).length * SEPARATOR_HEIGHT +
  MENU_CHROME;

/** The clamped menu's footprint, exported so the position test can assert it. */
export const NODE_MENU_SIZE = { width: MENU_WIDTH, height: MENU_HEIGHT } as const;

/**
 * The node context menu: the saved-chart rail's floating menu, anchored to a
 * person instead of a row.
 *
 * Rendered through a portal on <body> so the SVG's viewport can never clip it,
 * positioned fixed and clamped to the window, and keyboard-driven by the same
 * `useMenuKeyboard` every menu in the app uses (focus moves in on open,
 * arrows/Home/End walk the items, Escape closes and returns to the node).
 */
export function NodeContextMenu({ menu, person, onClose, onAction, triggerRef }: Props) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  useMenuKeyboard({
    open: menu !== null,
    onClose,
    menuRef,
    triggerRef,
  });

  useEffect(() => {
    if (!menu) return;
    const close = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      onClose();
    };
    document.addEventListener('pointerdown', close, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('pointerdown', close, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [menu, onClose]);

  if (!menu || !person) return null;
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - MENU_WIDTH - 8));
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - MENU_HEIGHT - 8));
  return createPortal(
    <div
      ref={menuRef}
      className="family-context-menu node-context-menu"
      role="menu"
      aria-label={`Actions for ${person.label}`}
      style={{ left, top }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {NODE_MENU_ENTRIES.map((entry) => (
        <Fragment key={entry.action}>
          {entry.startsGroup && <div className="menu-separator" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className={entry.danger ? 'is-danger' : undefined}
            onClick={() => {
              onClose();
              onAction(entry.action, person);
            }}
          >
            {entry.label}
          </button>
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}
