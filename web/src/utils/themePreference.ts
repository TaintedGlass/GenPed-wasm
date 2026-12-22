/**
 * The theme preference: System, Light or Dark.
 *
 * The preference is stored, not the resolved scheme, so a user who chose
 * "System" follows the operating system when it changes at dusk. The app
 * opens in the Dark workbench style unless the user has chosen otherwise;
 * the resolved scheme is expressed in the document as `data-theme` (absent for
 * System, where the CSS media query decides), which is also what the
 * stylesheet keys on.
 */
import { defaultStorage } from './storage';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ThemeScheme = 'light' | 'dark';

export const DEFAULT_THEME: ThemePreference = 'dark';

/**
 * The storage key for the theme preference.
 *
 * web/index.html reads this key in its pre-paint theme script, before any
 * module loads, so the literal there must change together with this constant:
 * renaming one alone brings back the wrong-theme flash.
 */
export const THEME_STORAGE_KEY = 'genped.theme';

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function readThemePreference(
  storage: Pick<Storage, 'getItem'> | null = defaultStorage(),
): ThemePreference {
  try {
    const stored = storage?.getItem(THEME_STORAGE_KEY);
    return isThemePreference(stored) ? stored : DEFAULT_THEME;
  } catch {
    // Storage can be refused (private mode, blocked cookies): Dark is safe.
    return DEFAULT_THEME;
  }
}

export function resolveThemeScheme(
  preference: ThemePreference,
  systemDark: boolean,
): ThemeScheme {
  if (preference === 'light' || preference === 'dark') return preference;
  return systemDark ? 'dark' : 'light';
}

/**
 * Write the preference and put the resolved attribute on the document.
 * `system` removes the attribute, so the `prefers-color-scheme` media query
 * keeps deciding and the OS change needs no JavaScript.
 */
export function applyTheme(
  preference: ThemePreference,
  doc: Document | null = typeof document === 'undefined' ? null : document,
  storage: Pick<Storage, 'setItem'> | null = defaultStorage(),
): void {
  if (doc) {
    if (preference === 'system') delete doc.documentElement.dataset.theme;
    else doc.documentElement.dataset.theme = preference;
  }
  try {
    storage?.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // A refused write only loses the choice on reload; the current view is fine.
  }
}
