// @vitest-environment jsdom
/**
 * The workspace dropdown: opening, choosing a workspace, keyboard close and
 * the "no dataset" notes on the data workspaces.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WorkspaceNav, type Workspace } from './WorkspaceNav';

function setup(active: Workspace = 'Pedigree', genomicsAvailable = false) {
  const onChange = vi.fn();
  render(
    <WorkspaceNav
      active={active}
      onChange={onChange}
      genomicsAvailable={genomicsAvailable}
    />,
  );
  return { onChange };
}

describe('WorkspaceNav', () => {
  it('shows the active workspace on the trigger and lists all three in the menu', async () => {
    const user = userEvent.setup();
    setup('Pedigree');
    const trigger = screen.getByRole('button', { name: 'Pedigree' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();

    await user.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const items = screen.getAllByRole('menuitemradio');
    expect(items).toHaveLength(3);
    expect(screen.getByRole('menuitemradio', { name: 'Pedigree' })).toBeDefined();
    expect(screen.getByRole('menuitemradio', { name: /Genomics/ })).toBeDefined();
    expect(screen.getByRole('menuitemradio', { name: /Inheritance/ })).toBeDefined();
  });

  it('marks the active workspace and switches on click', async () => {
    const user = userEvent.setup();
    const { onChange } = setup('Genomics');
    const trigger = screen.getByRole('button', { name: /Genomics/ });
    await user.click(trigger);
    expect(
      screen.getByRole('menuitemradio', { name: /Genomics/ }).getAttribute('aria-checked'),
    ).toBe('true');
    expect(
      screen.getByRole('menuitemradio', { name: 'Pedigree' }).getAttribute('aria-checked'),
    ).toBe('false');

    await user.click(screen.getByRole('menuitemradio', { name: /Inheritance/ }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('Inheritance');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    setup('Pedigree');
    const trigger = screen.getByRole('button', { name: 'Pedigree' });
    await user.click(trigger);
    await waitFor(() =>
      expect(document.getElementById('ws-tab-Pedigree')).toBe(document.activeElement),
    );

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(trigger).toBe(document.activeElement));
  });

  it('says when the data workspaces have no dataset', async () => {
    const user = userEvent.setup();
    setup('Pedigree', false);
    await user.click(screen.getByRole('button', { name: 'Pedigree' }));
    expect(screen.getByRole('menuitemradio', { name: /Genomics/ }).textContent).toContain(
      'no dataset',
    );
    expect(screen.getByRole('menuitemradio', { name: /Inheritance/ }).textContent).toContain(
      'no dataset',
    );
    expect(screen.getByRole('menuitemradio', { name: 'Pedigree' }).textContent).not.toContain(
      'no dataset',
    );
  });

  it('drops the note once a dataset exists', async () => {
    const user = userEvent.setup();
    setup('Pedigree', true);
    await user.click(screen.getByRole('button', { name: 'Pedigree' }));
    expect(screen.getByRole('menuitemradio', { name: /Genomics/ }).textContent).not.toContain(
      'no dataset',
    );
    expect(screen.getByRole('menuitemradio', { name: /Inheritance/ }).textContent).not.toContain(
      'no dataset',
    );
  });
});
