// @vitest-environment jsdom
/**
 * The shell's save prompt, driven through the real AppDialogs.
 *
 * Closing a tab with unsaved edits asks first: Cancel keeps the tab, Discard
 * closes it, and a refused save keeps the prompt open with the error instead
 * of dropping the edits.
 */
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { emptyChartState, makeTab } from '../utils/tabs';
import { AppDialogs } from './AppDialogs';
import type { PendingAction } from './useShellUi';

type DialogProps = Parameters<typeof AppDialogs>[0];

function baseProps(overrides: Partial<DialogProps> = {}): DialogProps {
  const tab = { ...makeTab(emptyChartState(), { title: 'One' }), id: 'tab-one' };
  return {
    activeTab: tab,
    displayedEngine: 'typescript',
    addChildOfCouple: vi.fn(),
    addChildOfSingleParent: vi.fn(),
    cancelLink: vi.fn(),
    endSessions: vi.fn(),
    genomics: {} as DialogProps['genomics'],
    history: undefined,
    importOpen: false,
    linkPartner: vi.fn(),
    linkTarget: null,
    notebookOpen: false,
    notice: null,
    paletteCommands: [],
    paletteOpen: false,
    pendingAction: null,
    persistFailures: { tabs: false, families: false },
    persistTabsNow: () => true,
    persons: [],
    quickAddOpen: false,
    redo: vi.fn(),
    renameError: '',
    renameName: '',
    renameFamily: () => true,
    renameTarget: null,
    savePromptError: null,
    saveTabAsFamily: () => ({ kind: 'refused', refusal: 'storage' }),
    selectedId: null,
    setImportOpen: vi.fn(),
    setNotebookOpen: vi.fn(),
    setNotice: vi.fn(),
    setPaletteOpen: vi.fn(),
    setPendingAction: vi.fn(),
    setQuickAddOpen: vi.fn(),
    setRenameError: vi.fn(),
    setRenameName: vi.fn(),
    setRenameTarget: vi.fn(),
    setSavePromptError: vi.fn(),
    setShortcutsOpen: vi.fn(),
    shortcutsOpen: false,
    tabs: [tab],
    undo: vi.fn(),
    commitChart: vi.fn(),
    newTab: vi.fn(),
    restorePrompt: null,
    restoreBusy: false,
    restoreProgress: null,
    restoreError: null,
    cancelRestore: vi.fn(),
    confirmRestore: vi.fn(),
    ...overrides,
  };
}

const refusedSave: DialogProps['saveTabAsFamily'] = () => ({
  kind: 'refused',
  refusal: 'storage',
});

/** A one-tab shell whose pending action closes that tab, like a real tab close. */
function SavePromptHarness({
  saveTabAsFamily = refusedSave,
}: {
  saveTabAsFamily?: DialogProps['saveTabAsFamily'];
} = {}) {
  const [tabs, setTabs] = useState(() => [
    { ...makeTab(emptyChartState(), { title: 'One' }), id: 'tab-one' },
  ]);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>({
    label: 'Closing the chart',
    tabId: 'tab-one',
    run: () => setTabs((current) => current.filter((tab) => tab.id !== 'tab-one')),
  });
  const [savePromptError, setSavePromptError] = useState<string | null>(null);
  return (
    <>
      <p data-testid="tab-count">{`tabs: ${tabs.length}`}</p>
      <AppDialogs
        {...baseProps({
          activeTab: tabs[0] ?? null,
          tabs,
          pendingAction,
          savePromptError,
          setPendingAction,
          setSavePromptError,
          saveTabAsFamily,
        })}
      />
    </>
  );
}

describe('the save prompt', () => {
  it('asks before dropping unsaved edits', () => {
    render(<SavePromptHarness />);
    expect(screen.getByRole('dialog', { name: 'Save your changes?' })).toBeDefined();
    expect(screen.getByText(/closing the chart/)).toBeDefined();
  });

  it('keeps the tab on Cancel', async () => {
    const user = userEvent.setup();
    render(<SavePromptHarness />);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Save your changes?' })).toBeNull();
    expect(screen.getByTestId('tab-count').textContent).toBe('tabs: 1');
  });

  it('closes the tab on Discard', async () => {
    const user = userEvent.setup();
    render(<SavePromptHarness />);
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByRole('dialog', { name: 'Save your changes?' })).toBeNull();
    expect(screen.getByTestId('tab-count').textContent).toBe('tabs: 0');
  });

  it('stays open with the error when the save is refused, then discards explicitly', async () => {
    const user = userEvent.setup();
    render(<SavePromptHarness />);
    await user.click(screen.getByRole('button', { name: 'Save to charts' }));
    expect(screen.getByRole('dialog', { name: 'Save your changes?' })).toBeDefined();
    expect(screen.getByRole('alert').textContent).toMatch(/refused the save/i);
    expect(screen.getByTestId('tab-count').textContent).toBe('tabs: 1');

    await user.click(screen.getByRole('button', { name: 'Discard anyway' }));
    expect(screen.getByTestId('tab-count').textContent).toBe('tabs: 0');
  });

  it('closes the prompt and runs the action after a successful save', async () => {
    const user = userEvent.setup();
    const saveTabAsFamily = vi.fn(() => ({
      kind: 'saved' as const,
      family: {} as never,
    }));
    render(<SavePromptHarness saveTabAsFamily={saveTabAsFamily} />);
    await user.click(screen.getByRole('button', { name: 'Save to charts' }));
    expect(saveTabAsFamily).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('tab-count').textContent).toBe('tabs: 0');
  });
});
