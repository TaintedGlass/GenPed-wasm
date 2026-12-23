// @vitest-environment jsdom
/**
 * The shell's save prompt, driven through the real AppDialogs.
 *
 * Closing a tab with unsaved edits asks first: Cancel keeps the tab, Discard
 * closes it, and a refused save keeps the prompt open with the error instead
 * of dropping the edits.
 */
import { useState, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { emptyChartState, makeTab, type FamilyTab } from '../utils/tabs';
import { AppDialogs } from './AppDialogs';
import type { PendingAction } from './useShellUi';
import { ChartContext, type ChartContextValue } from './context/ChartContext';
import { SolverContext, type SolverContextValue } from './context/SolverContext';
import { ShellUiContext, type ShellUiContextValue } from './context/ShellUiContext';
import type { GenomicsApi } from '../genomics/useGenomics';

interface ContextOverrides {
  chart?: Partial<ChartContextValue>;
  solver?: Partial<SolverContextValue>;
  shell?: Partial<ShellUiContextValue>;
}

function contextValues(overrides: ContextOverrides = {}) {
  const tab = { ...makeTab(emptyChartState(), { title: 'One' }), id: 'tab-one' };
  const chart = {
    activeTab: tab,
    persons: [],
    selectedId: null,
    commitChart: vi.fn(),
    newTab: vi.fn(),
    linkTarget: null,
    addChildOfCouple: vi.fn(),
    addChildOfSingleParent: vi.fn(),
    cancelLink: vi.fn(),
    linkPartner: vi.fn(),
    ...overrides.chart,
  } as unknown as ChartContextValue;
  const solver = {
    displayedEngine: 'typescript',
    ...overrides.solver,
  } as unknown as SolverContextValue;
  const shell = {
    genomics: {} as GenomicsApi,
    importOpen: false,
    setImportOpen: vi.fn(),
    paletteOpen: false,
    setPaletteOpen: vi.fn(),
    paletteCommands: [],
    shortcutsOpen: false,
    setShortcutsOpen: vi.fn(),
    quickAddOpen: false,
    setQuickAddOpen: vi.fn(),
    notice: null,
    setNotice: vi.fn(),
    pendingAction: null,
    setPendingAction: vi.fn(),
    renameError: '',
    renameName: '',
    renameFamily: () => true,
    renameTarget: null,
    setRenameError: vi.fn(),
    setRenameName: vi.fn(),
    setRenameTarget: vi.fn(),
    savePromptError: null,
    setSavePromptError: vi.fn(),
    saveTabAsFamily: () => ({ kind: 'refused', refusal: 'storage' }),
    tabs: [tab],
    restorePrompt: null,
    restoreBusy: false,
    restoreProgress: null,
    restoreError: null,
    cancelRestore: vi.fn(),
    confirmRestore: vi.fn(),
    ...overrides.shell,
  } as unknown as ShellUiContextValue;
  return { tab, chart, solver, shell };
}

function Providers({
  values,
  children,
}: {
  values: ReturnType<typeof contextValues>;
  children: ReactNode;
}) {
  return (
    <ChartContext.Provider value={values.chart}>
      <SolverContext.Provider value={values.solver}>
        <ShellUiContext.Provider value={values.shell}>{children}</ShellUiContext.Provider>
      </SolverContext.Provider>
    </ChartContext.Provider>
  );
}

const refusedSave = () => ({ kind: 'refused' as const, refusal: 'storage' as const });

/** A one-tab shell whose pending action closes that tab, like a real tab close. */
function SavePromptHarness({
  saveTabAsFamily = refusedSave,
}: {
  saveTabAsFamily?: ShellUiContextValue['saveTabAsFamily'];
} = {}) {
  const [tabs, setTabs] = useState<FamilyTab[]>(() => [
    { ...makeTab(emptyChartState(), { title: 'One' }), id: 'tab-one' },
  ]);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>({
    label: 'Closing the chart',
    tabId: 'tab-one',
    run: () => setTabs((current) => current.filter((tab) => tab.id !== 'tab-one')),
  });
  const [savePromptError, setSavePromptError] = useState<string | null>(null);
  const values = contextValues({
    chart: { activeTab: tabs[0] ?? null },
    shell: {
      tabs,
      pendingAction,
      savePromptError,
      setPendingAction,
      setSavePromptError,
      saveTabAsFamily,
    },
  });
  return (
    <>
      <p data-testid="tab-count">{`tabs: ${tabs.length}`}</p>
      <Providers values={values}>
        <AppDialogs />
      </Providers>
    </>
  );
}

function renderDialogs(overrides: ContextOverrides = {}) {
  return render(
    <Providers values={contextValues(overrides)}>
      <AppDialogs />
    </Providers>,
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

describe('the inline notice', () => {
  it('renders a success notice as a polite status in flow, not a fixed toast', () => {
    renderDialogs({ shell: { notice: { text: '3 people added.', kind: 'ok' } } });
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('3 people added.');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.className).toContain('inline-notice');
    expect(status.className).not.toContain('toast');
    expect(document.querySelector('.toast')).toBeNull();
    expect(status.closest('.main-column-banners')).toBeNull();
  });

  it('renders an error notice as an assertive alert whose Dismiss clears the notice', async () => {
    const user = userEvent.setup();
    const setNotice = vi.fn();
    renderDialogs({
      shell: {
        notice: { text: 'Could not save the chart.', kind: 'error' },
        setNotice,
      },
    });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Could not save the chart.');
    expect(alert.getAttribute('aria-live')).toBe('assertive');
    expect(alert.className).toContain('inline-notice');
    expect(alert.className).toContain('is-error');
    expect(document.querySelector('.toast')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(setNotice).toHaveBeenCalledTimes(1);
    expect(setNotice).toHaveBeenCalledWith(null);
  });

  it('portals the notice into the main-column banners host when present', () => {
    const host = document.createElement('div');
    host.className = 'main-column-banners';
    document.body.append(host);
    try {
      const { unmount } = renderDialogs({
        shell: { notice: { text: 'Saved to charts.', kind: 'ok' } },
      });
      const status = screen.getByRole('status');
      expect(status.textContent).toContain('Saved to charts.');
      expect(status.closest('.main-column-banners')).toBe(host);
      expect(host.textContent).toContain('Saved to charts.');
      expect(document.querySelector('.toast')).toBeNull();
      unmount();
    } finally {
      host.remove();
    }
  });
});
