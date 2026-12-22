import { describe, expect, it } from 'vitest';
import {
  THEME_STORAGE_KEY,
  applyTheme,
  isThemePreference,
  readThemePreference,
  resolveThemeScheme,
} from './themePreference';

function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    data,
  };
}

function fakeDocument() {
  const dataset: Record<string, string | undefined> = {};
  return { documentElement: { dataset } } as unknown as Document;
}

describe('theme preference', () => {
  it('only accepts the three known preferences', () => {
    expect(isThemePreference('system')).toBe(true);
    expect(isThemePreference('light')).toBe(true);
    expect(isThemePreference('dark')).toBe(true);
    expect(isThemePreference('sepia')).toBe(false);
    expect(isThemePreference(null)).toBe(false);
  });

  it('resolves System from the operating system and keeps an explicit choice', () => {
    expect(resolveThemeScheme('system', true)).toBe('dark');
    expect(resolveThemeScheme('system', false)).toBe('light');
    expect(resolveThemeScheme('light', true)).toBe('light');
    expect(resolveThemeScheme('dark', false)).toBe('dark');
  });

  it('reads the stored preference, defaulting to Dark', () => {
    expect(readThemePreference(fakeStorage())).toBe('dark');
    expect(readThemePreference(fakeStorage({ [THEME_STORAGE_KEY]: 'dark' }))).toBe('dark');
    expect(readThemePreference(fakeStorage({ [THEME_STORAGE_KEY]: 'system' }))).toBe('system');
    expect(readThemePreference(fakeStorage({ [THEME_STORAGE_KEY]: 'sepia' }))).toBe('dark');
    expect(readThemePreference(null)).toBe('dark');
  });

  it('writes the preference and sets the resolved attribute', () => {
    const doc = fakeDocument();
    const storage = fakeStorage();
    applyTheme('dark', doc, storage);
    expect(doc.documentElement.dataset.theme).toBe('dark');
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('dark');

    applyTheme('light', doc, storage);
    expect(doc.documentElement.dataset.theme).toBe('light');

    applyTheme('system', doc, storage);
    expect(doc.documentElement.dataset.theme).toBeUndefined();
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('system');
  });

  it('survives storage that refuses to write', () => {
    const doc = fakeDocument();
    const refusing = {
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(() => applyTheme('dark', doc, refusing)).not.toThrow();
    expect(doc.documentElement.dataset.theme).toBe('dark');
  });
});
