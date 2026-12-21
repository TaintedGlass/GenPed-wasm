import { useEffect } from 'react';
import { isTextEntryTarget, mayTogglePalette } from './dom';

interface Options {
  modalOpen: boolean;
  paletteOpen: boolean;
  setPaletteOpen: (value: boolean | ((open: boolean) => boolean)) => void;
  lastOutsideFocus: { current: HTMLElement | null };
  saveActiveTab: () => void;
  pendingAction: boolean;
  setPendingAction: (value: null) => void;
  setSavePromptError: (value: null) => void;
  renameTarget: boolean;
  setRenameTarget: (value: null) => void;
  setRenameError: (value: string) => void;
  linkTarget: boolean;
  cancelLink: () => void;
  quickAddOpen: boolean;
  setQuickAddOpen: (value: boolean) => void;
  shortcutsOpen: boolean;
  setShortcutsOpen: (value: boolean) => void;
  importOpen: boolean;
  setImportOpen: (value: boolean) => void;
  setLinking: (value: boolean) => void;
  setLinkSource: (value: string | null) => void;
  setZoomMode: (value: boolean) => void;
  setWorkspace: (value: 'Pedigree' | 'Genomics' | 'Inheritance') => void;
  undo: () => void;
  redo: () => void;
}

/**
 * The shell's global keydown: palette toggle, save, Escape's dialog stack,
 * the shortcuts sheet, workspace switches and undo/redo.
 *
 * Registered without a dependency list on purpose: every handler closes over
 * the current render's state, so a stale one would act on a stale dialog.
 */
export function useShellKeyboard({
  modalOpen,
  paletteOpen,
  setPaletteOpen,
  lastOutsideFocus,
  saveActiveTab,
  pendingAction,
  setPendingAction,
  setSavePromptError,
  renameTarget,
  setRenameTarget,
  setRenameError,
  linkTarget,
  cancelLink,
  quickAddOpen,
  setQuickAddOpen,
  shortcutsOpen,
  setShortcutsOpen,
  importOpen,
  setImportOpen,
  setLinking,
  setLinkSource,
  setZoomMode,
  setWorkspace,
  undo,
  redo,
}: Options) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = isTextEntryTarget(target);
      const modifier = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();

      // These two work from a text field too: the palette is where you go to
      // stop typing, and Ctrl+S should never open the browser's save dialog.
      // A workspace dialog (evidence wizard / dataset delete) is not shell
      // state, so its presence is read from the DOM: opening the palette
      // over it stacked a second modal (and a second scroll-lock) on top.
      const workspaceDialogOpen = Boolean(
        document.querySelector('.gx-dialog:not(.gx-wizard)[role="dialog"]'),
      );
      if (modifier && key === 'k') {
        event.preventDefault();
        // `modalOpen` already covers Quick add, the notebook, the import
        // wizard and every shell dialog.
        if (mayTogglePalette(modalOpen, paletteOpen, workspaceDialogOpen)) {
          if (!paletteOpen) {
            const active = document.activeElement;
            lastOutsideFocus.current =
              active instanceof HTMLElement && active !== document.body
                ? active
                : document.querySelector<HTMLElement>('.palette-trigger');
          }
          setPaletteOpen((open) => !open);
        }
        return;
      }
      if (modifier && key === 's') {
        event.preventDefault();
        // A dialog owns the keyboard: saving behind it runs unseen and its
        // toast is invisible under the modal (Ctrl+Z is blocked the same way).
        if (!modalOpen && !workspaceDialogOpen) saveActiveTab();
        return;
      }
      // Escape closes the topmost dialog, whatever field the key came from:
      // the shortcuts sheet promises "Esc — close a dialog or menu", and a
      // dialog owned by the shell must honour it even while a field inside
      // it holds focus. (The command palette and the genomic import wizard
      // close on Escape themselves and stop propagation; if either is open
      // and this handler still sees the key, their close is the fallthrough
      // below. The notebook traps its own focus with Escape.)
      if (event.key === 'Escape') {
        if (pendingAction) {
          // Cancel means the pending action does not run, exactly as the
          // Cancel button and the backdrop click do.
          setPendingAction(null);
          setSavePromptError(null);
          return;
        }
        if (renameTarget) {
          setRenameTarget(null);
          setRenameError('');
          return;
        }
        if (linkTarget) {
          cancelLink();
          return;
        }
        if (quickAddOpen) {
          setQuickAddOpen(false);
          return;
        }
        if (paletteOpen) {
          setPaletteOpen(false);
          return;
        }
        if (shortcutsOpen) {
          setShortcutsOpen(false);
          return;
        }
        if (importOpen) {
          // The wizard owns Escape while it is mounted: its close guards a
          // busy import and confirms a discard, and its focus hook stops the
          // key before it reaches this handler. Only while the lazy chunk is
          // still loading (no dialog in the DOM yet) is there nothing else to
          // close it, so only then does the shell.
          if (!document.querySelector('.gx-dialog.gx-wizard[role="dialog"]')) {
            setImportOpen(false);
          }
          return;
        }
        if (!typing) {
          setLinking(false);
          setLinkSource(null);
          setZoomMode(false);
        }
        return;
      }
      if (typing) return;

      // A dialog owns the keyboard while it is open. (Escape is handled
      // above; the palette and the import wizard have their own keys.)
      if (
        pendingAction ||
        renameTarget ||
        linkTarget ||
        importOpen ||
        paletteOpen ||
        shortcutsOpen ||
        workspaceDialogOpen
      ) {
        return;
      }
      if (event.key === '?') {
        event.preventDefault();
        setShortcutsOpen(true);
        return;
      }
      if (event.altKey && ['1', '2', '3'].includes(event.key)) {
        event.preventDefault();
        setWorkspace(
          event.key === '1' ? 'Pedigree' : event.key === '2' ? 'Genomics' : 'Inheritance',
        );
        return;
      }
      if (!modifier) return;
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      } else if (key === 'y') {
        event.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });
}
