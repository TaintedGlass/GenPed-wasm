import { useEffect } from 'react';
import { endHistorySessionKey } from './history';
import type { FamilyTab } from '../utils/tabs';
import type { TabPatch } from './useChartEdits';

interface Options {
  activeTab: FamilyTab | null;
  activeTabId: string | null;
  titleEditing: boolean;
  setTitleEditing: (value: boolean) => void;
  titleDraft: string;
  setTitleDraft: (value: string) => void;
  titleInputRef: { current: HTMLInputElement | null };
  chartNameRef: { current: HTMLButtonElement | null };
  titleCancel: { current: boolean };
  titleFinishing: { current: boolean };
  titleFocusReturn: { current: boolean };
  commitChart: (patch: TabPatch, options?: { key?: string }) => void;
  endSessions: (
    end: (sessions: Map<string, { key: string; at: number }>) => Map<string, { key: string; at: number }>,
  ) => void;
}

/**
 * The inline chart-name editor: its open/commit/cancel state machine and the
 * focus and wheel behaviour around the name button.
 */
export function useTitleEditor({
  activeTab,
  activeTabId,
  titleEditing,
  setTitleEditing,
  titleDraft,
  setTitleDraft,
  titleInputRef,
  chartNameRef,
  titleCancel,
  titleFinishing,
  titleFocusReturn,
  commitChart,
  endSessions,
}: Options) {
  // Switching charts closes an inline rename, so it cannot be left behind on
  // a chart it does not belong to.
  useEffect(() => {
    setTitleEditing(false);
  }, [activeTabId]);

  // Focus the inline rename field as soon as it appears.
  useEffect(() => {
    if (!titleEditing) return;
    const input = titleInputRef.current;
    input?.focus();
    input?.select();
  }, [titleEditing]);

  // Enter/Escape unmount the inline rename's input: hand focus back to the
  // chart-name button so the keyboard does not drop to <body> and the next
  // Tab restarts at the top of the page. A blur commit leaves the flag unset:
  // focus then belongs where the user clicked, not back on the button.
  useEffect(() => {
    if (titleEditing || !titleFocusReturn.current) return;
    titleFocusReturn.current = false;
    chartNameRef.current?.focus();
  }, [titleEditing]);

  // A long chart name is scrolled with the wheel rather than widened. The
  // layout stays exactly where the user left it.
  useEffect(() => {
    const name = chartNameRef.current;
    if (!name || titleEditing) return;
    const onWheel = (event: WheelEvent) => {
      if (name.scrollWidth <= name.clientWidth) return;
      const delta = Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (!delta) return;
      event.preventDefault();
      name.scrollLeft += delta;
    };
    name.addEventListener('wheel', onWheel, { passive: false });
    return () => name.removeEventListener('wheel', onWheel);
  }, [activeTabId, activeTab?.title, titleEditing]);


  const beginTitleEdit = () => {
    if (!activeTab || titleEditing) return;
    titleCancel.current = false;
    titleFinishing.current = false;
    titleFocusReturn.current = false;
    setTitleDraft(activeTab.title);
    setTitleEditing(true);
  };

  const commitTitleEdit = () => {
    if (titleFinishing.current) return;
    titleFinishing.current = true;
    if (titleCancel.current) {
      titleCancel.current = false;
      setTitleEditing(false);
      return;
    }
    if (activeTab) {
      const next = titleDraft.trim() || 'Untitled chart';
      if (next !== activeTab.title) commitChart({ title: next }, { key: 'title' });
    }
    // The blur commit runs after the focusout that ended the session (or
    // creates one itself), so end it here too: two renames far apart must not
    // merge into one undo step.
    endSessions((sessions) => endHistorySessionKey(sessions, 'title'));
    setTitleEditing(false);
  };

  const cancelTitleEdit = () => {
    if (titleFinishing.current) return;
    titleFinishing.current = true;
    titleCancel.current = true;
    setTitleEditing(false);
  };



  return { beginTitleEdit, commitTitleEdit, cancelTitleEdit };
}
