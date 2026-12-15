import { describe, expect, it } from 'vitest';
import {
  afterSaveAttempt,
  SAVE_DELETED_MESSAGE,
  SAVE_REFUSED_MESSAGE,
  SAVE_UNREADABLE_MESSAGE,
  saveRefusalMessage,
} from './savePrompt';

describe('the unsaved-edits prompt', () => {
  it('runs the pending action after a stored save', () => {
    expect(afterSaveAttempt(true)).toEqual({ keepOpen: false, runAction: true, error: null });
  });

  it('stays open with the storage error when the save was refused', () => {
    const step = afterSaveAttempt(false);
    expect(step.keepOpen).toBe(true);
    expect(step.runAction).toBe(false);
    expect(step.error).toBe(SAVE_REFUSED_MESSAGE);
    expect(step.error).toMatch(/discard/i);
  });

  it('names a cross-window deletion instead of blaming storage', () => {
    const step = afterSaveAttempt(false, 'deleted');
    expect(step.keepOpen).toBe(true);
    expect(step.runAction).toBe(false);
    expect(step.error).toBe(SAVE_DELETED_MESSAGE);
    expect(step.error).toMatch(/deleted in another window/);
    expect(saveRefusalMessage('storage')).toBe(SAVE_REFUSED_MESSAGE);
  });

  it('explains a save refused because the library could not be read', () => {
    const step = afterSaveAttempt(false, 'unreadable');
    expect(step.keepOpen).toBe(true);
    expect(step.runAction).toBe(false);
    expect(step.error).toBe(SAVE_UNREADABLE_MESSAGE);
    expect(step.error).toMatch(/not written over/);
  });
});
