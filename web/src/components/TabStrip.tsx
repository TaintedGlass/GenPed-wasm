import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FamilyTab } from '../utils/tabs';
import { isTabDirty } from '../utils/tabs';
import { useMenuKeyboard } from '../utils/menuKeys';
import { IconX } from './icons';

interface Props {
  tabs: FamilyTab[];
  activeTabId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onNew: () => void;
  /** Move a tab to a new index (drag or Alt+Shift+Left/Right, or the tab menu). */
  onMoveTab?: (id: string, toIndex: number) => void;
}

interface TabMenuState {
  tabId: string;
  x: number;
  y: number;
}

const TAB_MENU_WIDTH = 168;
const TAB_MENU_HEIGHT = 128;

/**
 * The open-chart tab strip.
 *
 * Follows the desktop app pattern: a row of tabs under the title bar, the
 * active one marked with an underline, a dot on any tab with unsaved edits,
 * and a close control that appears on hover. Middle-click closes a tab too.
 *
 * The tablist owns only tabs: the close affordance is a presentational span,
 * not a focusable button, and the unsaved dot is a sibling in the same
 * presentational wrapper, so neither is a second control owned by the
 * tablist. The tab announces one name. Keyboard users close the focused tab
 * with Delete/Backspace, the context menu, or a middle click; the span keeps
 * the mouse affordance. The dot is described by aria-describedby rather than
 * being a second labelled control.
 *
 * Right-clicking a tab (or Shift+F10 / the context-menu key on it) opens the
 * same move-left / move-right / close menu as the saved-chart rail; it is
 * rendered in a portal so a scrolled or narrow strip never clips it.
 */
export function TabStrip({ tabs, activeTabId, onSelect, onClose, onNew, onMoveTab }: Props) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const draggingTab = useRef<string | null>(null);
  const hasTabs = tabs.length > 0;
  const [menu, setMenu] = useState<TabMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  /** Where focus goes when the menu closes (the tab it was opened from). */
  const menuOpener = useRef<HTMLElement | null>(null);
  /**
   * A close whose focus target is resolved once the close finishes.
   *
   * Closing removes the focused element, so focus moves to a neighbour - but
   * a dirty tab opens the save prompt first, and Discard/Save close the tab
   * only later. The intent is kept here and resolved by the effect below.
   */
  const refocusAfterClose = useRef<{ tabId: string; neighbourId: string | null } | null>(null);
  const menuTab = menu ? tabs.find((tab) => tab.id === menu.tabId) ?? null : null;

  const openMenu = (tabId: string, x: number, y: number, opener?: HTMLElement | null) => {
    const left = Math.max(8, Math.min(x, window.innerWidth - TAB_MENU_WIDTH - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - TAB_MENU_HEIGHT - 8));
    menuOpener.current =
      opener ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setMenu({ tabId, x: left, y: top });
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

  const moveFromMenu = (tabId: string, toIndex: number) => {
    if (!onMoveTab) return;
    onMoveTab(tabId, toIndex);
    setMenu(null);
    // React reorders the same DOM nodes, but the tab may now sit under the
    // pointer: return keyboard focus to it explicitly.
    requestAnimationFrame(() => document.getElementById(`tab-${tabId}`)?.focus());
  };

  // Ctrl/Cmd+T is the browser's new-tab shortcut; the button is the way in.

  // A vertical wheel over the strip scrolls the tabs sideways, so every open
  // chart stays reachable without a trackpad gesture. The element only exists
  // while a tab is open, so the effect follows that, not just the mount.
  useEffect(() => {
    if (!hasTabs) return;
    const strip = stripRef.current;
    if (!strip) return;
    const onWheel = (event: WheelEvent) => {
      if (strip.scrollWidth <= strip.clientWidth) return;
      const delta = Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (!delta) return;
      event.preventDefault();
      strip.scrollLeft += delta;
    };
    strip.addEventListener('wheel', onWheel, { passive: false });
    return () => strip.removeEventListener('wheel', onWheel);
  }, [hasTabs]);

  // Keep the active tab (and its close button) in view when it is selected
  // from the preset picker, the saved-chart rail, the keyboard, or a resize.
  useEffect(() => {
    if (!activeTabId) return;
    const reveal = () => {
      document
        .getElementById(`tab-${activeTabId}`)
        ?.closest('.tab')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    reveal();
    window.addEventListener('resize', reveal);
    return () => window.removeEventListener('resize', reveal);
  }, [activeTabId]);

  // Resolve a remembered close once it has actually finished. A dirty tab
  // opens the save prompt instead of closing: the rAF this used to run in
  // bailed while the prompt was open and nothing retried, so Discard and Save
  // left focus on <body>. Discard/Save close the tab in the same commit that
  // removes the prompt, so waiting for the strip to change and the backdrop to
  // be gone lands after both. Cancel and Escape keep the tab, and the dialog's
  // own restore has already focused it - a tab still in the strip is left be.
  useEffect(() => {
    const pending = refocusAfterClose.current;
    if (!pending) return;
    if (document.querySelector('.modal-backdrop')) return;
    refocusAfterClose.current = null;
    if (document.getElementById(`tab-${pending.tabId}`)) return;
    const target =
      (pending.neighbourId ? document.getElementById(`tab-${pending.neighbourId}`) : null) ??
      document.querySelector<HTMLElement>('.tab-new');
    target?.focus();
  }, [tabs]);

  if (!tabs.length) {
    return (
      <div className="tab-strip is-empty">
        <button type="button" className="tab-new" onClick={onNew}>
          + New chart
        </button>
      </div>
    );
  }

  /** Closing removes the focused element: put focus on a neighbour instead. */
  const closeAndRefocus = (tabId: string) => {
    const index = tabs.findIndex((tab) => tab.id === tabId);
    const neighbour = tabs[index + 1] ?? tabs[index - 1] ?? null;
    // Remembered rather than focused right away: a dirty tab opens the save
    // prompt, and the neighbour may only be focused after Discard/Save
    // actually closes the tab (see the effect above).
    refocusAfterClose.current = { tabId, neighbourId: neighbour?.id ?? null };
    onClose(tabId);
  };

  const titleCounts = new Map<string, number>();
  for (const tab of tabs) titleCounts.set(tab.title, (titleCounts.get(tab.title) ?? 0) + 1);
  const titleOrdinal = new Map<string, number>();
  const labelFor = (tab: FamilyTab): string => {
    const total = titleCounts.get(tab.title) ?? 1;
    if (total <= 1) return tab.title;
    const ordinal = (titleOrdinal.get(tab.title) ?? 0) + 1;
    titleOrdinal.set(tab.title, ordinal);
    return `${tab.title} (${ordinal})`;
  };

  return (
    <div className="tab-strip" ref={stripRef}>
      <div
        className="tab-list"
        role="tablist"
        aria-label="Open charts"
        // The strip is the scroll container; the tablist is one flex row
        // inside it, sized to its tabs. The new-tab button stays outside so the
        // tablist owns only tabs.
        style={{ display: 'flex', alignItems: 'stretch', flex: '0 0 auto' }}
      >
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          const dirty = isTabDirty(tab);
          const label = labelFor(tab);
          return (
            <div
              key={tab.id}
              className={`tab ${active ? 'is-active' : ''}`}
              role="presentation"
              draggable
              onDragStart={(event) => {
                draggingTab.current = tab.id;
                event.dataTransfer?.setData('text/plain', tab.id);
                if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(event) => {
                if (draggingTab.current && draggingTab.current !== tab.id) event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                const dragged = draggingTab.current ?? event.dataTransfer?.getData('text/plain');
                draggingTab.current = null;
                if (!dragged || dragged === tab.id) return;
                const targetIndex = tabs.findIndex((item) => item.id === tab.id);
                if (targetIndex >= 0) onMoveTab?.(dragged, targetIndex);
              }}
              onDragEnd={() => {
                draggingTab.current = null;
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                const target = event.target as HTMLElement;
                openMenu(
                  tab.id,
                  event.clientX,
                  event.clientY,
                  target.closest('.tab-select') ??
                    event.currentTarget.querySelector<HTMLElement>('.tab-select'),
                );
              }}
            >
              <button
                type="button"
                id={`tab-${tab.id}`}
                className="tab-select"
                role="tab"
                aria-selected={active}
                aria-controls={active ? `panel-${tab.id}` : undefined}
                aria-describedby={dirty ? `tab-${tab.id}-dirty` : undefined}
                aria-haspopup="menu"
                tabIndex={active ? 0 : -1}
                title={label}
                onClick={() => onSelect(tab.id)}
                onAuxClick={(event) => {
                  // Middle-click closes, like a browser tab.
                  if (event.button === 1) {
                    event.preventDefault();
                    closeAndRefocus(tab.id);
                  }
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === 'ContextMenu' ||
                    (event.shiftKey && event.key === 'F10')
                  ) {
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    openMenu(
                      tab.id,
                      rect.left + 16,
                      rect.top + rect.height,
                      event.currentTarget,
                    );
                    return;
                  }
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect(tab.id);
                    return;
                  }
                  if (event.key === 'Delete' || event.key === 'Backspace') {
                    event.preventDefault();
                    closeAndRefocus(tab.id);
                    return;
                  }
                  if (
                    onMoveTab &&
                    event.altKey &&
                    event.shiftKey &&
                    (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
                  ) {
                    event.preventDefault();
                    const index = tabs.findIndex((item) => item.id === tab.id);
                    const target = index + (event.key === 'ArrowLeft' ? -1 : 1);
                    if (target >= 0 && target < tabs.length) {
                      onMoveTab(tab.id, target);
                      requestAnimationFrame(() => {
                        document.getElementById(`tab-${tab.id}`)?.focus();
                      });
                    }
                    return;
                  }
                  // A tablist is one tab stop: the arrow keys move between tabs.
                  const step =
                    event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                  if (!step) return;
                  event.preventDefault();
                  const index = tabs.findIndex((item) => item.id === tab.id);
                  const next = tabs[(index + step + tabs.length) % tabs.length];
                  if (next) {
                    onSelect(next.id);
                    // Focus follows the selection, so the next arrow press works.
                    requestAnimationFrame(() => {
                      document.getElementById(`tab-${next.id}`)?.focus();
                    });
                  }
                }}
              >
                <span className="tab-label">{label}</span>
              </button>
              {dirty && (
                <span
                  id={`tab-${tab.id}-dirty`}
                  className="tab-dirty"
                  title="Unsaved changes"
                >
                  <span className="visually-hidden">Unsaved changes</span>
                </span>
              )}
              <span
                className="tab-close"
                title="Close chart"
                onClick={() => closeAndRefocus(tab.id)}
              >
                <IconX />
              </span>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        className="tab-new"
        onClick={onNew}
        aria-label="New chart"
        title="New chart"
      >
        <span aria-hidden>+</span>
      </button>
      {menu && menuTab &&
        createPortal(
          <div
            ref={menuRef}
            className="family-context-menu tab-context-menu"
            role="menu"
            aria-label={`Actions for ${menuTab.title}`}
            style={{ left: menu.x, top: menu.y }}
            onContextMenu={(event) => event.preventDefault()}
          >
            <button
              type="button"
              role="menuitem"
              disabled={!onMoveTab || (tabs.findIndex((tab) => tab.id === menuTab.id) ?? 0) <= 0}
              onClick={() => {
                const index = tabs.findIndex((tab) => tab.id === menuTab.id);
                if (index > 0) moveFromMenu(menuTab.id, index - 1);
              }}
            >
              Move left
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={
                !onMoveTab ||
                (tabs.findIndex((tab) => tab.id === menuTab.id) ?? tabs.length - 1) >=
                  tabs.length - 1
              }
              onClick={() => {
                const index = tabs.findIndex((tab) => tab.id === menuTab.id);
                if (index >= 0 && index < tabs.length - 1) moveFromMenu(menuTab.id, index + 1);
              }}
            >
              Move right
            </button>
            <button
              type="button"
              role="menuitem"
              className="is-danger"
              onClick={() => {
                setMenu(null);
                closeAndRefocus(menuTab.id);
              }}
            >
              Close
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}
