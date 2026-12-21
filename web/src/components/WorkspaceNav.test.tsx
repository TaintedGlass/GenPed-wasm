// @vitest-environment jsdom
/**
 * The three workspace tabs: rendering, the roving tab stop, and the keyboard
 * that moves between them.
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
  it('renders the three workspaces as one tablist', () => {
    setup();
    const tablist = screen.getByRole('tablist', { name: 'Workspaces' });
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(3);
    expect(tablist.contains(tabs[0] ?? null)).toBe(true);
    expect(screen.getByRole('tab', { name: 'Pedigree' })).toBeDefined();
    expect(screen.getByRole('tab', { name: /Genomics/ })).toBeDefined();
    expect(screen.getByRole('tab', { name: /Inheritance/ })).toBeDefined();
  });

  it('marks the active workspace and keeps one tab stop', () => {
    setup('Genomics');
    expect(screen.getByRole('tab', { name: /Genomics/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Pedigree' }).getAttribute('aria-selected')).toBe('false');
    expect(screen.getByRole('tab', { name: /Genomics/ }).getAttribute('tabindex')).toBe('0');
    expect(screen.getByRole('tab', { name: 'Pedigree' }).getAttribute('tabindex')).toBe('-1');
    expect(screen.getByRole('tab', { name: /Inheritance/ }).getAttribute('tabindex')).toBe('-1');
  });

  it('switches workspace on click', async () => {
    const user = userEvent.setup();
    const { onChange } = setup();
    await user.click(screen.getByRole('tab', { name: /Inheritance/ }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('Inheritance');
  });

  it('moves with the arrow keys, wrapping at both ends', async () => {
    const user = userEvent.setup();
    const { onChange } = setup('Pedigree');
    screen.getByRole('tab', { name: 'Pedigree' }).focus();

    await user.keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenLastCalledWith('Genomics');
    await waitFor(() =>
      expect(document.getElementById('ws-tab-Genomics')).toBe(document.activeElement),
    );

    await user.keyboard('{ArrowLeft}');
    expect(onChange).toHaveBeenLastCalledWith('Pedigree');
    await waitFor(() =>
      expect(document.getElementById('ws-tab-Pedigree')).toBe(document.activeElement),
    );

    // The first tab's left arrow wraps to the last one, not out of the list.
    await user.keyboard('{ArrowLeft}');
    expect(onChange).toHaveBeenLastCalledWith('Inheritance');
  });

  it('jumps to the ends with Home and End', async () => {
    const user = userEvent.setup();
    const { onChange } = setup('Genomics');
    screen.getByRole('tab', { name: /Genomics/ }).focus();

    await user.keyboard('{Home}');
    expect(onChange).toHaveBeenLastCalledWith('Pedigree');
    await waitFor(() =>
      expect(document.getElementById('ws-tab-Pedigree')).toBe(document.activeElement),
    );
    await user.keyboard('{End}');
    expect(onChange).toHaveBeenLastCalledWith('Inheritance');
  });

  it('says when the data workspaces have no dataset', () => {
    setup('Pedigree', false);
    expect(screen.getByRole('tab', { name: /Genomics/ }).textContent).toContain('no dataset');
    expect(screen.getByRole('tab', { name: /Inheritance/ }).textContent).toContain('no dataset');
    expect(screen.getByRole('tab', { name: 'Pedigree' }).textContent).not.toContain('no dataset');
  });

  it('drops the note once a dataset exists', () => {
    setup('Pedigree', true);
    expect(screen.getByRole('tab', { name: /Genomics/ }).textContent).not.toContain('no dataset');
    expect(screen.getByRole('tab', { name: /Inheritance/ }).textContent).not.toContain('no dataset');
  });
});
