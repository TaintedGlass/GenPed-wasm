// @vitest-environment jsdom
/**
 * The saved-chart rail's fold state.
 *
 * Without an explicit choice the rail follows the library: collapsed while
 * nothing is saved, open once a chart exists, and open when the library could
 * not be read. A toggle is remembered and wins over the count.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  RAIL_STORAGE_KEY,
  readRailPreference,
  useLibraryRail,
  writeRailPreference,
} from './useShellUi';

/** A Storage-shaped stand-in, so the pure helpers run without a real store. */
function memoryStorage(entries: Record<string, string> = {}) {
  const data = new Map(Object.entries(entries));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    data,
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

describe('readRailPreference / writeRailPreference', () => {
  it('reads only the two words the app writes', () => {
    const storage = memoryStorage({ [RAIL_STORAGE_KEY]: 'collapsed' });
    expect(readRailPreference(storage)).toBe(true);
    storage.data.set(RAIL_STORAGE_KEY, 'expanded');
    expect(readRailPreference(storage)).toBe(false);
    storage.data.set(RAIL_STORAGE_KEY, 'sideways');
    expect(readRailPreference(storage)).toBeNull();
  });

  it('returns null when storage is missing or refuses the read', () => {
    expect(readRailPreference(null)).toBeNull();
    expect(
      readRailPreference({
        getItem: () => {
          throw new Error('blocked');
        },
      }),
    ).toBeNull();
  });

  it('persists the choice and round-trips it', () => {
    const storage = memoryStorage();
    writeRailPreference(true, storage);
    expect(storage.data.get(RAIL_STORAGE_KEY)).toBe('collapsed');
    expect(readRailPreference(storage)).toBe(true);
    writeRailPreference(false, storage);
    expect(storage.data.get(RAIL_STORAGE_KEY)).toBe('expanded');
    expect(readRailPreference(storage)).toBe(false);
  });

  it('swallows a refused write', () => {
    expect(() =>
      writeRailPreference(true, {
        setItem: () => {
          throw new Error('blocked');
        },
      }),
    ).not.toThrow();
  });
});

describe('useLibraryRail', () => {
  it('starts collapsed while the library is empty', () => {
    const { result } = renderHook(() => useLibraryRail(0));
    expect(result.current.railCollapsed).toBe(true);
  });

  it('stays collapsed with one saved chart and opens once there are two', () => {
    const { result, rerender } = renderHook(
      ({ count }: { count: number }) => useLibraryRail(count),
      { initialProps: { count: 0 } },
    );
    expect(result.current.railCollapsed).toBe(true);
    rerender({ count: 1 });
    expect(result.current.railCollapsed).toBe(true);
    rerender({ count: 2 });
    expect(result.current.railCollapsed).toBe(false);
  });

  it('stays open when the library could not be read', () => {
    const { result } = renderHook(() => useLibraryRail(0, true));
    expect(result.current.railCollapsed).toBe(false);
  });

  it.each([0, 5])('auto-collapses with %i saved charts when requested', (savedCharts) => {
    const { result } = renderHook(() => useLibraryRail(savedCharts, false, true));
    expect(result.current.railCollapsed).toBe(true);
  });

  it('lets an explicitly stored expanded rail override automatic collapse', () => {
    window.localStorage.setItem(RAIL_STORAGE_KEY, 'expanded');
    const { result } = renderHook(() => useLibraryRail(0, false, true));
    expect(result.current.railCollapsed).toBe(false);
  });

  it('lets an explicit choice win over the count and persists it', () => {
    const { result, rerender, unmount } = renderHook(
      ({ count }: { count: number }) => useLibraryRail(count),
      { initialProps: { count: 2 } },
    );
    expect(result.current.railCollapsed).toBe(false);
    act(() => result.current.toggleRail());
    expect(result.current.railCollapsed).toBe(true);
    expect(window.localStorage.getItem(RAIL_STORAGE_KEY)).toBe('collapsed');
    rerender({ count: 5 });
    expect(result.current.railCollapsed).toBe(true);
    unmount();
    // The stored choice is read back on the next mount, not recomputed from
    // the count.
    const remounted = renderHook(() => useLibraryRail(5));
    expect(remounted.result.current.railCollapsed).toBe(true);
  });

  it('does not write anything until the user chooses', () => {
    renderHook(() => useLibraryRail(2));
    expect(window.localStorage.getItem(RAIL_STORAGE_KEY)).toBeNull();
  });
});
