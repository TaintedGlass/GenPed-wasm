/**
 * SolverContext: the analysis report, solve lifecycle and declared evidence.
 */
import { createContext, useContext } from 'react';
import type { AnalysisReport, ModeStatus } from '../../types/genetics';
import type { DeclaredEvidence, DeclaredMarker } from '../../genomics/declaredEvidence';
import type { DosageTable } from '../../genomics/markerEvidence';
import type { SolverBackend, SolverFailureReason } from '../../wasm/engine';

export interface SolverReportState {
  tabId: string | null;
  report: AnalysisReport;
  selectedId: string | null;
  targetPartnerId: string | null;
  engine: SolverBackend;
}

export interface SolverContextValue {
  report: AnalysisReport;
  reportIsStale: boolean;
  reportMatchesSelection: boolean;
  reportState: { tabId: string | null };
  displayedEngine: SolverBackend;
  /** Non-null only when the Wasm solver actually failed to load or was retired. */
  solverFailure: SolverFailureReason | null;
  isComputing: boolean;
  retrySolve: () => void;
  cancelSolve: () => void;
  solveDeadline: boolean;
  evidence: DeclaredEvidence;
  dosageByMarker: Map<string, DosageTable>;
  weighByQuality: boolean;
  setWeighByQuality: (next: boolean) => void;
  setDeclaredMarkers: (next: DeclaredMarker[]) => void;
}

export const SolverContext = createContext<SolverContextValue | null>(null);

export function useSolverContext(): SolverContextValue {
  const value = useContext(SolverContext);
  if (!value) throw new Error('useSolverContext must be used inside SolverContext.Provider.');
  return value;
}

export type { ModeStatus };
