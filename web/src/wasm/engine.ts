/**
 * The Rust/Wasm solver boundary.
 *
 * The Wasm module is the fast path: it returns the same report JSON as the
 * TypeScript reference engine in `engine/genetics.ts`, without the JSON
 * round-trip through `serde`. If the module cannot be loaded — no WebAssembly
 * support, a blocked fetch, a mismatched build — the app falls back to the
 * reference engine and says so, rather than showing nothing.
 */
import { analyzePedigree as analyzeWithTypeScript } from '../engine/genetics';
import type { LeanReport, SolveRequest, WorkerEngine } from '../engine/solver.worker';
import { MODES, type AnalysisReport, type PedigreeInput } from '../types/genetics';
import { normaliseReport, sanitiseInput } from './sanitise';

export type SolverBackend = 'wasm' | 'typescript' | 'loading';

interface WasmModule {
  default: (input?: RequestInfo | URL | Response | BufferSource | WebAssembly.Module) => Promise<
    unknown
  >;
  evaluate_pedigree: (payload: string) => string;
}

let backend: SolverBackend = 'loading';
let module: WasmModule | null = null;
let loading: Promise<SolverBackend> | null = null;

/** Which engine produced the reports currently on screen. */
export function solverBackend(): SolverBackend {
  return backend;
}

/**
 * Load the Wasm module, at most once.
 *
 * The promise resolves to the backend in use, so a caller can report which
 * engine answered without inspecting the module itself.
 */
export async function loadSolver(): Promise<SolverBackend> {
  if (loading) {
    // The stored promise settles once, but the backend can change after it (a
    // bad report retires the module), so report the current one rather than
    // the value the first load resolved to.
    await loading;
    return backend;
  }
  loading = (async () => {
    try {
      const loaded = (await import('./generated/solver_core.js')) as unknown as WasmModule;
      await loaded.default();
      module = loaded;
      backend = 'wasm';
    } catch (error) {
      console.warn(
        'The Wasm solver could not be loaded; using the TypeScript reference engine.',
        error,
      );
      backend = 'typescript';
    }
    return backend;
  })();
  return loading;
}

/**
 * A report the UI can render.
 *
 * The report crosses a boundary, so its shape is checked before it reaches
 * the components. A stale module or a renamed field must degrade to the
 * reference engine, never to a blank page: every field the UI reads without a
 * guard is checked here, not just the arrays at the top level.
 */
function isUsableReport(report: unknown): report is AnalysisReport {
  if (!report || typeof report !== 'object') return false;
  const candidate = report as Partial<AnalysisReport>;
  if (typeof candidate.schemaVersion !== 'number') return false;
  if (!Array.isArray(candidate.modes) || candidate.modes.length === 0) return false;
  // The App renders each warning and conflict as a React child; an object
  // element would throw into the ErrorBoundary instead of showing a notice.
  if (!Array.isArray(candidate.warnings)) return false;
  if (!candidate.warnings.every((warning) => typeof warning === 'string')) return false;
  if (!Array.isArray(candidate.individuals)) return false;
  if (!Array.isArray(candidate.modelPosterior)) return false;
  if (!Array.isArray(candidate.targetModelPosterior)) return false;
  if (
    !candidate.individuals.every(
      (person) => person && typeof person.id === 'string' && typeof person.label === 'string',
    )
  ) {
    return false;
  }
  // A weight becomes "37%" prose. A NaN or Infinity would print as such, and a
  // structured-cloned worker reply really can carry either, so both posterior
  // lists are refused unless every weight is finite.
  if (
    !candidate.modelPosterior.every(
      (entry) =>
        entry &&
        typeof entry.mode === 'string' &&
        typeof entry.weight === 'number' &&
        Number.isFinite(entry.weight),
    )
  ) {
    return false;
  }
  if (
    !candidate.targetModelPosterior.every(
      (entry) =>
        entry &&
        typeof entry.id === 'string' &&
        typeof entry.label === 'string' &&
        Array.isArray(entry.posterior) &&
        entry.posterior.every(
          (weight) =>
            weight &&
            typeof weight.mode === 'string' &&
            typeof weight.weight === 'number' &&
            Number.isFinite(weight.weight),
        ),
    )
  ) {
    return false;
  }
  return candidate.modes.every(
    (mode) =>
      mode &&
      typeof mode.mode === 'string' &&
      typeof mode.status === 'string' &&
      Array.isArray(mode.conflicts) &&
      mode.conflicts.every((conflict) => typeof conflict === 'string') &&
      Array.isArray(mode.individuals) &&
      mode.individuals.every(
        (person) =>
          person &&
          typeof person.id === 'string' &&
          Array.isArray(person.posteriors) &&
          typeof person.carrierRisk === 'number',
      ) &&
      typeof mode.explanation === 'string' &&
      (mode.target == null ||
        (typeof mode.target.id === 'string' && Array.isArray(mode.target.posteriors))) &&
      (mode.couple == null ||
        (typeof mode.couple.partnerId === 'string' && Boolean(mode.couple.childRisk))),
  );
}

const LEAN_MODES: ReadonlySet<unknown> = new Set(MODES.map((mode) => mode.id));
// The ModeStatus union: a status becomes a label and a summary line.
const LEAN_STATUSES: ReadonlySet<unknown> = new Set([
  'Compatible',
  'RuledOut',
  'PossibleWithIncompletePenetranceOrDeNovo',
  'TooComplex',
]);

/**
 * A lean summary the UI can paint.
 *
 * The summary crosses the worker boundary like a full report, so it is checked
 * the same way: a stale module must not paint an unknown mode or status, a NaN
 * likelihood, or a non-finite carrier risk onto the live report. -Infinity is a
 * legitimate likelihood for a ruled-out model; NaN and +Infinity are not.
 */
function isUsableLean(lean: unknown): lean is LeanReport {
  if (!lean || typeof lean !== 'object') return false;
  const candidate = lean as Partial<LeanReport>;
  if (candidate.targetId !== null && typeof candidate.targetId !== 'string') return false;
  return (
    Array.isArray(candidate.modes) &&
    candidate.modes.every(
      (mode) =>
        mode &&
        LEAN_MODES.has(mode.mode) &&
        LEAN_STATUSES.has(mode.status) &&
        typeof mode.logLikelihood === 'number' &&
        !Number.isNaN(mode.logLikelihood) &&
        mode.logLikelihood !== Number.POSITIVE_INFINITY &&
        (mode.carrierRisk === null ||
          (typeof mode.carrierRisk === 'number' && Number.isFinite(mode.carrierRisk))),
    )
  );
}

/**
 * Screen a pedigree with the Wasm solver.
 *
 * The report is returned as the engine's own shape, so the UI needs no
 * translation layer between the two backends.
 */
export function evaluatePedigree(input: PedigreeInput): AnalysisReport {
  if (backend === 'wasm' && module) {
    try {
      const payload = JSON.stringify(sanitiseInput(input));
      const report = JSON.parse(module.evaluate_pedigree(payload)) as unknown;
      if (isUsableReport(report)) {
        const normalised = normaliseReport(report);
        if (normalised) return normalised;
      }
      console.warn(
        'The Wasm solver returned a report in an unexpected shape; using the reference engine.',
      );
    } catch (error) {
      console.warn('The Wasm solver failed; using the reference engine.', error);
    }
    // The module is not producing usable reports, so it is retired for the
    // rest of the session.
    backend = 'typescript';
    module = null;
  }
  return analyzeWithTypeScript(input);
}

/**
 * Pedigrees at or above this size are solved in a worker.
 *
 * Peeling is linear-ish on a family tree, but a large pedigree with a loop can
 * still take a noticeable moment. Below the threshold the synchronous path is
 * faster than the message round-trip.
 *
 * Exported so the UI asks for a background solve on exactly the pedigrees the
 * solver would send to the worker.
 */
export const WORKER_THRESHOLD = 50;

/**
 * A worker solve longer than this is abandoned instead of waiting forever.
 *
 * Peeling is fast on real pedigrees; a pathological loop (or a bug) is the
 * case this exists for. The worker is terminated on expiry, because a worker
 * still stuck in the bad solve would fail every later request too.
 */
export const WORKER_DEADLINE_MS = 20_000;

/**
 * How long a request may sit in the worker's queue without starting.
 *
 * The solve deadline above is armed by the worker's "started" message, so a
 * worker wedged in an earlier solve (or in a stuck lean solve) would never
 * start the queued request and never give it a deadline: one stuck solve would
 * disable the solver for the rest of the session. This absolute cap, measured
 * from postMessage, closes that hole. It is several solve deadlines long so a
 * genuinely deep queue is not punished, while a wedged worker is still
 * replaced in bounded time.
 */
export const WORKER_QUEUE_DEADLINE_MS = WORKER_DEADLINE_MS * 3;

/** The worker did not answer within its deadline. */
export class SolverDeadlineError extends Error {
  constructor(message = 'The solver worker exceeded its deadline.') {
    super(message);
    this.name = 'SolverDeadlineError';
  }
}

/** A newer queued solve replaced this one before it ran. */
export class SolverSupersededError extends Error {
  constructor(message = 'A newer solve replaced this queued request.') {
    super(message);
    this.name = 'SolverSupersededError';
  }
}

interface WorkerReply {
  id: number;
  /** The worker picked this request up; the deadline starts here, not at post. */
  started?: boolean;
  /** A newer full request replaced this one before it started. */
  superseded?: boolean;
  engine?: WorkerEngine;
  report?: unknown;
  lean?: LeanReport;
  error?: string;
}

/** A solved report together with the engine that produced it. */
export interface SolvedPedigree {
  report: AnalysisReport;
  engine: SolverBackend;
}

interface PendingSolve {
  resolve: (solved: SolvedPedigree) => void;
  reject: (error: unknown) => void;
  /** Start the deadline clock; called when the worker reports it began. */
  arm: () => void;
  /** When this request was first posted: the queue budget starts here. */
  postedAt: number;
  /** Re-post on a fresh worker with what is left of the queue budget. */
  retry: (worker: Worker, remainingMs: number) => void;
}

let solverWorker: Worker | null = null;
let workerRequestId = 0;
const pendingSolves = new Map<number, PendingSolve>();

function getSolverWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (solverWorker) return solverWorker;
  try {
    solverWorker = new Worker(new URL('../engine/solver.worker.ts', import.meta.url), {
      type: 'module',
    });
    solverWorker.onmessage = (event: MessageEvent<WorkerReply>) => {
      const { id, started, superseded, engine, report, lean, error } = event.data;
      if (started) {
        // The solve left the queue: only now does its deadline begin, so a
        // deep queue cannot expire a request that never ran.
        pendingSolves.get(id)?.arm();
        return;
      }
      if (superseded) {
        const pending = pendingSolves.get(id);
        if (!pending) return;
        pendingSolves.delete(id);
        pending.reject(new SolverSupersededError());
        return;
      }
      if (lean) {
        // Lean requests are coalesced inside the worker, so a reply for an
        // older position is already stale: only the newest id paints.
        if (id === latestLeanId) {
          if (isUsableLean(lean)) {
            leanCallback?.({ engine: engine ?? 'typescript', ...lean });
          } else {
            console.warn(
              'The lean solver returned a summary in an unexpected shape; waiting for the full solve.',
            );
          }
        }
        return;
      }
      if (error && id === latestLeanId && !pendingSolves.has(id)) {
        // A lean failure has no pending full solve to reject it: without this
        // the drag would silently stop updating. The full solve still follows.
        console.warn('The lean solver failed; the full solve will follow.', error);
        return;
      }
      const pending = pendingSolves.get(id);
      if (!pending) return;
      pendingSolves.delete(id);
      if (error) pending.reject(new Error(error));
      else if (isUsableReport(report)) {
        const normalised = normaliseReport(report);
        if (normalised) pending.resolve({ report: normalised, engine: engine ?? solverBackend() });
        else pending.reject(new Error('The worker returned an unexpected report shape.'));
      } else pending.reject(new Error('The worker returned an unexpected report shape.'));
    };
    solverWorker.onerror = (event) => {
      // A terminated worker can still deliver a late error. It must not reject
      // the solves of the worker that replaced it.
      if (event.target !== solverWorker) return;
      for (const pending of pendingSolves.values()) pending.reject(event);
      pendingSolves.clear();
      solverWorker?.terminate();
      solverWorker = null;
    };
  } catch (error) {
    console.warn('The solver worker could not be created; solving on the main thread.', error);
    solverWorker = null;
  }
  return solverWorker;
}

/**
 * Give up on a worker that cannot make progress: replace it, fail only the
 * requests whose queue budget is spent, and re-post the rest on the fresh one.
 *
 * The queue deadline that triggers this is one request's, not every pending
 * request's: rejecting the whole queue punished solves posted a moment ago
 * for an earlier one's stuck worker. Re-posting keeps their own (shorter)
 * remaining budget, so a genuinely wedged worker still expires them in
 * bounded time instead of retrying forever.
 */
function abandonWorker(worker: Worker): void {
  if (solverWorker !== worker) return;
  // Drop the message handler first: a message the terminated worker already
  // queued must not answer a request that now lives on its replacement.
  worker.onmessage = null;
  worker.terminate();
  solverWorker = null;
  if (pendingSolves.size === 0) return;
  const now = Date.now();
  const fresh = getSolverWorker();
  for (const [id, pending] of [...pendingSolves]) {
    const remaining = WORKER_QUEUE_DEADLINE_MS - (now - pending.postedAt);
    if (!fresh || remaining <= 0) {
      pendingSolves.delete(id);
      pending.reject(new SolverDeadlineError());
    } else {
      pending.retry(fresh, remaining);
    }
  }
}

/**
 * Screen a pedigree, off the main thread when it is large enough to matter.
 *
 * The result has the same report shape as `evaluatePedigree`, plus the engine
 * that answered, so the footer can name the backend that produced what is on
 * screen instead of the main thread's backend.
 */
export function evaluatePedigreeAsync(input: PedigreeInput): Promise<SolvedPedigree> {
  if (input.persons.length < WORKER_THRESHOLD) {
    return Promise.resolve({ report: evaluatePedigree(input), engine: solverBackend() });
  }
  const worker = getSolverWorker();
  if (!worker) {
    return Promise.resolve({ report: evaluatePedigree(input), engine: solverBackend() });
  }
  return new Promise<SolvedPedigree>((resolve, reject) => {
    const id = (workerRequestId += 1);
    let deadline: ReturnType<typeof setTimeout> | null = null;
    let queueWait: ReturnType<typeof setTimeout> | null = null;
    // The worker this request is currently posted to. A retry moves it.
    let postedWorker = worker;
    const clearTimers = () => {
      if (deadline !== null) clearTimeout(deadline);
      if (queueWait !== null) clearTimeout(queueWait);
      deadline = null;
      queueWait = null;
    };
    const armQueueWait = (target: Worker, delay: number) => {
      queueWait = setTimeout(() => {
        queueWait = null;
        if (!pendingSolves.has(id)) return;
        abandonWorker(target);
      }, delay);
    };
    const pending: PendingSolve = {
      postedAt: Date.now(),
      resolve: (solved) => {
        clearTimers();
        resolve(solved);
      },
      reject: (error) => {
        clearTimers();
        reject(error);
      },
      arm: () => {
        // The request left the queue: its solve deadline replaces the queue cap.
        if (queueWait !== null) {
          clearTimeout(queueWait);
          queueWait = null;
        }
        if (deadline !== null) return;
        deadline = setTimeout(() => {
          const entry = pendingSolves.get(id);
          // Already answered (or this worker was torn down): the timer is late.
          if (!entry) return;
          pendingSolves.delete(id);
          entry.reject(new SolverDeadlineError());

          // An abandoned solve keeps its timer even when the caller has moved
          // on. It must not terminate the worker a newer solve is using: leave
          // the worker alone while something newer is waiting, and let that
          // request's own queue deadline decide. Only a deadline with nothing
          // newer behind it tears the worker down.
          const hasNewer = [...pendingSolves.keys()].some((pendingId) => pendingId > id);
          if (hasNewer || solverWorker !== postedWorker) return;
          abandonWorker(postedWorker);
        }, WORKER_DEADLINE_MS);
      },
      retry: (target, remainingMs) => {
        // A started solve is re-run from scratch: drop its old deadline and
        // let the new worker's "started" arm a fresh one. The queue budget is
        // not reset, so a worker that keeps wedging still expires this.
        if (deadline !== null) {
          clearTimeout(deadline);
          deadline = null;
        }
        // The old queue timer is re-armed below; leaving it would fire for a
        // request that now lives on the new worker (and wipe the new handle).
        if (queueWait !== null) {
          clearTimeout(queueWait);
          queueWait = null;
        }
        postedWorker = target;
        armQueueWait(target, remainingMs);
        target.postMessage({ id, input });
      },
    };
    // Absolute cap from postMessage: the worker may never start this request
    // (a stuck solve blocks its message loop), so waiting for "started" alone
    // is not a bound. Expiry means the worker cannot make progress, not that
    // this request is slow, so the whole worker is replaced.
    armQueueWait(worker, WORKER_QUEUE_DEADLINE_MS);
    pendingSolves.set(id, pending);
    worker.postMessage({ id, input });
  }).catch((error) => {
    // A deadline is not a reason to re-run the same solve on the main thread:
    // that would freeze the page the worker exists to keep responsive.
    if (error instanceof SolverDeadlineError || error instanceof SolverSupersededError) {
      throw error;
    }
    // The worker is an optimisation, not the only path: if it dies, answer on
    // the main thread rather than leaving the chart with no report at all.
    console.warn('The solver worker failed; solving on the main thread.', error);
    return { report: evaluatePedigree(input), engine: solverBackend() };
  });
}

/** A live summary of one solve, as painted while a slider is dragged. */
export interface LeanUpdate extends LeanReport {
  engine: SolverBackend;
}

let latestLeanId = 0;
let leanCallback: ((update: LeanUpdate) => void) | null = null;

/**
 * The lean projection used when there is no worker to ask.
 *
 * Mirrors the worker's `summariseReport`: the same fields from the same
 * report, so a listener cannot tell which side answered.
 */
function summariseLocally(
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
        logLikelihood:
          typeof mode.logLikelihood === 'number'
            ? mode.logLikelihood
            : Number.NEGATIVE_INFINITY,
        carrierRisk: focused ? focused.carrierRisk : null,
      };
    }),
  };
}

/**
 * Ask for the live summary of a solve, for slider drags on large pedigrees.
 *
 * The worker coalesces a burst of calls to at most one solve per frame and
 * only the newest reply reaches `onUpdate`, so a caller may fire this on every
 * slider event. Without a worker the pedigree is solved here and the same
 * summary is projected from the full report.
 */
export function evaluatePedigreeLean(
  input: PedigreeInput,
  onUpdate: (update: LeanUpdate) => void,
): void {
  const worker = getSolverWorker();
  if (!worker) {
    // The local fallback solves synchronously, and a solve can throw. The lean
    // summary is an optimisation on the way to the full solve: a failure must
    // not escape into the caller's effect and take the chart down with it.
    try {
      const summary = summariseLocally(evaluatePedigree(input), input.target_individual_id);
      onUpdate({ engine: solverBackend(), ...summary });
    } catch (error) {
      console.warn('The lean solver failed; the full solve will follow.', error);
    }
    return;
  }
  latestLeanId = (workerRequestId += 1);
  leanCallback = onUpdate;
  const request: SolveRequest = { id: latestLeanId, input, lean: true };
  worker.postMessage(request);
}
