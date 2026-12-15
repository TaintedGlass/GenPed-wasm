import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultStorage } from './storage';

describe('defaultStorage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('has no storage outside a browser', () => {
    expect(defaultStorage()).toBeNull();
  });

  it('reads localStorage when it is available', () => {
    const local = {} as Storage;
    vi.stubGlobal('window', { localStorage: local });
    expect(defaultStorage()).toBe(local);
  });

  it('returns null instead of throwing when the getter refuses', () => {
    // A browser with site data blocked throws on the property itself, not on
    // getItem: an unguarded read would escape into a React render.
    vi.stubGlobal('window', {
      get localStorage(): Storage {
        throw new Error('SecurityError');
      },
    });
    expect(defaultStorage()).toBeNull();
  });
});
