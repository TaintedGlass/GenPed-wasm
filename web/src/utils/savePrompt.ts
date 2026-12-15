/**
 * The unsaved-edits prompt's save step.
 *
 * Persisting can fail (quota, blocked storage). A refused save is not a reason
 * to close the prompt or run the pending action: the chart would be replaced
 * with its edits still unsaved. The prompt stays open with the error, and only
 * an explicit discard runs the action. Kept pure so the decision is tested
 * without a React renderer.
 */
export interface SavePromptStep {
  /** Keep the prompt on screen. */
  keepOpen: boolean;
  /** Run the action that was waiting on the prompt. */
  runAction: boolean;
  /** The message to show inside the prompt, if any. */
  error: string | null;
}

export const SAVE_REFUSED_MESSAGE =
  'This browser refused the save, so the chart was not stored. Free up space or allow site data, then try again — or discard the edits explicitly.';

/**
 * Why a save did not survive.
 *
 * `deleted` is the merge, not storage: another window deleted the chart and
 * its tombstone won. Blaming the browser there sends the user to free space
 * that was never the problem. `unreadable` means the stored library could not
 * be read, so saving would overwrite it; the user has to reset or repair it.
 */
export type SaveRefusal = 'storage' | 'deleted' | 'unreadable';

export const SAVE_DELETED_MESSAGE =
  'The chart was deleted in another window, so this save was not kept under its old name. Your edits are still here: save again to keep a copy.';

export const SAVE_UNREADABLE_MESSAGE =
  'Your saved charts could not be read (they may be damaged or from a newer version), so this save was not written over them. Your edits are still here. Reset the library from the banner if you want to start fresh.';

/** The sentence to show for a refused save. */
export function saveRefusalMessage(refusal: SaveRefusal = 'storage'): string {
  if (refusal === 'deleted') return SAVE_DELETED_MESSAGE;
  if (refusal === 'unreadable') return SAVE_UNREADABLE_MESSAGE;
  return SAVE_REFUSED_MESSAGE;
}

export function afterSaveAttempt(
  stored: boolean,
  refusal: SaveRefusal = 'storage',
): SavePromptStep {
  if (stored) return { keepOpen: false, runAction: true, error: null };
  return { keepOpen: true, runAction: false, error: saveRefusalMessage(refusal) };
}
