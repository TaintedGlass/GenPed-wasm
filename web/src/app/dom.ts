/** True on a touch device, where focusing a field pops the keyboard. */
export function isCoarsePointer(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(pointer: coarse)').matches;
}

/**
 * Whether a key event comes from text entry.
 *
 * A focused range (or checkbox/radio/button) input is not a text field: it has
 * no caret and no native undo to protect, and treating it as typing swallowed
 * Ctrl+Z right after a slider pull. Everything else in the old guard is text.
 */
export function isTextEntryTarget(target: HTMLElement | null): boolean {
  if (!target || typeof target.closest !== 'function') return false;
  if (target.closest('textarea, select, [contenteditable="true"]')) return true;
  const input = target.closest('input') as HTMLInputElement | null;
  if (!input) return false;
  return !['range', 'checkbox', 'radio', 'button'].includes(input.type);
}

/**
 * Whether Ctrl+K may toggle the command palette.
 *
 * The palette is itself a modal, so it may close itself, but it must never
 * open on top of another dialog (two aria-modal dialogs, two focus traps, one
 * Escape closing both). A workspace dialog is read from the DOM, not shell
 * state. Pure, tested in `appHistory.test.ts`.
 */
export function mayTogglePalette(
  modalOpen: boolean,
  paletteOpen: boolean,
  workspaceDialogOpen: boolean,
): boolean {
  return (!modalOpen || paletteOpen) && !workspaceDialogOpen;
}
