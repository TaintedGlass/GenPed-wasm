/**
 * Which chart's last solve failed.
 *
 * A failure is kept per tab, not on the report object: the first solve of a
 * chart can fail before any report exists, and a report solved for another
 * chart must never be relabelled as this one's. Returning to the selection
 * whose report is already shown is a cache hit and clears the failure. Pure so
 * the rules are tested without a React renderer.
 */
export interface SolveDisplayState {
  failedTabId: string | null;
}

export const NO_SOLVE_FAILURE: SolveDisplayState = { failedTabId: null };

/** A failed solve marks the tab it ran for. */
export function markSolveFailed(
  state: SolveDisplayState,
  tabId: string | null,
): SolveDisplayState {
  if (!tabId || state.failedTabId === tabId) return state;
  return { failedTabId: tabId };
}

/** Clear the failure; with a tab id, only when it belongs to that tab. */
export function clearSolveFailure(
  state: SolveDisplayState,
  tabId?: string | null,
): SolveDisplayState {
  if (state.failedTabId === null) return state;
  if (tabId !== undefined && state.failedTabId !== tabId) return state;
  return { failedTabId: null };
}

/**
 * Whether the screen is showing an answer that is not current.
 *
 * A first solve that failed has no modes at all, and is still stale: the screen
 * must say the analysis failed instead of showing an empty report as current.
 */
export function isReportStale(
  state: SolveDisplayState,
  activeTabId: string | null,
): boolean {
  return activeTabId !== null && state.failedTabId === activeTabId;
}
