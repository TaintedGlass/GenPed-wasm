/**
 * The next observation worth making.
 *
 * A pedigree screen is only as good as its phenotypes, and the app cannot ask
 * for them one by one the way a geneticist would. This does the asking
 * mechanically: for every person whose phenotype is not recorded, it re-solves
 * the focused model twice, once assuming the person is affected and once
 * unaffected, and reports which reading separates the model most.
 *
 * Each answer is an exact re-solve, not a heuristic, so it is deliberately
 * on-demand: one model, and a bounded number of people. The solves run in the
 * solver worker (Wasm when it loads, the reference engine otherwise), so the
 * chart keeps painting while they run; ranking stays here, pure and testable.
 */
import { analyzePedigree } from './genetics';
import { coupleFromKey } from './relationships';
import type {
  AnalysisReport,
  InheritanceMode,
  MarkerEvidenceRecord,
  ModeStatus,
  PedigreeInput,
  Person,
  SolverConfig,
} from '../types/genetics';
import type {
  AdvisorEntry,
  AdvisorReading,
  AdvisorReport,
  AdvisorRequest,
  WorkerEngine,
} from './solver.worker';
import { modeStatusOf } from '../utils/modeStatus';

export interface PhenotypeSuggestion {
  id: string;
  label: string;
  ifAffected: ModeStatus;
  ifUnaffected: ModeStatus;
  /**
   * How far apart the two readings are, in log-likelihood. Infinite when one
   * reading leaves the model possible and the other does not.
   */
  separation: number;
}

/** How many people one run shows, so a click stays instant. */
export const ADVISOR_MAX_PEOPLE = 6;

/**
 * How many unrecorded people one run re-solves.
 *
 * Each costs two solves, so this, not the shown count, bounds the work: a
 * chart with sixty unrecorded people used to run 120 solves and then keep six.
 * People past the shortlist are simply not scored in this run.
 */
export const ADVISOR_MAX_SCORED = 12;

/**
 * One candidate solve: the verdict and score of a single model.
 *
 * Injectable so the ranking can be tested without a worker, and so a caller
 * that already owns a solver can drive the advisor itself.
 */
export type AdvisorSolve = (input: PedigreeInput) => AdvisorReading | Promise<AdvisorReading>;

export interface PhenotypeAdvisorOptions {
  maxPeople?: number;
  /**
   * Declared marker evidence (`marker_evidence` - the same wire records the
   * chart solve carries, e.g. `declaredEvidence(...).records`). Threaded into
   * every re-solve so the advice is computed on the same evidence the chart
   * verdict shows. Absent (the default) keeps the phenotype-only behaviour.
   */
  marker_evidence?: MarkerEvidenceRecord[] | null;
  /** The solver. Defaults to the advisor worker, then an in-page solve. */
  solve?: AdvisorSolve;
}

/**
 * Pair each candidate's two readings, measure their separation, drop the ones
 * that separate nothing, and keep the strongest `maxPeople`.
 *
 * Pure: no solver, no worker, no DOM. The ranking semantics are the ones the
 * synchronous advisor always had, so the worker only changes where the
 * likelihoods are computed, not which suggestion wins.
 */
export function rankSuggestions(
  readings: AdvisorEntry[],
  persons: Person[],
  maxPeople: number = ADVISOR_MAX_PEOPLE,
): PhenotypeSuggestion[] {
  const labels = new Map(persons.map((person) => [person.id, person.label]));
  return readings
    .map((entry) => {
      const { ifAffected, ifUnaffected } = entry;
      const bothFinite =
        Number.isFinite(ifAffected.logLikelihood) &&
        Number.isFinite(ifUnaffected.logLikelihood);
      const separation = bothFinite
        ? Math.abs(ifAffected.logLikelihood - ifUnaffected.logLikelihood)
        : Number.isFinite(ifAffected.logLikelihood) ||
            Number.isFinite(ifUnaffected.logLikelihood)
          ? Number.POSITIVE_INFINITY
          : 0;
      return {
        id: entry.id,
        label: labels.get(entry.id) ?? entry.id,
        ifAffected: ifAffected.status,
        ifUnaffected: ifUnaffected.status,
        separation,
      };
    })
    .filter((entry) => entry.separation > 1e-9 || entry.ifAffected !== entry.ifUnaffected)
    .sort((a, b) => b.separation - a.separation)
    .slice(0, maxPeople);
}

/** The base pedigree every candidate re-solve starts from. */
function advisorInput(
  persons: Person[],
  couples: string[],
  config: SolverConfig,
  markerEvidence: MarkerEvidenceRecord[] | null,
): PedigreeInput {
  return {
    schema_version: 1,
    persons,
    config,
    couples: couples.flatMap((key) => {
      const pair = coupleFromKey(key);
      return pair ? [pair] : [];
    }),
    // Declared markers are part of the evidence, not an optional extra: a
    // re-solve without them can flip the advice the other way from the chart
    // verdict. Absent when none are declared, which reproduces the
    // phenotype-only answer exactly.
    ...(markerEvidence && markerEvidence.length > 0
      ? { marker_evidence: markerEvidence }
      : {}),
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

/** One mode's verdict and score from a report, as `advisor.ts` reads them. */
function readingOf(report: AnalysisReport, mode: InheritanceMode): AdvisorReading {
  const entry = report.modes.find((candidate) => candidate.mode === mode) ?? report.modes[0];
  return {
    status: entry ? modeStatusOf(entry) : 'RuledOut',
    logLikelihood: entry?.logLikelihood ?? Number.NEGATIVE_INFINITY,
  };
}

/** Solve one candidate through an injected solver, twice. */
async function solveEach(
  input: PedigreeInput,
  mode: InheritanceMode,
  shortlist: Person[],
  solve: AdvisorSolve,
): Promise<AdvisorEntry[]> {
  const entries: AdvisorEntry[] = [];
  for (const person of shortlist) {
    entries.push({
      id: person.id,
      ifAffected: await solve(withPhenotype(input, person.id, true, mode)),
      ifUnaffected: await solve(withPhenotype(input, person.id, false, mode)),
    });
  }
  return entries;
}

/** Let the browser paint and handle input between synchronous solves. */
const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * The in-page fallback, used only when no worker can be created.
 *
 * The solves are synchronous, so the wait between them is yielded: the panel
 * can paint its busy label and input stays live, even though the CPU work
 * still happens here. The worker is the real fix; this keeps the feature.
 */
async function solveLocally(
  input: PedigreeInput,
  mode: InheritanceMode,
  shortlist: Person[],
): Promise<AdvisorEntry[]> {
  const entries: AdvisorEntry[] = [];
  for (const person of shortlist) {
    await yieldToUi();
    const ifAffected = readingOf(
      analyzePedigree(withPhenotype(input, person.id, true, mode)),
      mode,
    );
    await yieldToUi();
    const ifUnaffected = readingOf(
      analyzePedigree(withPhenotype(input, person.id, false, mode)),
      mode,
    );
    entries.push({ id: person.id, ifAffected, ifUnaffected });
  }
  return entries;
}

// --- The advisor's worker client ---
// The worker protocol owns the solves (solver.worker.ts); this side owns one
// worker instance and the request ids that make stale replies harmless.

interface AdvisorWorkerReply {
  id: number;
  engine?: WorkerEngine;
  advisor?: unknown;
  superseded?: boolean;
  error?: string;
}

/** A newer advisor run replaced this one before the worker started it. */
export class AdvisorSupersededError extends Error {
  constructor(message = 'A newer advisor run replaced this request.') {
    super(message);
    this.name = 'AdvisorSupersededError';
  }
}

const ADVISOR_STATUSES: ReadonlySet<unknown> = new Set([
  'Compatible',
  'RuledOut',
  'PossibleWithIncompletePenetranceOrDeNovo',
  'TooComplex',
]);

function isReading(value: unknown): value is AdvisorReading {
  if (!value || typeof value !== 'object') return false;
  const reading = value as Partial<AdvisorReading>;
  return (
    ADVISOR_STATUSES.has(reading.status) &&
    typeof reading.logLikelihood === 'number' &&
    !Number.isNaN(reading.logLikelihood) &&
    reading.logLikelihood !== Number.POSITIVE_INFINITY
  );
}

function isAdvisorReport(value: unknown): value is AdvisorReport {
  if (!value || typeof value !== 'object') return false;
  const report = value as Partial<AdvisorReport>;
  return (
    Array.isArray(report.entries) &&
    report.entries.every(
      (entry) =>
        entry &&
        typeof entry.id === 'string' &&
        isReading(entry.ifAffected) &&
        isReading(entry.ifUnaffected),
    )
  );
}

/** The advisor worker did not answer within its deadline. */
export class AdvisorDeadlineError extends Error {
  constructor(message = 'The advisor worker exceeded its deadline.') {
    super(message);
    this.name = 'AdvisorDeadlineError';
  }
}

/**
 * How long one advisor run may take before its worker is treated as wedged.
 *
 * One request is up to 24 sequential exact re-solves, so this is longer than
 * a single chart solve's deadline; it still bounds a hang that would otherwise
 * leave the panel busy forever.
 */
export const ADVISOR_DEADLINE_MS = 60_000;

interface PendingAdvisor {
  worker: Worker;
  resolve: (report: AdvisorReport) => void;
  reject: (error: unknown) => void;
  clearTimer: () => void;
}

let advisorWorkerInstance: Worker | null = null;
let advisorWorkerUnavailable = false;
let advisorRequestId = 0;
const pendingAdvisor = new Map<number, PendingAdvisor>();

/**
 * Forget a worker and reject only the requests that were posted to it.
 *
 * A late error from a replaced worker must not reject a newer worker's
 * request; the owner check is what keeps those apart.
 */
function failAdvisorWorker(worker: Worker, error: unknown): void {
  for (const [id, pending] of [...pendingAdvisor]) {
    if (pending.worker !== worker) continue;
    pendingAdvisor.delete(id);
    pending.clearTimer();
    pending.reject(error);
  }
  worker.terminate();
  if (advisorWorkerInstance === worker) advisorWorkerInstance = null;
}

/**
 * The advisor's worker, created at most once.
 *
 * Its own instance, not the chart solver's: an advisor run is a burst of up to
 * 24 solves, and on a shared worker the chart's next report would queue behind
 * all of them. The worker loads its own Wasm module on first use, exactly like
 * the chart's, and falls back to the reference engine when it cannot.
 */
function advisorWorker(): Worker | null {
  if (typeof Worker === 'undefined' || advisorWorkerUnavailable) return null;
  if (advisorWorkerInstance) return advisorWorkerInstance;
  try {
    const created = new Worker(new URL('./solver.worker.ts', import.meta.url), {
      type: 'module',
    });
    created.onmessage = (event: MessageEvent<AdvisorWorkerReply>) => {
      const reply = event.data;
      const pending = pendingAdvisor.get(reply.id);
      if (!pending) return;
      pendingAdvisor.delete(reply.id);
      if (reply.superseded) {
        pending.reject(new AdvisorSupersededError());
      } else if (reply.error) {
        pending.reject(new Error(reply.error));
      } else if (isAdvisorReport(reply.advisor)) {
        pending.resolve(reply.advisor);
      } else {
        pending.reject(new Error('The advisor worker returned an unexpected report shape.'));
      }
    };
    created.onerror = (event) => {
      // Reject everything this worker owed, then forget it so a later run can
      // try a fresh one instead of waiting forever on a dead instance. Only
      // requests posted to this worker are rejected: a late error from a
      // replaced worker must not settle a newer worker's request.
      failAdvisorWorker(created, event);
    };
    advisorWorkerInstance = created;
  } catch (error) {
    console.warn('The advisor worker could not be created; scoring on the main thread.', error);
    advisorWorkerUnavailable = true;
  }
  return advisorWorkerInstance;
}

/** Post one advisor request and settle when its reply arrives or its deadline passes. */
function postAdvisorRequest(worker: Worker, request: AdvisorRequest): Promise<AdvisorReport> {
  return new Promise<AdvisorReport>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    pendingAdvisor.set(request.id, {
      worker,
      resolve: (report) => {
        clearTimer();
        resolve(report);
      },
      reject: (error) => {
        clearTimer();
        reject(error);
      },
      clearTimer,
    });
    timer = setTimeout(() => {
      if (!pendingAdvisor.has(request.id)) return;
      console.warn('The advisor worker exceeded its deadline; dropping it.');
      failAdvisorWorker(worker, new AdvisorDeadlineError());
    }, ADVISOR_DEADLINE_MS);
    try {
      worker.postMessage(request);
    } catch (error) {
      const pending = pendingAdvisor.get(request.id);
      pendingAdvisor.delete(request.id);
      pending?.clearTimer();
      reject(error);
    }
  });
}

/** Run the shortlist in the worker, or in the page when no worker exists. */
async function solveThroughWorker(
  input: PedigreeInput,
  mode: InheritanceMode,
  shortlist: Person[],
): Promise<AdvisorEntry[]> {
  const worker = advisorWorker();
  if (!worker) return solveLocally(input, mode, shortlist);
  const request: AdvisorRequest = {
    id: (advisorRequestId += 1),
    input,
    mode,
    candidates: shortlist.map((person) => person.id),
  };
  try {
    return (await postAdvisorRequest(worker, request)).entries;
  } catch (error) {
    // Superseded means a newer run owns the answer: re-solving here would
    // duplicate it (and the caller drops this result by request id anyway).
    // A deadline means the worker already wedged on this pedigree: re-running
    // the same solves on the main thread would freeze the page instead.
    if (error instanceof AdvisorSupersededError || error instanceof AdvisorDeadlineError) {
      throw error;
    }
    console.warn('The advisor worker failed; scoring on the main thread.', error);
    return solveLocally(input, mode, shortlist);
  }
}

/**
 * Score the unrecorded phenotypes of one model.
 *
 * Resolves with the ranked shortlist. The caller keeps the right to drop the
 * answer: a new run, a mode switch or a chart edit makes it stale by request
 * id, which is why the worker says which run answered.
 */
export async function phenotypeAdvisor(
  persons: Person[],
  couples: string[],
  config: SolverConfig,
  mode: InheritanceMode,
  options: PhenotypeAdvisorOptions = {},
): Promise<PhenotypeSuggestion[]> {
  const maxPeople = options.maxPeople ?? ADVISOR_MAX_PEOPLE;
  const unknown = persons.filter((person) => person.affected === null);
  if (unknown.length === 0 || persons.length === 0) return [];
  // Bound the work before solving, not after: the cap below only bounds what
  // is shown, and every scored person costs two re-solves.
  const shortlist = unknown.slice(0, ADVISOR_MAX_SCORED);
  const input = advisorInput(persons, couples, config, options.marker_evidence ?? null);

  const readings = options.solve
    ? await solveEach(input, mode, shortlist, options.solve)
    : await solveThroughWorker(input, mode, shortlist);
  return rankSuggestions(readings, persons, maxPeople);
}
