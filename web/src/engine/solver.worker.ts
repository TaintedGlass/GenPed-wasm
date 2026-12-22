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
 *
 * It also understands an advisor request: the phenotype advisor's burst of
 * per-person re-solves, which used to freeze the main thread. The worker runs
 * them with the same solver chain and answers with one verdict and one score
 * per reading; ranking stays in `advisor.ts`.
 */

import { analyzePedigree, analyzePedigreeLean } from './genetics';
import { isUsableReport, normaliseLeanReport, normaliseReport, sanitiseInput } from '../wasm/sanitise';
import type {
  AnalysisReport,
  InheritanceMode,
  LeanReport,
  ModeStatus,
  PedigreeInput,
} from '../types/genetics';
import { modeStatusOf } from '../utils/modeStatus';

export type { LeanModeSummary, LeanReport } from '../types/genetics';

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

/** One reading of a model for one candidate phenotype: verdict and score. */
export interface AdvisorReading {
  status: ModeStatus;
  logLikelihood: number;
}

/** The two readings a phenotype advisor compares for one person. */
export interface AdvisorEntry {
  id: string;
  ifAffected: AdvisorReading;
  ifUnaffected: AdvisorReading;
}

/** Every candidate's two readings, from one advisor request. */
export interface AdvisorReport {
  entries: AdvisorEntry[];
}

/**
 * A phenotype-advisor request: score `candidates` under one model.
 *
 * The base pedigree crosses the boundary once, not once per solve: the worker
 * re-solves it twice per candidate, with that person affected and unaffected.
 */
export interface AdvisorRequest {
  id: number;
  input: PedigreeInput;
  mode: InheritanceMode;
  candidates: string[];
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
  advisor?: AdvisorReport;
  error?: string;
}

interface WasmGlue {
  default: (input?: RequestInfo | URL | Response | BufferSource | WebAssembly.Module) => Promise<
    unknown
  >;
  evaluate_pedigree: (payload: string) => string;
  evaluate_pedigree_lean: (payload: string) => string;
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
          // The wire shape can carry null for an impossible model; narrow it
          // here, so every reply from this worker is already normalised.
          const normalised = normaliseReport(report);
          if (normalised) return { report: normalised, engine: 'wasm' };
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

/** The lean solver path: Wasm when healthy, the TypeScript reference otherwise. */
export async function solvePedigreeLean(input: PedigreeInput): Promise<LeanOutcome> {
  if (!wasmRetired) {
    const glue = wasmGlue ?? (await loadWasm());
    if (glue) {
      try {
        const raw = JSON.parse(
          glue.evaluate_pedigree_lean(JSON.stringify(sanitiseInput(input))),
        ) as unknown;
        const lean = normaliseLeanReport(raw, input.target_individual_id ?? null);
        if (lean) return { lean, engine: 'wasm' };
        console.warn(
          'The Wasm solver returned an unexpected lean summary in the worker; using the reference engine.',
        );
      } catch (error) {
        console.warn('The Wasm lean solver failed in the worker; using the reference engine.', error);
      }
      wasmRetired = true;
      wasmGlue = null;
    }
  }
  return { lean: analyzePedigreeLean(input), engine: 'typescript' };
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
 * Read an advisor request off the worker boundary, or null when it is not one.
 *
 * Checked before `parseSolveRequest`: an advisor request carries the same id
 * and input, so the full-solve reader would otherwise accept it and solve the
 * unmodified chart instead of the candidate phenotypes.
 */
export function parseAdvisorRequest(data: unknown): AdvisorRequest | null {
  if (!data || typeof data !== 'object') return null;
  const candidate = data as Partial<AdvisorRequest>;
  if (typeof candidate.id !== 'number' || !Number.isFinite(candidate.id)) return null;
  const input = candidate.input;
  if (!input || typeof input !== 'object' || !Array.isArray(input.persons)) return null;
  if (typeof candidate.mode !== 'string' || candidate.mode.length === 0) return null;
  const candidates = candidate.candidates;
  if (!Array.isArray(candidates) || !candidates.every((id) => typeof id === 'string')) {
    return null;
  }
  return {
    id: candidate.id,
    input,
    mode: candidate.mode as InheritanceMode,
    candidates,
  };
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
        status: modeStatusOf(mode),
        // The report is normalised before it reaches a summary, so a ruled-out
        // model already carries -Infinity rather than the wire's null.
        logLikelihood: mode.logLikelihood,
        carrierRisk: focused ? focused.carrierRisk : null,
      };
    }),
  };
}

export interface SolvePort {
  postMessage: (message: SolveResponse) => void;
}

/**
 * One mode's verdict and score from a report.
 *
 * A request that asked for a single mode answers with that mode; the first
 * mode is the fallback for a report that dropped it (both engines filter an
 * unknown mode out), which is the reading the advisor used before the solves
 * moved into the worker.
 */
function readModeReading(report: AnalysisReport, mode: InheritanceMode): AdvisorReading {
  const entry = report.modes.find((candidate) => candidate.mode === mode) ?? report.modes[0];
  return {
    status: entry ? modeStatusOf(entry) : 'RuledOut',
    logLikelihood: entry?.logLikelihood ?? Number.NEGATIVE_INFINITY,
  };
}

/** The same pedigree with one person's phenotype set and only `mode` requested. */
function withPhenotype(
  input: PedigreeInput,
  personId: string,
  affected: boolean,
  mode: InheritanceMode,
): PedigreeInput {
  return {
    ...input,
    persons: input.persons.map((person) =>
      person.id === personId ? { ...person, affected } : person,
    ),
    target_modes: [mode],
  };
}

/** A solved advisor request and the engine that answered the last solve. */
export interface AdvisorOutcome {
  advisor: AdvisorReport;
  engine: WorkerEngine;
}

/**
 * Score every candidate under one model.
 *
 * Each candidate costs two exact re-solves, one per reading, through the same
 * solver chain as a chart solve: Wasm when it loaded, the TypeScript reference
 * engine otherwise. This only produces the readings; `rankSuggestions` in
 * `advisor.ts` decides what they mean.
 */
export async function solveAdvisor(
  request: AdvisorRequest,
  solve: (input: PedigreeInput) => Promise<SolveOutcome> = solvePedigree,
): Promise<AdvisorOutcome> {
  const entries: AdvisorEntry[] = [];
  let engine: WorkerEngine = 'typescript';
  for (const id of request.candidates) {
    const affected = await solve(withPhenotype(request.input, id, true, request.mode));
    const unaffected = await solve(withPhenotype(request.input, id, false, request.mode));
    engine = unaffected.engine;
    entries.push({
      id,
      ifAffected: readModeReading(affected.report, request.mode),
      ifUnaffected: readModeReading(unaffected.report, request.mode),
    });
  }
  return { advisor: { entries }, engine };
}

export interface LeanOutcome {
  lean: LeanReport;
  engine: WorkerEngine;
}

export interface SolveHandlerOptions {
  /** The solver, injectable so the protocol can be tested without Wasm. */
  solve?: (input: PedigreeInput) => Promise<SolveOutcome>;
  /** The lean solver, injectable for the same reason. */
  solveLean?: (input: PedigreeInput) => Promise<LeanOutcome>;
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
  const injectedSolve = options.solve;
  const solveLean =
    options.solveLean ??
    (injectedSolve
      ? async (input: PedigreeInput): Promise<LeanOutcome> => {
          const outcome = await injectedSolve(input);
          return {
            lean: summariseReport(outcome.report, input.target_individual_id),
            engine: outcome.engine,
          };
        }
      : solvePedigreeLean);
  const schedule = options.schedule ?? scheduleFrame;

  let pendingLean: SolveRequest | null = null;
  let leanBusy = false;
  let leanScheduled = false;

  const reply = (request: SolveRequest, outcome: SolveOutcome) => {
    port.postMessage({
      id: request.id,
      engine: outcome.engine,
      report: outcome.report,
    });
  };

  const replyLean = (request: SolveRequest, outcome: LeanOutcome) => {
    port.postMessage({
      id: request.id,
      engine: outcome.engine,
      lean: outcome.lean,
    });
  };

  const fail = (request: { id: number }, error: unknown) => {
    port.postMessage({ id: request.id, error: describeError(error) });
  };

  const pumpLean = () => {
    if (leanBusy || !pendingLean) return;
    const request = pendingLean;
    pendingLean = null;
    leanBusy = true;
    void solveLean(request.input)
      .then((outcome) => replyLean(request, outcome))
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

  // Advisor runs get their own queue, separate from chart solves: a burst of
  // up to 24 re-solves must not replace (or be replaced by) the chart's next
  // report. Only the newest queued run survives a burst, as with full solves.
  let pendingAdvisor: AdvisorRequest | null = null;
  let advisorBusy = false;
  let advisorScheduled = false;

  const pumpAdvisor = () => {
    if (advisorBusy || !pendingAdvisor) return;
    const request = pendingAdvisor;
    pendingAdvisor = null;
    advisorBusy = true;
    void solveAdvisor(request, solve)
      .then((outcome) =>
        port.postMessage({ id: request.id, engine: outcome.engine, advisor: outcome.advisor }),
      )
      .catch((error) => fail(request, error))
      .finally(() => {
        advisorBusy = false;
        if (!pendingAdvisor) return;
        advisorScheduled = true;
        schedule(() => {
          advisorScheduled = false;
          pumpAdvisor();
        });
      });
  };

  return (data) => {
    const advisorRequest = parseAdvisorRequest(data);
    if (advisorRequest) {
      if (pendingAdvisor) port.postMessage({ id: pendingAdvisor.id, superseded: true });
      pendingAdvisor = advisorRequest;
      if (advisorBusy || advisorScheduled) return;
      advisorScheduled = true;
      schedule(() => {
        advisorScheduled = false;
        pumpAdvisor();
      });
      return;
    }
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
