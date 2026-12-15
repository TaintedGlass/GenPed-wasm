import { describe, expect, it } from 'vitest';
import {
  clearSolveFailure,
  isReportStale,
  markSolveFailed,
  NO_SOLVE_FAILURE,
} from './solveDisplay';

describe('the solve failure state', () => {
  it('marks the tab whose solve failed', () => {
    const failed = markSolveFailed(NO_SOLVE_FAILURE, 'tab-1');
    expect(failed).toEqual({ failedTabId: 'tab-1' });
    expect(isReportStale(failed, 'tab-1')).toBe(true);
    // A failure in another tab says nothing about this one.
    expect(isReportStale(failed, 'tab-2')).toBe(false);
  });

  it('reports a first solve that failed, before any report exists', () => {
    // The old rule required a non-empty report, so the very first failure
    // showed nothing at all.
    expect(isReportStale(markSolveFailed(NO_SOLVE_FAILURE, 'tab-1'), 'tab-1')).toBe(true);
    expect(isReportStale(NO_SOLVE_FAILURE, null)).toBe(false);
  });

  it('clears on a cache hit for the shown tab, but not for another', () => {
    const failed = markSolveFailed(NO_SOLVE_FAILURE, 'tab-1');
    expect(clearSolveFailure(failed, 'tab-2')).toBe(failed);
    const cleared = clearSolveFailure(failed, 'tab-1');
    expect(cleared).toEqual(NO_SOLVE_FAILURE);
    expect(isReportStale(cleared, 'tab-1')).toBe(false);
  });

  it('clears everything after a successful solve', () => {
    const failed = markSolveFailed(NO_SOLVE_FAILURE, 'tab-1');
    expect(clearSolveFailure(failed)).toEqual(NO_SOLVE_FAILURE);
  });
});
