/**
 * The one place the app reaches for localStorage.
 *
 * Reading `window.localStorage` itself can throw: a browser with site data
 * blocked (third-party context, hardened privacy settings) exposes the getter
 * but refuses it with a SecurityError. Every caller must therefore get `null`
 * for "no storage" in exactly the same way, instead of an exception escaping
 * into a React render or an event handler.
 */
export function defaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}
