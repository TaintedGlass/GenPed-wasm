import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SavedFamily } from '../utils/families';
import { useMenuKeyboard } from '../utils/menuKeys';
import { familySelector } from '../utils/selector';
import { IconChevronDown } from './icons';

interface Props {
  families: SavedFamily[];
  activeFamilyId: string | null;
  /** True when the saved-chart store could not be read, so the list is unknown. */
  unreadable?: boolean;
  onOpen: (family: SavedFamily) => void;
  onRename: (family: SavedFamily) => void;
  onDelete: (family: SavedFamily) => void;
  onTogglePin: (family: SavedFamily) => void;
}

interface MenuState {
  familyId: string;
  x: number;
  y: number;
}

const MENU_WIDTH = 168;
const MENU_HEIGHT = 118;

/**
 * The saved-chart rail on the left.
 *
 * Only charts the user has actually saved appear here. Opening a teaching
 * preset gives a tab, not a saved chart, so skimming through the presets does
 * not fill the library with empty copies.
 *
 * Pinned charts sit in their own group at the top, the way the desktop app
 * keeps pinned conversations reachable. Right-clicking a chart opens its
 * rename / pin / delete menu; the menu is rendered in a portal so the chart
 * beside the rail can never clip it.
 */
export function LibraryRail({
  families,
  activeFamilyId,
  unreadable = false,
  onOpen,
  onRename,
  onDelete,
  onTogglePin,
}: Props) {
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  /** Where focus goes when the menu closes. */
  const menuOpener = useRef<HTMLElement | null>(null);

  const pinned = families.filter((family) => family.pinned);
  const others = families.filter((family) => !family.pinned);
  const menuFamily = menu ? families.find((family) => family.id === menu.familyId) : null;

  const openMenu = (family: SavedFamily, x: number, y: number, opener?: HTMLElement | null) => {
    const left = Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - MENU_HEIGHT - 8));
    menuOpener.current =
      opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setMenu({ familyId: family.id, x: left, y: top });
  };

  useMenuKeyboard({
    open: menu !== null,
    onClose: () => setMenu(null),
    menuRef,
    triggerRef: menuOpener,
  });

  useEffect(() => {
    if (!menu) return;
    const close = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      setMenu(null);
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
  }, [menu]);

  /**
   * Put focus back on the row after the inline confirm closes. Delete can
   * remove the row itself, so fall back to the first chart still listed.
   * The id is stored user data: it goes through `familySelector` so a quote
   * or bracket in it cannot break the selector and throw out of the restore.
   */
  const restoreRowFocus = (familyId: string) => {
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(
        `.family-row${familySelector(familyId)} .family-open`,
      );
      if (row) {
        row.focus();
        return;
      }
      document.querySelector<HTMLElement>('.family-list .family-open')?.focus();
    });
  };

  const renderFamily = (family: SavedFamily) => {
    const isActive = family.id === activeFamilyId;
    return (
      <li
        key={family.id}
        data-family={family.id}
        className={`family-row ${isActive ? 'is-active' : ''}`}
        onContextMenu={(event) => {
          event.preventDefault();
          openMenu(
            family,
            event.clientX,
            event.clientY,
            (event.target as HTMLElement).closest('.family-row')?.querySelector<HTMLElement>('.family-open') ?? null,
          );
        }}
        title="Right-click for rename, pin or delete"
      >
        {confirmDelete === family.id ? (
          <div
            className="family-confirm"
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.stopPropagation();
              setConfirmDelete(null);
              restoreRowFocus(family.id);
            }}
          >
            <span>Delete “{family.name}”?</span>
            <button
              type="button"
              className="danger-button"
              onClick={() => {
                setConfirmDelete(null);
                onDelete(family);
                restoreRowFocus(family.id);
              }}
            >
              Delete
            </button>
            <button
              type="button"
              className="text-button"
              autoFocus
              onClick={() => {
                setConfirmDelete(null);
                restoreRowFocus(family.id);
              }}
            >
              Cancel
            </button>
          </div>
        ) : (
          <div className="family-line">
            <button
              type="button"
              className="family-open"
              aria-haspopup="menu"
              aria-expanded={menu?.familyId === family.id}
              onClick={() => onOpen(family)}
              onKeyDown={(event) => {
                // Shift+F10 / the context-menu key opens the same menu for
                // people who do not use a mouse.
                if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) {
                  return;
                }
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                openMenu(family, rect.left + 16, rect.top + rect.height, event.currentTarget);
              }}
              title={`${family.name} · ${family.persons.length} people`}
            >
              <span className="family-name">{family.name}</span>
              <span className="family-meta">
                {family.tag} · {family.persons.length}{' '}
                {family.persons.length === 1 ? 'person' : 'people'}
              </span>
            </button>
          </div>
        )}
      </li>
    );
  };

  return (
    <aside className={`library ${families.length === 0 ? 'is-empty' : ''}`} aria-label="Saved charts">
      <div className="library-head">
        <h2>Saved charts</h2>
        <span className="library-head-tail">
          <span>{unreadable ? '?' : families.length}</span>
          <IconChevronDown width={14} height={14} />
        </span>
      </div>

      {families.length === 0 ? (
        <p className="empty-state library-empty">
          {unreadable ? (
            'Saved charts could not be read.'
          ) : (
            <>
              Nothing saved yet. Edit a chart and choose <strong>Save to charts</strong> to keep
              it here.
            </>
          )}
        </p>
      ) : (
        <>
          {pinned.length > 0 && (
            <section className="library-group">
              <h3 className="library-group-title">Pinned</h3>
              <ul className="family-list">{pinned.map(renderFamily)}</ul>
            </section>
          )}
          {others.length > 0 && (
            <section className="library-group">
              {pinned.length > 0 && <h3 className="library-group-title">All charts</h3>}
              <ul className="family-list">{others.map(renderFamily)}</ul>
            </section>
          )}
        </>
      )}

      {menu && menuFamily &&
        createPortal(
          <div
            ref={menuRef}
            className="family-context-menu"
            role="menu"
            aria-label={`Actions for ${menuFamily.name}`}
            style={{ left: menu.x, top: menu.y }}
            onContextMenu={(event) => event.preventDefault()}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                onRename(menuFamily);
              }}
            >
              Rename…
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const familyId = menuFamily.id;
                setMenu(null);
                onTogglePin(menuFamily);
                // Pinning moves the row to another group, so the opener itself
                // may be re-mounted: find the row again after the render.
                requestAnimationFrame(() =>
                  document
                    .querySelector<HTMLElement>(`.family-row${familySelector(familyId)} .family-open`)
                    ?.focus(),
                );
              }}
            >
              {menuFamily.pinned ? 'Unpin' : 'Pin to top'}
            </button>
            <button
              type="button"
              role="menuitem"
              className="is-danger"
              onClick={() => {
                setMenu(null);
                setConfirmDelete(menuFamily.id);
              }}
            >
              Delete…
            </button>
          </div>,
          document.body,
        )}
    </aside>
  );
}
