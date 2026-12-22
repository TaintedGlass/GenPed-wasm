import type { Point } from '../engine/layout';
import type { DeclaredMarker } from '../genomics/declaredEvidence';
import type { AnalysisReport, Person, SolverConfig } from '../types/genetics';
import { emptyChartState } from '../utils/tabs';

/**
 * Stable empty fallbacks for the open chart's fields.
 *
 * `activeTab?.config ?? emptyChartState().config` allocated a new object on
 * every render while no chart was open, so every effect listing it as a
 * dependency re-ran for nothing once the last tab was closed. One shared
 * identity keeps those effects quiet; none of these is ever mutated.
 */
export const EMPTY_CONFIG: SolverConfig = emptyChartState().config;
export const EMPTY_MARKERS: DeclaredMarker[] = [];
export const EMPTY_OVERRIDES: Record<string, Point> = {};
export const EMPTY_PERSONS: Person[] = [];
export const EMPTY_COUPLES: string[] = [];

/**
 * The sentence for a declared-marker read that failed.
 *
 * A failed read is unknown, not empty: the chart still lists its markers, so
 * the analysis silently running without them would present a phenotype-only
 * answer as if it had used the calls. The notice says which one is in effect.
 */
export const DECLARED_EVIDENCE_READ_FAILED =
  'Declared marker calls could not be read, so this analysis uses phenotypes only. Edit the chart’s markers or reopen it to retry.';

/** The report shown before the first solve, and after a tab switch. */
export const EMPTY_REPORT: AnalysisReport = {
  schemaVersion: 1,
  modes: [],
  warnings: [],
  individuals: [],
  modelPosterior: [],
  targetModelPosterior: [],
};
