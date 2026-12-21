import { useEffect } from 'react';
import { at } from '../utils/at';
import { familySelector } from '../utils/selector';
import { lockBodyScroll, pickRestoreTarget } from '../utils/dialogFocus';

interface Options {
  hasActiveTab: boolean;
  pendingAction: boolean;
  renameTarget: boolean;
  linkTarget: boolean;
  quickAddOpen: boolean;
  paletteOpen: boolean;
  shortcutsOpen: boolean;
  notebookOpen: boolean;
  importOpen: boolean;
  restorePrompt: boolean;
  lastOutsideFocus: { current: HTMLElement | null };
  renameRestoreFamilyId: { current: string | null };
}

/**
 * Modal ownership of focus and the page: one backdrop at a time, focus trapped
 * inside it, the background scroll locked, and focus restored to the opener
 * when it closes.
 */
export function useModalFocus({
  hasActiveTab,
  pendingAction,
  renameTarget,
  linkTarget,
  quickAddOpen,
  paletteOpen,
  shortcutsOpen,
  notebookOpen,
  importOpen,
  restorePrompt,
  lastOutsideFocus,
  renameRestoreFamilyId,
}: Options) {
  /**
   * Which shell dialog is open, by identity, or null.
   *
   * The modal effect is keyed on this rather than on a boolean: a palette
   * command can close the palette and open another dialog in the same event,
   * and a boolean never changes across that commit - so the effect would not
   * re-run and the new dialog's first control would never take focus.
   */
  const openModal =
    pendingAction
      ? 'save-prompt'
      : renameTarget
        ? 'rename'
        : linkTarget
          ? 'link'
          : quickAddOpen
            ? 'quick-add'
            : paletteOpen
              ? 'palette'
              : shortcutsOpen
                ? 'shortcuts'
                : notebookOpen && hasActiveTab
                  ? 'notebook'
                  : importOpen
                    ? 'import'
                    : restorePrompt
                      ? 'restore-backup'
                      : null;
  const modalOpen = openModal !== null;
  useEffect(() => {
    const onFocus = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        !target.closest(
          '.modal-backdrop, .notebook, .family-modal, .gx-dialog, .info-panel',
        )
      ) {
        lastOutsideFocus.current = target;
      }
    };
    document.addEventListener('focusin', onFocus);
    return () => document.removeEventListener('focusin', onFocus);
  }, []);

  useEffect(() => {
    if (!modalOpen) return;
    const previous = lastOutsideFocus.current;
    // A Rename opened from a library row's context menu: the tracked opener is
    // the portalled menu item, which unmounted as this dialog opened, so the
    // restore falls back to that row's open button (see `renameRestoreFamilyId`).
    // Snapshotted here, at open, and cleared in this cleanup: the row is
    // resolved at restore time (when the button still in the document is the
    // one to focus), but a later unrelated dialog must not inherit this
    // Rename's row as its fallback.
    const renameFamilyId = renameRestoreFamilyId.current;
    const renameFallback = () =>
      renameFamilyId
        ? document.querySelector<HTMLElement>(
            `.family-row${familySelector(renameFamilyId)} .family-open`,
          )
        : null;
    // The shared refcounted lock: workspace dialogs (evidence wizard,
    // dataset-library delete) hold it too, and an inline lock here restored
    // `scrollY === 0` under them when it cleared its styles on close, so
    // their later release jumped the page to a stale position.
    const unlock = lockBodyScroll();

    // A dialog that did not autofocus anything still owns the keyboard: put
    // focus on its first control rather than leaving it on the page behind.
    // The notebook is excluded: it traps its own focus (useDialogFocus), and
    // two traps would move focus twice at the wrap-around. Workspace
    // `.gx-dialog`s likewise own their traps - the evidence wizard hand-rolls
    // one, the dataset-library delete, the notebook and the import wizard use
    // useDialogFocus - so the shell only traps its own family-modal dialogs.
    const shellDialog = () =>
      document.querySelector<HTMLElement>('.family-modal[role="dialog"]');
    const opened = shellDialog();
    if (opened && !opened.contains(document.activeElement)) {
      opened
        .querySelector<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        )
        ?.focus();
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      // Focus stays inside the open dialog. The notebook traps its own.
      const dialog = shellDialog();
      if (!dialog) return;
      const focusable = [
        ...dialog.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])',
        ),
      ].filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!focusable.length) return;
      const first = at(focusable, 0);
      const last = at(focusable, focusable.length - 1);
      // Focus can start outside the dialog (the element that opened it may
      // have unmounted). Pull it back in instead of letting Tab walk the page.
      if (!dialog.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);

    // A backdrop click closes the dialog, but the browser's mousedown default
    // would then move focus to <body> *after* the close handler already
    // restored the opener: the backdrop path ended on the body while the
    // Escape path returned to the opener. Cancelling the default on the
    // backdrop itself keeps focus where it was, so the same cleanup restore
    // is the last word for both paths. Clicks inside the dialog are untouched.
    const onBackdropMouseDown = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.matches('.modal-backdrop')) {
        event.preventDefault();
      }
    };
    document.addEventListener('mousedown', onBackdropMouseDown, true);

    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onBackdropMouseDown, true);
      // Releases the shared lock: styles clear and the position restores
      // only when the last holder lets go (rAF included, against the
      // post-close page clamp). A workspace dialog still holding its own
      // lock keeps the page frozen at ITS captured position, untouched.
      unlock();
      // A bad stored family id must not abort cleanup (the body scroll lock
      // above has already been released, but focus restore should still run
      // and the fallback ref must not survive into an unrelated dialog). The
      // selector escaper handles control characters now; clear the ref before
      // the query and keep the restore itself guarded as a belt-and-braces.
      if (renameFamilyId) renameRestoreFamilyId.current = null;
      // The opener may have been removed while the dialog was open (the
      // Rename case above, or an import that swapped the workspace): fall
      // back to the element the dialog was opened from instead of leaving
      // focus on the body, where the next Tab restarts at the page top.
      try {
        pickRestoreTarget(previous, renameFallback())?.focus();
      } catch {
        // A selector or focus failure must not abort the rest of cleanup.
      }
    };
  }, [openModal]);
  return { openModal, modalOpen };
}
