import { describe, expect, it } from 'vitest';
import { menuKeyAction } from './menuKeys';

describe('menuKeyAction', () => {
  it('walks down and wraps', () => {
    expect(menuKeyAction('ArrowDown', 0, 3)).toEqual({ type: 'focus', index: 1 });
    expect(menuKeyAction('ArrowDown', 2, 3)).toEqual({ type: 'focus', index: 0 });
    expect(menuKeyAction('ArrowDown', -1, 3)).toEqual({ type: 'focus', index: 0 });
  });

  it('walks up and wraps', () => {
    expect(menuKeyAction('ArrowUp', 1, 3)).toEqual({ type: 'focus', index: 0 });
    expect(menuKeyAction('ArrowUp', 0, 3)).toEqual({ type: 'focus', index: 2 });
    expect(menuKeyAction('ArrowUp', -1, 3)).toEqual({ type: 'focus', index: 2 });
  });

  it('jumps to the edges with Home and End', () => {
    expect(menuKeyAction('Home', 2, 3)).toEqual({ type: 'focus', index: 0 });
    expect(menuKeyAction('End', 0, 3)).toEqual({ type: 'focus', index: 2 });
  });

  it('closes on Escape and returns focus, and lets Tab move on', () => {
    expect(menuKeyAction('Escape', 1, 3)).toEqual({ type: 'close', restoreFocus: true });
    expect(menuKeyAction('Tab', 1, 3)).toEqual({ type: 'close', restoreFocus: false });
  });

  it('ignores other keys', () => {
    expect(menuKeyAction('Enter', 1, 3)).toEqual({ type: 'none' });
    expect(menuKeyAction('a', 1, 3)).toEqual({ type: 'none' });
  });

  it('handles an empty menu without dividing by zero', () => {
    expect(menuKeyAction('ArrowDown', -1, 0)).toEqual({ type: 'focus', index: 0 });
    expect(menuKeyAction('End', -1, 0)).toEqual({ type: 'focus', index: 0 });
  });
});
