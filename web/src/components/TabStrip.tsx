import { useEffect, useRef } from 'react';
import type { FamilyTab } from '../utils/tabs';
import { isTabDirty } from '../utils/tabs';
import { IconX } from './icons';

interface Props {
  tabs: FamilyTab[];
  activeTabId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onNew: () => void;
  /** Move a tab to a new index (drag or Alt+Shift+Left/Right). */
  onMoveTab?: (id: string, toIndex: number) => void;
}

/**
 * The open-chart tab strip.
 *
 * Follows the desktop app pattern: a row of tabs under the title bar, the
 * active one marked with an underline, a dot on any tab with unsaved edits,
 * and a close button that appears on hover. Middle-click closes a tab too.
 *
 * The tab is the only control inside the tab's own element: the close button
 * and the unsaved dot are siblings in a presentational wrapper, so the tab
 * announces one name instead of swallowing a button. The dot is described by
 * aria-describedby rather than being a second labelled control.
 */
export function TabStrip({ tabs, activeTabId, onSelect, onClose, onNew, onMoveTab }: Props) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const draggingTab = useRef<string | null>(null);
  const hasTabs = tabs.length > 0;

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
    onClose(tabId);
    requestAnimationFrame(() => {
      // A dirty tab opens the save prompt instead: that dialog owns focus.
      if (document.querySelector('.modal-backdrop')) return;
      const target = neighbour
        ? document.getElementById(`tab-${neighbour.id}`)
        : document.querySelector<HTMLElement>('.tab-new');
      target?.focus();
    });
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
    <div className="tab-strip" role="tablist" aria-label="Open charts" ref={stripRef}>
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
          >
            <button
              type="button"
              id={`tab-${tab.id}`}
              className="tab-select"
              role="tab"
              aria-selected={active}
              aria-controls={active ? `panel-${tab.id}` : undefined}
              aria-describedby={dirty ? `tab-${tab.id}-dirty` : undefined}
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
            <button
              type="button"
              className="tab-close"
              tabIndex={active ? 0 : -1}
              aria-label={`Close ${label}`}
              title="Close chart"
              onClick={() => closeAndRefocus(tab.id)}
            >
              <IconX />
            </button>
          </div>
        );
      })}
      <button type="button" className="tab-new" onClick={onNew} title="New chart">
        +
      </button>
    </div>
  );
}
