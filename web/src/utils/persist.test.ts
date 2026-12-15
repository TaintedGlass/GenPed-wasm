/**
 * The persistence helpers report whether the write happened.
 *
 * A full or blocked localStorage must not break editing, but it must not look
 * like a save either: the caller uses the boolean to tell the user.
 */
import { describe, expect, it } from 'vitest';
import { emptyChartState, makeTab, persistTabs } from './tabs';
import { persistFamilyStore, type FamilyStore } from './families';
import {
  anyPersistFailed,
  notebookStorageError,
  NO_PERSIST_FAILURES,
  recordPersist,
} from './persist';

function memoryStorage(options: { fail?: boolean } = {}): Storage {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (options.fail) throw new DOMException('quota exceeded', 'QuotaExceededError');
      data.set(key, value);
    },
    removeItem: (key: string) => void data.delete(key),
  } as unknown as Storage;
}

describe('persistence reports failure', () => {
  it('returns true when the tabs were written', () => {
    const storage = memoryStorage();
    const tabs = [makeTab(emptyChartState(), { title: 'One' })];
    expect(persistTabs(tabs, storage)).toBe(true);
    expect(storage.getItem('genped.tabs.v1')).toContain('One');
  });

  it('returns false when there is no storage', () => {
    expect(persistTabs([], null)).toBe(false);
  });

  it('returns false instead of throwing when the write is rejected', () => {
    const storage = memoryStorage({ fail: true });
    expect(persistTabs([makeTab(emptyChartState(), { title: 'One' })], storage)).toBe(false);
  });

  it('reports the family store the same way', () => {
    const store: FamilyStore = { version: 1, families: [], activeId: null };
    expect(persistFamilyStore(store, memoryStorage())).toBe(true);
    expect(persistFamilyStore(store, null)).toBe(false);
    expect(persistFamilyStore(store, memoryStorage({ fail: true }))).toBe(false);
  });
});

describe('tracking refused writes', () => {
  it('a failure stays until that store writes successfully', () => {
    let failures = recordPersist(NO_PERSIST_FAILURES, 'tabs', false);
    expect(anyPersistFailed(failures)).toBe(true);
    // A success in the other store must not hide the tabs failure.
    failures = recordPersist(failures, 'families', true);
    expect(failures.tabs).toBe(true);
    expect(anyPersistFailed(failures)).toBe(true);
    // Only a successful tabs write clears it.
    failures = recordPersist(failures, 'tabs', true);
    expect(anyPersistFailed(failures)).toBe(false);
  });

  it('warns the notebook only about the store that holds the note', () => {
    // The saved-chart library failed, but the notebook lives in the tab store.
    const familiesOnly = recordPersist(NO_PERSIST_FAILURES, 'families', false);
    expect(anyPersistFailed(familiesOnly)).toBe(true);
    expect(notebookStorageError(familiesOnly)).toBe(false);
    // A tab-store failure is the notebook's own.
    const tabsOnly = recordPersist(NO_PERSIST_FAILURES, 'tabs', false);
    expect(notebookStorageError(tabsOnly)).toBe(true);
    // A later successful tabs write clears it even if families still fails.
    expect(
      notebookStorageError(recordPersist(tabsOnly, 'tabs', true)),
    ).toBe(false);
  });
});
