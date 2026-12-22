import { useEffect, useRef } from 'react';
import { fitSheet, growSheet, rectContains, unionRect, type Point, type Rect, type SheetDirection } from '../engine/layout';
import type { Person } from '../types/genetics';
import type { TabPatch } from './useChartEdits';

interface Options {
  activeTabId: string | null;
  persons: Person[];
  positions: Record<string, Point>;
  sheet: Rect | null;
  patchTab: (tabId: string, patch: TabPatch) => void;
  commitChart: (patch: TabPatch) => void;
  suppressSheetFit: { current: boolean };
  manuallyGrown: { current: Set<string> };
}

/**
 * The chart's paper: the sheet follows the pedigree silently, and the grow
 * controls under the chart change it through the undo history.
 */
export function useSheetAutoFit({
  activeTabId,
  persons,
  positions,
  sheet,
  patchTab,
  commitChart,
  suppressSheetFit,
  manuallyGrown,
}: Options) {
  const latest = useRef({ activeTabId, positions, sheet, patchTab, suppressSheetFit, manuallyGrown });
  latest.current = { activeTabId, positions, sheet, patchTab, suppressSheetFit, manuallyGrown };

  // Adding people can land outside the paper, because a new generation is a new
  // row. When that happens the sheet widens to hold them — never while a node is
  // being dragged, which is what used to make the chart stretch without limit.
  // The first time people appear the sheet gets its initial size too. The
  // dependency is `persons`, not the set of ids: a new parent link moves people
  // without changing the cast, and a drag only changes `overrides`.
  useEffect(() => {
    const { activeTabId, positions, sheet, patchTab, suppressSheetFit, manuallyGrown } =
      latest.current;
    // An undo/redo restored the sheet with the people: the user asked for
    // that sheet, so growing it back would make Ctrl+Z look like a no-op.
    if (suppressSheetFit.current) {
      suppressSheetFit.current = false;
      return;
    }
    if (!activeTabId || !persons.length) return;
    const fit = fitSheet(
      persons.map((p) => positions[p.id]).filter((point): point is Point => Boolean(point)),
    );
    if (!sheet) {
      // First people: freeze the sheet at the fitted size without creating an
      // undo entry — this is layout, not a user action, and (S3-1) it does
      // not end a merge suppression either.
      patchTab(activeTabId, { sheet: fit });
      return;
    }
    // A sheet the user deliberately grew keeps its extra room; an auto-fitted
    // sheet follows the pedigree both ways, so it can shrink again after a
    // removed generation or a label that no longer parses as a row.
    const grown = manuallyGrown.current.has(activeTabId);
    const next = grown ? unionRect(sheet, fit) : fit;
    if (rectContains(sheet, next) && rectContains(next, sheet)) return;
    // Enlarge or shrink silently, outside history, so editing a person does
    // not double the number of undo steps. And outside the merge-suppression
    // vote (S3-1): the sheet never ends a suppression — this auto-fit must not
    // disarm one either, and a deliberate grow arrives through `commitChart`.
    patchTab(activeTabId, { sheet: next });
  }, [persons]);

  /**
   * The grow controls under the chart: one press adds one row or column, in
   * any direction, and lands in the same undo history as every other edit.
   */
  const growChartSheet = (direction: SheetDirection) => {
    const current = sheet ?? fitSheet(Object.values(positions));
    if (activeTabId) manuallyGrown.current.add(activeTabId);
    commitChart({ sheet: growSheet(current, direction) });
  };

  return { growChartSheet };
}
