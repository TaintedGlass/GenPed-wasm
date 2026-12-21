// @vitest-environment jsdom
/**
 * The command palette: open/focus, filtering, keyboard and pointer execution.
 * `scrollIntoView` (jsdom has none) is stubbed by the test setup file.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { at } from '../utils/at';
import { CommandPalette, type PaletteCommand } from './CommandPalette';

function makeCommands(): PaletteCommand[] {
  return [
    { id: 'new-tab', label: 'New chart', group: 'Chart', hint: 'Ctrl+N', run: vi.fn() },
    { id: 'save', label: 'Save to charts', group: 'Chart', run: vi.fn() },
    { id: 'undo', label: 'Undo', group: 'Edit', hint: 'Ctrl+Z', run: vi.fn() },
    { id: 'workspace-genomics', label: 'Go to Genomics', group: 'Workspace', run: vi.fn() },
  ];
}

function setup(commands = makeCommands()) {
  const onClose = vi.fn();
  const utils = render(<CommandPalette open commands={commands} onClose={onClose} />);
  return { commands, onClose, ...utils };
}

describe('CommandPalette', () => {
  it('renders nothing while closed', () => {
    const { container } = render(
      <CommandPalette open={false} commands={makeCommands()} onClose={vi.fn()} />,
    );
    expect(container.innerHTML).toBe('');
  });

  it('opens focused on the filter, listing every command by group', () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeDefined();
    expect(screen.getByRole('combobox', { name: 'Filter commands' })).toBe(document.activeElement);
    expect(screen.getAllByRole('option')).toHaveLength(4);
    // Group captions are not options: the option set stays honest.
    expect(screen.getByText('Workspace')).toBeDefined();
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      expect.stringContaining('New chart'),
      expect.stringContaining('Save to charts'),
      expect.stringContaining('Undo'),
      expect.stringContaining('Go to Genomics'),
    ]);
  });

  it('filters as the query is typed', async () => {
    const user = userEvent.setup();
    setup();
    await user.type(screen.getByRole('combobox'), 'save');
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(at(options, 0).textContent).toContain('Save to charts');
  });

  it('matches a subsequence, not just a prefix', async () => {
    const user = userEvent.setup();
    setup();
    await user.type(screen.getByRole('combobox'), 'gogen');
    expect(at(screen.getAllByRole('option'), 0).textContent).toContain('Go to Genomics');
  });

  it('says when nothing matches', async () => {
    const user = userEvent.setup();
    setup();
    await user.type(screen.getByRole('combobox'), 'zzzz');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText(/Nothing matches/).textContent).toContain('zzzz');
  });

  it('runs the active command with Enter and closes first', async () => {
    const user = userEvent.setup();
    const { commands, onClose } = setup();
    await user.keyboard('{ArrowDown}{Enter}');
    expect(at(commands, 1).run).toHaveBeenCalledTimes(1);
    expect(at(commands, 0).run).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('runs a clicked command', async () => {
    const user = userEvent.setup();
    const { commands, onClose } = setup();
    await user.click(screen.getByRole('option', { name: /Undo/ }));
    expect(at(commands, 2).run).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape without running anything', async () => {
    const user = userEvent.setup();
    const { commands, onClose } = setup();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    for (const command of commands) expect(command.run).not.toHaveBeenCalled();
  });

  it('moves the active option with the arrow keys and Tab', async () => {
    const user = userEvent.setup();
    setup();
    const input = screen.getByRole('combobox');
    expect(input.getAttribute('aria-activedescendant')).toBe('command-option-0');
    await user.keyboard('{ArrowDown}');
    expect(input.getAttribute('aria-activedescendant')).toBe('command-option-1');
    await user.keyboard('{Tab}');
    expect(input.getAttribute('aria-activedescendant')).toBe('command-option-2');
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(input.getAttribute('aria-activedescendant')).toBe('command-option-1');
    await user.keyboard('{ArrowUp}');
    expect(input.getAttribute('aria-activedescendant')).toBe('command-option-0');
  });

  it('starts a reopened palette from a clean query', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const commands = makeCommands();
    const { rerender } = render(<CommandPalette open commands={commands} onClose={onClose} />);
    await user.type(screen.getByRole('combobox'), 'undo');
    rerender(<CommandPalette open={false} commands={commands} onClose={onClose} />);
    rerender(<CommandPalette open commands={commands} onClose={onClose} />);
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('');
    expect(screen.getAllByRole('option')).toHaveLength(4);
  });
});
