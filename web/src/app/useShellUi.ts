import { useEffect, useRef, useState } from 'react';
import type { SavedFamily } from '../utils/families';
import type { Workspace } from '../components/WorkspaceNav';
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
  const [notebookOpen, setNotebookOpen] = useState(false);
  const [workspace, setWorkspace] = useState<Workspace>('Pedigree');
  const [canvasHintHidden, setCanvasHintHidden] = useState(false);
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
    notebookOpen,
    setNotebookOpen,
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
