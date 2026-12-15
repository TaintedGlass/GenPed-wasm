import { describe, expect, it } from 'vitest';
import { MAX_ZOOM, MIN_ZOOM, clampZoom } from './zoom';

describe('clampZoom', () => {
  it('keeps a value inside the readable range untouched', () => {
    expect(clampZoom(1)).toBe(1);
    expect(clampZoom(2.5)).toBe(2.5);
  });

  it('stops at the legible floor instead of shrinking to a speck', () => {
    expect(MIN_ZOOM).toBe(0.25);
    expect(clampZoom(1e-4)).toBe(0.25);
    expect(clampZoom(0)).toBe(0.25);
    expect(clampZoom(-3)).toBe(0.25);
  });

  it('stops at the cap', () => {
    expect(MAX_ZOOM).toBe(4);
    expect(clampZoom(10)).toBe(4);
  });

  it('returns the neutral zoom for a non-finite reading instead of poisoning the view', () => {
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(Number.POSITIVE_INFINITY)).toBe(1);
    expect(clampZoom(Number.NEGATIVE_INFINITY)).toBe(1);
  });
});
