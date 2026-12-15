import { describe, expect, it } from 'vitest';
import { NOTICE_TIMEOUT_MS, autoDismisses, noticeLifetime } from './notice';

describe('notice timeout policy', () => {
  it('lets a confirmation fade and keeps an error until dismissed', () => {
    expect(autoDismisses('ok')).toBe(true);
    expect(autoDismisses('error')).toBe(false);
    expect(noticeLifetime('ok')).toBe(NOTICE_TIMEOUT_MS);
    // No timer at all for an error: null is what the effect reads.
    expect(noticeLifetime('error')).toBeNull();
  });

  it('keeps the confirmation timeout short enough to feel transient', () => {
    expect(NOTICE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(NOTICE_TIMEOUT_MS).toBeLessThan(10_000);
  });
});
