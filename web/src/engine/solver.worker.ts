/**
 * Background solver worker.
 *
 * Large pedigrees (50+ people, or a pedigree with a consanguinity loop) can
 * take long enough that solving on the main thread would stall the chart. The
 * worker loads its own Wasm solver instance and runs the same fallback chain as
 * the main thread: the Rust module when it loads, the TypeScript reference
 * engine when it does not. Replies name the engine that answered, so a caller
 * never has to guess which numbers it is reading.
 *
 * Besides the full report, the worker understands a lean request: the live
 * summary an inspector needs while a slider is dragged. Lean requests are
 * coalesced to at most one solve per frame, because a drag emits faster than a
 * solve completes and only the newest position is worth painting.
 */

import { analyzePedigree } from './genetics';
import { sanitiseInput } from '../wasm/sanitise';
import type {
  AnalysisReport,
  InheritanceMode,
  ModeStatus,
  PedigreeInput,
} from '../types/genetics';

export type WorkerEngine = 'wasm' | 'typescript';

export interface SolveRequest {
  id: number;
  input: PedigreeInput;
  /**
   * Live-update mode: reply with the summary only, not the whole report.
   * Absent reads as `false`, so every request written before this field
   * existed keeps its old behaviour.
   */
  lean?: boolean;
}

/** One mode's live summary: the verdict, the score and the focused person. */
export interface LeanModeSummary {
  mode: InheritanceMode;
  status: ModeStatus;
  logLikelihood: number;
  /** The focused person's carrier risk under this mode, or null without one. */
  carrierRisk: number | null;
}

export interface LeanReport {
  /** The person the carrier risks belong to, when the request focused one. */
  targetId: string | null;
  modes: LeanModeSummary[];
}

export interface SolveResponse {
  id: number;
  /** The request is being started now; the caller's deadline starts here. */
  started?: boolean;
  /** A newer full request replaced this one before it started. */
  superseded?: boolean;
  /** Which engine solved the request. Absent when no solve ran. */
  engine?: WorkerEngine;
  report?: AnalysisReport;
  lean?: LeanReport;
  error?: string;
}

interface WasmGlue {
  default: (input?: RequestInfo | URL | Response | BufferSource | WebAssembly.Module) => Promise<
    unknown
  >;
  evaluate_pedigree: (payload: string) => string;
}

let wasmGlue: WasmGlue | null = null;
let wasmLoad: Promise<WasmGlue | null> | null = null;
let wasmRetired = false;

/**
 * Load the Wasm module inside the worker, at most once.
 *
 * The same fallback the main thread uses: any failure (no WebAssembly support,
 * a blocked fetch, a mismatched build) is logged and answered by the
 * TypeScript reference engine instead of failing the solve.
 */
function loadWasm(): Promise<WasmGlue | null> {
  if (wasmLoad) return wasmLoad;
  wasmLoad = (async () => {
    try {
      const glue = (await import('../wasm/generated/solver_core.js')) as unknown as WasmGlue;
      await glue.default();
      wasmGlue = glue;
      return glue;
    } catch (error) {
      console.warn(
        'The Wasm solver could not be loaded in the worker; using the TypeScript reference engine.',
        error,
      );
      return null;
    }
  })();
  return wasmLoad;
}

/**
 * The shape check the full reply needs before it leaves the worker.
 *
 * The main thread validates reports again before painting them; this guard is
 * only here so a stale module falls back to the reference engine inside the
 * worker instead of shipping an unusable report.
 */
function isUsableReport(report: unknown): report is AnalysisReport {
  if (!report || typeof report !== 'object') return false;
  const candidate = report as Partial<AnalysisReport>;
  return (
    Array.isArray(candidate.modes) &&
    candidate.modes.length > 0 &&
    candidate.modes.every(
      (mode) => mode && typeof mode.status === 'string' && Array.isArray(mode.individuals),
    )
  );
}

export interface SolveOutcome {
  report: AnalysisReport;
  engine: WorkerEngine;
}

/** Solve with the Wasm module when it is healthy, the reference engine otherwise. */
export async function solvePedigree(input: PedigreeInput): Promise<SolveOutcome> {
  if (!wasmRetired) {
    const glue = wasmGlue ?? (await loadWasm());
    if (glue) {
      try {
        const report = JSON.parse(
          glue.evaluate_pedigree(JSON.stringify(sanitiseInput(input))),
        ) as unknown;
        if (isUsableReport(report)) {
          return { report, engine: 'wasm' };
        }
        console.warn(
          'The Wasm solver returned an unexpected report in the worker; using the reference engine.',
        );
      } catch (error) {
        console.warn('The Wasm solver failed in the worker; using the reference engine.', error);
      }
      // The module is not producing usable reports, so it is retired for the
      // rest of this worker's life, exactly as the main thread retires it.
      wasmRetired = true;
      wasmGlue = null;
    }
  }
  return { report: analyzePedigree(input), engine: 'typescript' };
}

/** Read a message off the worker boundary, or null when it is not a request. */
export function parseSolveRequest(data: unknown): SolveRequest | null {
  if (!data || typeof data !== 'object') return null;
  const candidate = data as Partial<SolveRequest>;
  if (typeof candidate.id !== 'number' || !Number.isFinite(candidate.id)) return null;
  const input = candidate.input;
  if (!input || typeof input !== 'object' || !Array.isArray(input.persons)) return null;
  // `lean: false` and a missing field must post the same request as before.
  return { id: candidate.id, input, ...(candidate.lean === true ? { lean: true } : {}) };
}

/**
 * The lean reply: each mode's verdict and score, plus the focused person's
 * carrier risk under that mode.
 */
export function summariseReport(
  report: AnalysisReport,
  targetId: string | null | undefined,
): LeanReport {
  return {
    targetId: targetId ?? null,
    modes: report.modes.map((mode) => {
      const focused =
        targetId == null
          ? undefined
          : mode.target?.id === targetId
            ? mode.target
            : mode.individuals.find((person) => person.id === targetId);
      return {
        mode: mode.mode,
        status: mode.status,
        // JSON cannot carry -Infinity, so the Wasm report sends null for a
        // ruled-out model; the live summary keeps the internal value.
        logLikelihood:
          typeof mode.logLikelihood === 'number'
            ? mode.logLikelihood
            : Number.NEGATIVE_INFINITY,
        carrierRisk: focused ? focused.carrierRisk : null,
      };
    }),
  };
}

export interface SolvePort {
  postMessage: (message: SolveResponse) => void;
}

export interface SolveHandlerOptions {
  /** The solver, injectable so the protocol can be tested without Wasm. */
  solve?: (input: PedigreeInput) => Promise<SolveOutcome>;
  /** The frame scheduler, injectable so coalescing is testable without a clock. */
  schedule?: (callback: () => void) => void;
}

function scheduleFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(callback);
  else setTimeout(callback, 16);
}

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The worker's message handler, split from the worker scope so it can be
 * driven in a test.
 *
 * Full requests are answered one reply each, in the order they were sent.
 * Lean requests collapse: while one solve runs, the newest pending position
 * replaces every older one, and the next solve waits for the next frame.
 */
export function createSolveHandler(
  port: SolvePort,
  options: SolveHandlerOptions = {},
): (data: unknown) => void {
  const solve = options.solve ?? solvePedigree;
  const schedule = options.schedule ?? scheduleFrame;

  let pendingLean: SolveRequest | null = null;
  let leanBusy = false;
  let leanScheduled = false;

  const reply = (request: SolveRequest, outcome: SolveOutcome) => {
    port.postMessage({
      id: request.id,
      engine: outcome.engine,
      ...(request.lean
        ? { lean: summariseReport(outcome.report, request.input.target_individual_id) }
        : { report: outcome.report }),
    });
  };

  const fail = (request: SolveRequest, error: unknown) => {
    port.postMessage({ id: request.id, error: describeError(error) });
  };

  const pumpLean = () => {
    if (leanBusy || !pendingLean) return;
    const request = pendingLean;
    pendingLean = null;
    leanBusy = true;
    void solve(request.input)
      .then((outcome) => reply(request, outcome))
      .catch((error) => fail(request, error))
      .finally(() => {
        leanBusy = false;
        if (!pendingLean) return;
        leanScheduled = true;
        schedule(() => {
          leanScheduled = false;
          pumpLean();
        });
      });
  };

  let pendingFull: SolveRequest | null = null;
  let fullBusy = false;
  let fullScheduled = false;

  const pumpFull = () => {
    if (fullBusy || !pendingFull) return;
    const request = pendingFull;
    pendingFull = null;
    fullBusy = true;
    // Say it started now: the caller's deadline is armed by this message, so
    // time spent queued behind a running solve is not counted against it.
    port.postMessage({ id: request.id, started: true });
    void solve(request.input)
      .then((outcome) => reply(request, outcome))
      .catch((error) => fail(request, error))
      .finally(() => {
        fullBusy = false;
        if (!pendingFull) return;
        fullScheduled = true;
        schedule(() => {
          fullScheduled = false;
          pumpFull();
        });
      });
  };

  return (data) => {
    const request = parseSolveRequest(data);
    if (!request) return;
    if (!request.lean) {
      // A burst of edits queues only the newest full solve: while one is
      // running (or already scheduled), an older queued request is replaced
      // and told it was superseded rather than run pointlessly.
      if (pendingFull) port.postMessage({ id: pendingFull.id, superseded: true });
      pendingFull = request;
      if (fullBusy || fullScheduled) return;
      fullScheduled = true;
      schedule(() => {
        fullScheduled = false;
        pumpFull();
      });
      return;
    }
    // A drag emits faster than a solve: keep only the newest position.
    pendingLean = request;
    if (leanBusy || leanScheduled) return;
    leanScheduled = true;
    schedule(() => {
      leanScheduled = false;
      pumpLean();
    });
  };
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage: (message: SolveResponse) => void;
}

// Absent under Node, where the protocol functions above are imported by tests.
const scope: WorkerScope | null =
  typeof self !== 'undefined' && 'postMessage' in self
    ? (self as unknown as WorkerScope)
    : null;

if (scope) {
  const handleSolve = createSolveHandler(scope);
  scope.onmessage = (event) => handleSolve(event.data);
}
