// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { emptyChartState, makeTab } from '../utils/tabs';
import { useTitleEditor } from './useTitleEditor';

function options(overrides: Partial<Parameters<typeof useTitleEditor>[0]> = {}) {
  const tab = { ...makeTab(emptyChartState(), { title: 'Chart' }), id: 'tab-one' };
  return {
    activeTab: tab,
    activeTabId: tab.id,
    titleEditing: false,
    setTitleEditing: vi.fn(),
    titleDraft: '',
    setTitleDraft: vi.fn(),
    titleInputRef: { current: null },
    chartNameRef: { current: null },
    titleCancel: { current: false },
    titleFinishing: { current: false },
    titleFocusReturn: { current: false },
    commitChart: vi.fn(),
    endSessions: vi.fn(),
    ...overrides,
  };
}

describe('useTitleEditor', () => {
  it('opens the editor with the current title', () => {
    const opts = options();
    const { result } = renderHook(() => useTitleEditor(opts));
    act(() => result.current.beginTitleEdit());
    expect(opts.setTitleDraft).toHaveBeenCalledWith('Chart');
    expect(opts.setTitleEditing).toHaveBeenCalledWith(true);
  });

  it('does not reset an open draft when beginTitleEdit is called again', () => {
    const opts = options({ titleEditing: true, titleDraft: 'Typed name' });
    const { result } = renderHook(() => useTitleEditor(opts));
    act(() => result.current.beginTitleEdit());
    expect(opts.setTitleDraft).not.toHaveBeenCalled();
    expect(opts.setTitleEditing).not.toHaveBeenCalledWith(true);
  });
});
