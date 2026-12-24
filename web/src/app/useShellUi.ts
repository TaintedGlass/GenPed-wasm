import { useEffect, useRef, useState } from 'react';
import type { SavedFamily } from '../utils/families';
import type { Workspace } from '../components/WorkspaceNav';
import { defaultStorage } from '../utils/storage';
import { readThemePreference, type ThemePreference } from '../utils/themePreference';
import type { Notice } from './notice';

/** A question asked before something that would lose edits. */
export interface PendingAction {
  label: string;
  /** The tab whose edits are at stake. */
  tabId: string;
  /**
   * The action to run. It receives the family the prompt just saved, if any:
   * the library state it was created from has not rendered yet, so an action
   * that decides whether a workbench is still used must see the new family.
   */
  run: (justSaved?: SavedFamily | null) => void;
}

/**
 * The shell's small UI state: which dialog is open, the toast, the theme, the
 * inline chart-name editor, and the element refs the keyboard handlers and
 * focus restore depend on.
 *
 * It deliberately holds no document state: tabs, history and the library are
 * separate stores.
 */
export function useShellUi() {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [theme, setTheme] = useState<ThemePreference>(() => readThemePreference());
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  /** Why the prompt could not save, shown inside it until it is retried. */
  const [savePromptError, setSavePromptError] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<SavedFamily | null>(null);
  const [renameName, setRenameName] = useState('');
  const [renameError, setRenameError] = useState('');
  const [zoomMode, setZoomMode] = useState(false);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** Command ids run from the palette, most recent first. */
  const [recentCommandIds, setRecentCommandIds] = useState<string[]>([]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [workspace, setWorkspace] = useState<Workspace>('Pedigree');
  /** The hint is dismissed once and remembered, so returning users never see it. */
  const [canvasHintHidden, setCanvasHintHiddenState] = useState(() =>
    readCanvasHintHidden(),
  );
  const setCanvasHintHidden = (value: boolean) => {
    setCanvasHintHiddenState(value);
    writeCanvasHintHidden(value);
  };
  /** Workspaces visited once stay mounted; their chunks load on first visit. */
  const [visitedWorkspaces, setVisitedWorkspaces] = useState<Set<Workspace>>(
    () => new Set<Workspace>(['Pedigree']),
  );
  const [importOpen, setImportOpen] = useState(false);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const chartNameRef = useRef<HTMLButtonElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const exportTriggerRef = useRef<HTMLButtonElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  /**
   * The last element focused outside a dialog.
   *
   * A dialog with an autofocused field steals focus before the modal effect
   * runs, so reading `document.activeElement` there would restore focus to the
   * dialog's own input (or to nothing). Listening for focus keeps the opener.
   */
  const lastOutsideFocus = useRef<HTMLElement | null>(null);
  /**
   * The saved-chart row a Rename was opened from, by family id.
   *
   * Opening Rename from the row's context menu puts focus on the portalled
   * menu item, so that item is what `lastOutsideFocus` holds — and it unmounts
   * the moment the dialog opens, leaving the restore nothing to focus (the
   * next Tab restarted at the top of the page). The row's `.family-open`
   * button is the element the user was actually on; it is resolved by id at
   * restore time (the same lookup the inline delete-confirm Escape uses),
   * because the button re-renders with the library while the dialog is open.
   * Set only for a Rename opened from a library row; a null id leaves the
   * tracked opener as the sole restore target.
   */
  const renameRestoreFamilyId = useRef<string | null>(null);
  const titleCancel = useRef(false);
  /** Enter, blur and Escape can overlap; only the first one should count. */
  const titleFinishing = useRef(false);
  /** Enter/Escape ended the inline rename: focus returns to the chart-name button. */
  const titleFocusReturn = useRef(false);

  useEffect(() => {
    // Switching workspaces starts at the top of the new one, not wherever the
    // previous workspace's scroller happened to be.
    document
      .querySelectorAll<HTMLElement>('.workspace')
      .forEach((element) => {
        element.scrollTop = 0;
      });
  }, [workspace]);
  useEffect(() => {
    setVisitedWorkspaces((current) => {
      if (current.has(workspace)) return current;
      const next = new Set(current);
      next.add(workspace);
      return next;
    });
  }, [workspace]);

  return {
    notice,
    setNotice,
    exportOpen,
    setExportOpen,
    theme,
    setTheme,
    pendingAction,
    setPendingAction,
    savePromptError,
    setSavePromptError,
    renameTarget,
    setRenameTarget,
    renameName,
    setRenameName,
    renameError,
    setRenameError,
    zoomMode,
    setZoomMode,
    quickAddOpen,
    setQuickAddOpen,
    paletteOpen,
    setPaletteOpen,
    recentCommandIds,
    setRecentCommandIds,
    shortcutsOpen,
    setShortcutsOpen,
    titleEditing,
    setTitleEditing,
    titleDraft,
    setTitleDraft,
    workspace,
    setWorkspace,
    canvasHintHidden,
    setCanvasHintHidden,
    visitedWorkspaces,
    importOpen,
    setImportOpen,
    svgRef,
    fileRef,
    chartNameRef,
    titleInputRef,
    exportTriggerRef,
    exportMenuRef,
    lastOutsideFocus,
    renameRestoreFamilyId,
    titleCancel,
    titleFinishing,
    titleFocusReturn,
  };
}

/** The storage key for the saved-chart rail's fold state. */
export const RAIL_STORAGE_KEY = 'genped.libraryRail';

/** The storage key for the one-time canvas hint dismissal. */
export const CANVAS_HINT_STORAGE_KEY = 'genped.canvasHint';

export function readCanvasHintHidden(
  storage: Pick<Storage, 'getItem'> | null = defaultStorage(),
): boolean {
  try {
    return storage?.getItem(CANVAS_HINT_STORAGE_KEY) === 'hidden';
  } catch {
    return false;
  }
}

export function writeCanvasHintHidden(
  hidden: boolean,
  storage: Pick<Storage, 'setItem'> | null = defaultStorage(),
): void {
  try {
    storage?.setItem(CANVAS_HINT_STORAGE_KEY, hidden ? 'hidden' : 'shown');
  } catch {
    // A refused write only loses the preference on reload.
  }
}

/**
 * The user's explicit rail choice, or null when they never toggled it.
 *
 * `true` means collapsed. A stored value is only trusted when it is one of
 * the two words this app writes: a hand-edited or older entry falls back to
 * the automatic behaviour instead of collapsing on a guess.
 */
export function readRailPreference(
  storage: Pick<Storage, 'getItem'> | null = defaultStorage(),
): boolean | null {
  try {
    const stored = storage?.getItem(RAIL_STORAGE_KEY);
    if (stored === 'collapsed') return true;
    if (stored === 'expanded') return false;
    return null;
  } catch {
    // Storage can be refused (private mode, blocked cookies): follow the count.
    return null;
  }
}

export function writeRailPreference(
  collapsed: boolean,
  storage: Pick<Storage, 'setItem'> | null = defaultStorage(),
): void {
  try {
    storage?.setItem(RAIL_STORAGE_KEY, collapsed ? 'collapsed' : 'expanded');
  } catch {
    // A refused write only loses the choice on reload; the current view is fine.
  }
}

/**
 * The saved-chart rail's fold state.
 *
 * Without an explicit choice the rail follows the library: it starts
 * collapsed while fewer than two charts are saved, or when a squeezed desktop
 * layout asks for more drawing room (`autoCollapsed`), and opens once a second
 * one arrives. Once the user toggles it, the stored choice wins over those
 * defaults, so a deliberately collapsed rail does not pop open on every save.
 *
 * An unreadable library counts as "unknown", not as empty: collapsing would
 * hide the only place that explains what happened.
 */
export function useLibraryRail(savedCharts: number, unreadable = false, autoCollapsed = false) {
  const [preference, setPreference] = useState<boolean | null>(() => readRailPreference());
  const railCollapsed = preference ?? ((savedCharts < 2 || autoCollapsed) && !unreadable);

  useEffect(() => {
    if (preference !== null) writeRailPreference(preference);
  }, [preference]);

  return {
    railCollapsed,
    toggleRail: () => setPreference(!railCollapsed),
  };
}
