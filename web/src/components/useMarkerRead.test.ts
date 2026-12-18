import { describe, expect, it } from 'vitest';
import { applyMarkerReply, markerReadFor, type MarkerRead } from './useMarkerRead';
import type { CallRow } from '../types/genomics';

const row = { call: { id: 'c1', markerId: 'A' } } as unknown as CallRow;

describe('markerReadFor', () => {
  const readA: MarkerRead = {
    markerId: 'A',
    rows: [row],
    total: 1,
    error: null,
    loading: false,
  };

  it('returns the read for the marker it answered', () => {
    expect(markerReadFor(readA, 'A')).toBe(readA);
  });

  it('never shows one marker’s rows under another marker’s heading', () => {
    // Between the render that switches to B and the effect that starts B's
    // query, the state still holds A's rows.
    expect(markerReadFor(readA, 'B')).toEqual({
      markerId: 'B',
      rows: [],
      total: 0,
      error: null,
      loading: true,
    });
  });

  it('is empty and idle when no marker is open', () => {
    expect(markerReadFor(readA, null)).toEqual({
      markerId: null,
      rows: [],
      total: 0,
      error: null,
      loading: false,
    });
  });
});

describe('applyMarkerReply', () => {
  const readB: MarkerRead = {
    markerId: 'B',
    rows: [],
    total: 0,
    error: null,
    loading: true,
  };

  it('ignores a late reply for a marker the reader has moved past', () => {
    expect(applyMarkerReply(readB, 'A', { rows: [row], total: 1, error: null })).toBe(readB);
  });

  it('applies the reply for the marker it answers', () => {
    expect(applyMarkerReply(readB, 'B', { rows: [row], total: 1, error: null })).toEqual({
      markerId: 'B',
      rows: [row],
      total: 1,
      error: null,
      loading: false,
    });
  });
});
