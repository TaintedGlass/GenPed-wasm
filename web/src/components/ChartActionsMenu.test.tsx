// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ChartActionsMenu } from './ChartActionsMenu';

function setup(linking = false) {
  const props = {
    onQuickAdd: vi.fn(),
    linking,
    onToggleLink: vi.fn(),
    onAutoLayout: vi.fn(),
  };
  const view = render(<ChartActionsMenu {...props} />);
  return { ...props, ...view };
}

describe('ChartActionsMenu', () => {
  it('opens from a native menu trigger', async () => {
    const user = userEvent.setup();
    setup();
    const trigger = screen.getByRole('button', { name: 'More chart actions' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    await user.click(trigger);

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const menu = screen.getByRole('menu', { name: 'More chart actions' });
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(3);
    await waitFor(() =>
      expect(within(menu).getByRole('menuitem', { name: 'Quick add' })).toBe(
        document.activeElement,
      ),
    );
  });

  it('runs each item callback and closes the menu', async () => {
    const user = userEvent.setup();
    const props = setup();
    const trigger = screen.getByRole('button', { name: 'More chart actions' });

    for (const [name, callback] of [
      ['Quick add', props.onQuickAdd],
      ['Link people', props.onToggleLink],
      ['Auto layout', props.onAutoLayout],
    ] as const) {
      await user.click(trigger);
      await user.click(screen.getByRole('menuitem', { name }));
      expect(callback).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('menu')).toBeNull();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    }
  });

  it('closes on Escape and restores focus to the trigger', async () => {
    const user = userEvent.setup();
    setup();
    const trigger = screen.getByRole('button', { name: 'More chart actions' });
    await user.click(trigger);
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: 'Quick add' })).toBe(document.activeElement),
    );

    await user.keyboard('{Escape}');

    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(trigger).toBe(document.activeElement));
  });

  it('closes after an outside pointer press', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole('button', { name: 'More chart actions' }));
    expect(screen.getByRole('menu')).toBeDefined();

    await user.click(document.body);

    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keeps a visible cancel action and changes the link item while linking', async () => {
    const user = userEvent.setup();
    const { onToggleLink } = setup(true);
    const cancel = screen.getByRole('button', { name: 'Cancel link mode' });
    expect(cancel.getAttribute('aria-pressed')).toBe('true');

    await user.click(cancel);
    expect(onToggleLink).toHaveBeenCalledTimes(1);

    const trigger = screen.getByRole('button', { name: 'More chart actions' });
    await user.click(trigger);
    const menuItem = within(screen.getByRole('menu')).getByRole('menuitem', {
      name: 'Cancel link mode',
    });
    expect(menuItem.getAttribute('aria-pressed')).toBe('true');
    expect(menuItem).not.toBe(cancel);
    await user.click(menuItem);
    expect(onToggleLink).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
