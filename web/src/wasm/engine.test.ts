/**
 * The Wasm boundary.
 *
 * `engine.ts` must never trust the module: a report can be malformed, a
 * likelihood can arrive as `null` (JSON has no -Infinity), a payload can hold
 * values the strict Rust deserialiser would reject, and the module itself can
 * throw. Each failure has one documented answer - normalise, sanitise, or
 * retire the module and let the reference engine solve - and this suite pins
 * all of them without needing a compiled `.wasm`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnalysisReport, PedigreeInput, Person, WireAnalysisReport } from '../types/genetics';
import { analyzePedigree } from '../engine/genetics';
import { DEFAULT_CONFIG } from '../types/genetics';
import { normaliseReport } from './sanitise';
import { at } from '../utils/at';

const { evaluate, evaluateLean, loadModule } = vi.hoisted(() => ({
  evaluate: vi.fn(),
  evaluateLean: vi.fn(),
  loadModule: vi.fn(),
}));

vi.mock('./generated/solver_core.js', () => ({
  default: () => loadModule(),
  evaluate_pedigree: (payload: string) => evaluate(payload),
  evaluate_pedigree_lean: (payload: string) => evaluateLean(payload),
}));

type Engine = typeof import('./engine');

/** The Worker the boundary would spawn, driven by hand. */
class FakeWorker {
  static instances: FakeWorker[] = [];
  constructor() {
    FakeWorker.instances.push(this);
  }
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  posted: unknown[] = [];
  terminated = false;
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  reply(data: unknown) {
    this.onmessage?.({ data } as MessageEvent);
  }
}

function largeInput(): PedigreeInput {
  return input({
    persons: Array.from({ length: 50 }, (_, index) =>
      person(`p${index}`, index % 2 ? 'Male' : 'Female'),
    ),
  });
}

async function freshEngine(): Promise<Engine> {
  vi.resetModules();
  const engine = await import('./engine');
  await engine.loadSolver();
  return engine;
}

function person(id: string, sex: Person['sex'] = 'Female'): Person {
  return {
    id,
    label: id,
    sex,
    affected: false,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
  };
}

function input(overrides: Partial<PedigreeInput> = {}): PedigreeInput {
  return {
    schema_version: 1,
    persons: [person('A'), person('B', 'Male')],
    config: { ...DEFAULT_CONFIG },
    ...overrides,
  };
}

/** Minimal report that passes the boundary's shape check. */
function usableReport(logLikelihood: unknown = -1): unknown {
  return {
    schemaVersion: 1,
    modes: [
      {
        mode: 'AutosomalDominant',
        status: 'Compatible',
        strictFeasible: true,
        currentFeasible: true,
        conflicts: [],
        explanation: 'ok',
        validAssignments: 2,
        truncated: false,
        logLikelihood,
        individuals: [{ id: 'A', label: 'A', posteriors: [], carrierRisk: 0 }],
        target: null,
        couple: null,
      },
    ],
    warnings: [],
    individuals: [{ id: 'A', label: 'A' }],
    modelPosterior: [{ mode: 'AutosomalDominant', weight: 1 }],
    targetModelPosterior: [],
  };
}

beforeEach(() => {
  evaluate.mockReset();
  evaluateLean.mockReset();
  loadModule.mockReset();
  loadModule.mockResolvedValue(undefined);
  FakeWorker.instances = [];
  vi.stubGlobal('Worker', FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the Wasm boundary', () => {
  it('turns a null log-likelihood into -Infinity', async () => {
    const engine = await freshEngine();
    evaluate.mockReturnValue(JSON.stringify(usableReport(null)));
    const report = engine.evaluatePedigree(input());
    expect(at(report.modes, 0).logLikelihood).toBe(Number.NEGATIVE_INFINITY);
    expect(engine.solverBackend()).toBe('wasm');
  });

  it('narrows the wire shape without mutating the report it was given', () => {
    // The wire type admits null (JSON has no -Infinity); normalisation returns
    // a new report with a number, so the input keeps its wire value.
    const wire = usableReport(null) as unknown as WireAnalysisReport;
    const normalised = normaliseReport(wire);
    expect(at(normalised?.modes ?? [], 0).logLikelihood).toBe(Number.NEGATIVE_INFINITY);
    expect(at(wire.modes, 0).logLikelihood).toBeNull();
    expect(normalised).not.toBe(wire);
    // The wire-only verdict is replaced by the facts it was derived from.
    expect(at(normalised?.modes ?? [], 0)).not.toHaveProperty('status');
    expect(at(normalised?.modes ?? [], 0).tooComplex).toBe(false);
  });

  it('refuses a wire verdict its feasibility flags contradict', () => {
    // "Compatible" while the model is infeasible is the contradiction the
    // flat shape allowed; the boundary must not pass it on.
    const contradictory = usableReport() as { modes: { currentFeasible: boolean }[] };
    at(contradictory.modes, 0).currentFeasible = false;
    expect(
      normaliseReport(contradictory as unknown as WireAnalysisReport),
    ).toBeNull();
  });

  it('gives both engines the same shape when target and couple are absent', async () => {
    const engine = await freshEngine();
    // Both engines write the absent sections as null now: the Rust report
    // serialises the Option that way, and the reference engine matches it.
    evaluate.mockReturnValue(JSON.stringify(usableReport()));
    const fromWasm = engine.evaluatePedigree(input());
    expect(at(fromWasm.modes, 0).target).toBeNull();
    expect(at(fromWasm.modes, 0).couple).toBeNull();
    const reference = analyzePedigree(input());
    expect(at(reference.modes, 0).target).toBeNull();
    expect(at(reference.modes, 0).couple).toBeNull();
  });

  it.each([
    ['NaN', Number.NaN],
    ['+Infinity', Number.POSITIVE_INFINITY],
  ])('rejects a %s log-likelihood', (_label, value) => {
    // A JSON payload cannot carry either value, but a structured-cloned
    // worker reply can, so the boundary function itself must reject them.
    expect(normaliseReport(usableReport(value) as unknown as WireAnalysisReport)).toBeNull();
  });

  it('rejects a non-finite carrier risk or genotype probability', () => {
    // These numbers become prose and posterior totals; NaN would print as
    // "NaN%" and quietly poison every comparison.
    const badRisk = usableReport() as {
      modes: { individuals: { carrierRisk: number }[] }[];
    };
    at(at(badRisk.modes, 0).individuals, 0).carrierRisk = Number.NaN;
    expect(normaliseReport(badRisk as unknown as WireAnalysisReport)).toBeNull();

    const badProbability = usableReport() as {
      modes: { individuals: { posteriors: { genotype: string; prob: number }[] }[] }[];
    };
    at(at(badProbability.modes, 0).individuals, 0).posteriors = [
      { genotype: 'AA', prob: Number.POSITIVE_INFINITY },
    ];
    expect(normaliseReport(badProbability as unknown as WireAnalysisReport)).toBeNull();

    const badChildRisk = usableReport() as {
      modes: {
        couple: {
          partnerId: string;
          childRisk: { son: number; daughter: number; carrierSon: number; carrierDaughter: number };
        };
      }[];
    };
    at(badChildRisk.modes, 0).couple = {
      partnerId: 'B',
      childRisk: { son: 0.5, daughter: Number.NaN, carrierSon: 0.5, carrierDaughter: 0.5 },
    };
    expect(normaliseReport(badChildRisk as unknown as WireAnalysisReport)).toBeNull();
  });

  it('falls back when the module returns an infinite likelihood', async () => {
    const engine = await freshEngine();
    // JSON.parse('1e999') is +Infinity: the one non-finite number JSON can
    // produce, and the one that used to read as RuledOut.
    evaluate.mockReturnValue(
      JSON.stringify(usableReport(0)).replace('"logLikelihood":0', '"logLikelihood":1e999'),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const report = engine.evaluatePedigree(input());
    expect(engine.solverBackend()).toBe('typescript');
    expect(report.modes.length).toBe(6);
    expect(warn).toHaveBeenCalled();
  });

  it('clamps rates, drops a fractional generation and invalid dosages before the module sees them', async () => {
    const engine = await freshEngine();
    evaluate.mockReturnValue(JSON.stringify(usableReport()));
    engine.evaluatePedigree(
      input({
        persons: [
          { ...person('A'), generation: 1.5 },
          { ...person('B', 'Male'), generation: 2 },
        ],
        config: {
          penetrance: 2,
          phenocopy_rate: -1,
          de_novo_rate: Number.NaN,
          allele_freq_q: 0.5,
          founder_inbreeding: 2,
        },
        marker_evidence: [
          {
            marker_id: 'rs1',
            // 5 and -1 are deliberately outside the type: this is the boundary
            // test for a stale payload the strict deserialiser must not see.
            observed_dosages: { A: 1, B: 5, C: -1, ghost: 2 } as unknown as Record<
              string,
              0 | 1 | 2
            >,
            error_rate: Number.POSITIVE_INFINITY,
            error_rates: { A: 0.25, B: Number.NaN },
          },
        ],
      }),
    );

    expect(evaluate).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(at(at(evaluate.mock.calls, 0), 0) as string) as PedigreeInput;
    expect(at(payload.persons, 0).generation).toBeNull();
    expect(at(payload.persons, 1).generation).toBe(2);
    expect(payload.config).toEqual({
      penetrance: 1,
      phenocopy_rate: 0,
      de_novo_rate: 0,
      allele_freq_q: 0.5,
      founder_inbreeding: 1,
    });
    expect(at(payload.marker_evidence ?? [], 0).observed_dosages).toEqual({ A: 1, ghost: 2 });
    expect(at(payload.marker_evidence ?? [], 0).error_rate).toBeNull();
    expect(at(payload.marker_evidence ?? [], 0).error_rates).toEqual({ A: 0.25 });
  });

  it('keeps only usable likelihood values at their own indices before the module sees them', async () => {
    const engine = await freshEngine();
    evaluate.mockReturnValue(JSON.stringify(usableReport()));
    engine.evaluatePedigree(
      input({
        marker_evidence: [
          {
            marker_id: 'rs1',
            observed_dosages: {},
            // JSON.stringify would turn NaN/Infinity/null into null, which the
            // strict Rust deserialiser rejects for the whole payload.
            likelihoods: {
              A: [0.5, Number.NaN, Number.POSITIVE_INFINITY],
              B: [-1, 0.25, null as unknown as number],
              C: [null as unknown as number],
              D: [1, 2, 3, 4],
              E: [Number.NaN, Number.NEGATIVE_INFINITY],
              F: [],
            },
          },
        ],
      }),
    );

    const payload = JSON.parse(at(at(evaluate.mock.calls, 0), 0) as string) as PedigreeInput;
    // A hole stays a hole: -1 at its index reads as no observation in both
    // engines, and the trailing ones are trimmed. A table with no usable entry
    // still crosses as one -1: dropping it would re-enable the dosage.
    expect(at(payload.marker_evidence ?? [], 0).likelihoods).toEqual({
      A: [0.5],
      B: [-1, 0.25],
      C: [-1],
      D: [1, 2, 3],
      E: [-1],
    });
  });

  it('falls back to the reference engine when the module throws', async () => {
    const engine = await freshEngine();
    evaluate.mockImplementation(() => {
      throw new Error('boom');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const report = engine.evaluatePedigree(input());
    expect(report.modes.length).toBe(6);
    expect(engine.solverBackend()).toBe('typescript');
    expect(warn).toHaveBeenCalled();
  });

  it('falls back to the reference engine when the report has a bad shape', async () => {
    const engine = await freshEngine();
    evaluate.mockReturnValue(JSON.stringify({ schemaVersion: 1, modes: [] }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const report = engine.evaluatePedigree(input());
    expect(report.modes.length).toBe(6);
    expect(engine.solverBackend()).toBe('typescript');
    expect(warn).toHaveBeenCalled();
  });

  it('refuses warnings or conflicts that are not strings, which React cannot render', async () => {
    // The App renders these as React children: an object element throws into
    // the ErrorBoundary instead of falling back to the reference engine.
    const cases: [string, (report: Record<string, any>) => void][] = [
      [
        'warnings',
        (report) => {
          report.warnings = [{ text: 'stale' }];
        },
      ],
      [
        'conflicts',
        (report) => {
          report.modes[0].conflicts = [{ text: 'stale' }];
        },
      ],
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const [, mutate] of cases) {
      const engine = await freshEngine();
      const report = usableReport() as Record<string, any>;
      mutate(report);
      evaluate.mockReturnValue(JSON.stringify(report));
      const solved = engine.evaluatePedigree(input());
      expect(solved.modes.length).toBe(6);
      expect(engine.solverBackend()).toBe('typescript');
    }
    expect(warn).toHaveBeenCalled();
  });

  it('refuses a non-finite model or target-model posterior weight', async () => {
    // A weight becomes "37%" prose, and a structured-cloned worker reply can
    // carry NaN or +Infinity even though JSON cannot spell NaN.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const target of [false, true]) {
      const engine = await freshEngine();
      const report = usableReport() as Record<string, any>;
      report.modelPosterior = [{ mode: 'AutosomalDominant', weight: 0.5 }];
      report.targetModelPosterior = target
        ? [
            {
              id: 'A',
              label: 'A',
              informative: true,
              posterior: [{ mode: 'AutosomalDominant', weight: 0.25 }],
            },
          ]
        : [];
      const json = JSON.stringify(report).replace(
        target ? '"weight":0.25' : '"weight":0.5',
        '"weight":1e999',
      );
      evaluate.mockReturnValue(json);
      expect(engine.evaluatePedigree(input()).modes.length).toBe(6);
      expect(engine.solverBackend()).toBe('typescript');
    }
    expect(warn).toHaveBeenCalled();
  });

  it('solves a large pedigree through the worker and names the engine that answered', async () => {
    const engine = await freshEngine();
    const solving = engine.evaluatePedigreeAsync(largeInput());
    const worker = at(FakeWorker.instances, 0);
    expect(worker).toBeDefined();
    const request = at(worker.posted, 0) as { id: number };
    expect(request.id).toBeTypeOf('number');
    worker.reply({ id: request.id, engine: 'wasm', report: usableReport(-1) });
    const solved = await solving;
    expect(solved.engine).toBe('wasm');
    expect(at(solved.report.modes, 0).logLikelihood).toBe(-1);
  });

  it('falls back to the main thread when a worker reply is unusable', async () => {
    const engine = await freshEngine();
    evaluate.mockReturnValue(JSON.stringify(usableReport(-2)));
    const solving = engine.evaluatePedigreeAsync(largeInput());
    const worker = at(FakeWorker.instances, 0);
    const request = at(worker.posted, 0) as { id: number };
    worker.reply({ id: request.id, engine: 'wasm', report: { nonsense: true } });
    const solved = await solving;
    expect(at(solved.report.modes, 0).logLikelihood).toBe(-2);
  });

  it('paints a lean reply only for the newest request', async () => {
    const engine = await freshEngine();
    const updates: { targetId: string | null }[] = [];
    engine.evaluatePedigreeLean(largeInput(), (update) => updates.push(update));
    const worker = at(FakeWorker.instances, 0);
    const request = at(worker.posted, 0) as { id: number; lean?: boolean };
    expect(request.lean).toBe(true);
    worker.reply({
      id: request.id,
      engine: 'typescript',
      lean: { targetId: null, modes: [] },
    });
    expect(updates).toEqual([{ engine: 'typescript', targetId: null, modes: [] }]);
    // An older reply is stale and must not paint.
    worker.reply({ id: request.id - 1, engine: 'wasm', lean: { targetId: null, modes: [] } });
    expect(updates).toHaveLength(1);
  });

  it('drops a lean reply with an unknown mode, status or non-finite number', async () => {
    const engine = await freshEngine();
    const updates: unknown[] = [];
    engine.evaluatePedigreeLean(largeInput(), (update) => updates.push(update));
    const worker = at(FakeWorker.instances, 0);
    const request = at(worker.posted, 0) as { id: number };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const valid = {
      mode: 'AutosomalDominant',
      status: 'Compatible',
      logLikelihood: -1,
      carrierRisk: 0,
    };
    worker.reply({
      id: request.id,
      engine: 'wasm',
      lean: {
        targetId: null,
        modes: [
          { ...valid, mode: 'NotAMode' },
          { ...valid, status: 'NotAStatus' },
          { ...valid, logLikelihood: Number.NaN },
          { ...valid, logLikelihood: Number.POSITIVE_INFINITY },
          { ...valid, carrierRisk: Number.NaN },
          { ...valid, carrierRisk: Number.POSITIVE_INFINITY },
        ],
      },
    });
    expect(updates).toEqual([]);
    expect(warn).toHaveBeenCalled();
    // A usable reply still paints, including a legitimately infinite likelihood.
    worker.reply({
      id: request.id,
      engine: 'wasm',
      lean: {
        targetId: null,
        modes: [{ ...valid, status: 'RuledOut', logLikelihood: Number.NEGATIVE_INFINITY }],
      },
    });
    expect(updates).toHaveLength(1);
  });

  it('reports a lean error instead of dropping it silently', async () => {
    const engine = await freshEngine();
    const updates: unknown[] = [];
    engine.evaluatePedigreeLean(largeInput(), (update) => updates.push(update));
    const worker = at(FakeWorker.instances, 0);
    const request = at(worker.posted, 0) as { id: number };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    worker.reply({ id: request.id, error: 'the lean solve failed' });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('lean solver failed'),
      'the lean solve failed',
    );
    expect(updates).toEqual([]);
  });

  it('contains a synchronous failure of the lean fallback solve', async () => {
    vi.stubGlobal('Worker', undefined);
    const engine = await freshEngine();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let update: unknown = null;
    expect(() =>
      engine.evaluatePedigreeLean(
        // A malformed person makes the reference engine throw.
        input({ persons: [null as unknown as Person] }),
        (next) => {
          update = next;
        },
      ),
    ).not.toThrow();
    expect(update).toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  it('uses the Wasm lean summary locally when no worker exists', async () => {
    vi.stubGlobal('Worker', undefined);
    const engine = await freshEngine();
    evaluateLean.mockReturnValue(
      JSON.stringify({
        targetId: null,
        modes: [
          {
            mode: 'AutosomalDominant',
            status: 'Compatible',
            logLikelihood: -3,
            carrierRisk: null,
          },
        ],
      }),
    );
    const updates: { engine: string; modes: { logLikelihood: number }[] }[] = [];
    engine.evaluatePedigreeLean(input(), (next) => {
      updates.push(next);
    });
    expect(updates).toHaveLength(1);
    const update = at(updates, 0);
    expect(update.engine).toBe('wasm');
    expect(at(update.modes, 0).logLikelihood).toBe(-3);
  });

  it('turns a null lean likelihood into -Infinity over the Wasm boundary', async () => {
    vi.stubGlobal('Worker', undefined);
    const engine = await freshEngine();
    evaluateLean.mockReturnValue(
      JSON.stringify({
        targetId: 'A',
        modes: [
          {
            mode: 'AutosomalRecessive',
            status: 'RuledOut',
            logLikelihood: null,
            carrierRisk: 0,
          },
        ],
      }),
    );
    const updates: { targetId: string | null; modes: { logLikelihood: number }[] }[] = [];
    engine.evaluatePedigreeLean(input({ target_individual_id: 'A' }), (next) => {
      updates.push(next);
    });
    expect(at(at(updates, 0).modes, 0).logLikelihood).toBe(Number.NEGATIVE_INFINITY);
  });

  it('falls back to the reference lean engine when the Wasm lean summary is unusable', async () => {
    vi.stubGlobal('Worker', undefined);
    const engine = await freshEngine();
    evaluateLean.mockReturnValue('{}');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const updates: { engine: string; modes: { logLikelihood: number }[] }[] = [];
    engine.evaluatePedigreeLean(input(), (next) => {
      updates.push(next);
    });
    expect(updates).toHaveLength(1);
    expect(at(updates, 0).engine).toBe('typescript');
    expect(at(at(updates, 0).modes, 0).logLikelihood).toBeTypeOf('number');
    expect(warn).toHaveBeenCalled();
  });

  it('does not let an abandoned solve’s deadline terminate a newer solve', async () => {
    const engine = await freshEngine();
    vi.useFakeTimers();
    // The first request is abandoned by its caller (a chart edit moved on),
    // but its timer stays armed. A second solve starts ten seconds later.
    const first = engine.evaluatePedigreeAsync(largeInput()).catch((error: unknown) => error);
    const worker = at(FakeWorker.instances, 0);
    const firstRequest = at(worker.posted, 0) as { id: number };
    // The deadline starts when the worker starts the solve, not when it is
    // posted; without this the first request would have no timer at all.
    worker.reply({ id: firstRequest.id, started: true });
    await vi.advanceTimersByTimeAsync(10_000);
    const second = engine.evaluatePedigreeAsync(largeInput());
    const secondRequest = at(worker.posted, 1) as { id: number };

    // The first deadline passes while the second solve is still inside its own.
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await first).toBeInstanceOf(engine.SolverDeadlineError);
    expect(worker.terminated).toBe(false);

    worker.reply({ id: secondRequest.id, engine: 'wasm', report: usableReport(-1) });
    const solved = await second;
    expect(solved.engine).toBe('wasm');
    expect(at(solved.report.modes, 0).logLikelihood).toBe(-1);
  });

  it('recovers from a stuck solve: only spent requests fail, the rest are re-posted', async () => {
    const engine = await freshEngine();
    vi.useFakeTimers();
    const first = engine.evaluatePedigreeAsync(largeInput()).catch((error: unknown) => error);
    const worker = at(FakeWorker.instances, 0);
    await vi.advanceTimersByTimeAsync(1000);
    const second = engine.evaluatePedigreeAsync(largeInput());
    await vi.advanceTimersByTimeAsync(1000);
    const third = engine.evaluatePedigreeAsync(largeInput());

    // The first request's queue budget runs out; the later two are still
    // within theirs and must not be failed with it.
    await vi.advanceTimersByTimeAsync(engine.WORKER_QUEUE_DEADLINE_MS - 2000);
    expect(await first).toBeInstanceOf(engine.SolverDeadlineError);
    expect(worker.terminated).toBe(true);
    const fresh = at(FakeWorker.instances, 1);
    expect(fresh).toBeDefined();
    const secondRequest = at(fresh.posted, 0) as { id: number };
    const thirdRequest = at(fresh.posted, 1) as { id: number };
    fresh.reply({ id: secondRequest.id, started: true });
    fresh.reply({ id: secondRequest.id, engine: 'wasm', report: usableReport(-1) });
    fresh.reply({ id: thirdRequest.id, started: true });
    fresh.reply({ id: thirdRequest.id, engine: 'wasm', report: usableReport(-2) });
    expect(at((await second).report.modes, 0).logLikelihood).toBe(-1);
    expect(at((await third).report.modes, 0).logLikelihood).toBe(-2);
  });

  it('keeps each request’s remaining queue budget across a retry', async () => {
    const engine = await freshEngine();
    vi.useFakeTimers();
    const first = engine.evaluatePedigreeAsync(largeInput()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    const second = engine.evaluatePedigreeAsync(largeInput()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    engine.evaluatePedigreeAsync(largeInput()).catch(() => {});

    // The first request's absolute budget ends and the worker is replaced;
    // the others are re-posted with what is left of theirs.
    await vi.advanceTimersByTimeAsync(engine.WORKER_QUEUE_DEADLINE_MS - 2000);
    expect(await first).toBeInstanceOf(engine.SolverDeadlineError);
    expect(FakeWorker.instances[1]).toBeDefined();

    // One second later the second request's remaining budget is gone. A retry
    // that reset it to a full deadline would still be waiting here.
    await vi.advanceTimersByTimeAsync(1500);
    expect(await second).toBeInstanceOf(engine.SolverDeadlineError);
  });

  it('clears the old queue timer when a request is retried', async () => {
    const engine = await freshEngine();
    vi.useFakeTimers();
    engine.evaluatePedigreeAsync(largeInput()).catch(() => {});
    await vi.advanceTimersByTimeAsync(1000);
    const second = engine.evaluatePedigreeAsync(largeInput());
    await vi.advanceTimersByTimeAsync(engine.WORKER_QUEUE_DEADLINE_MS - 1000);
    const fresh = at(FakeWorker.instances, 1);
    expect(fresh).toBeDefined();
    const retried = at(fresh.posted, 0) as { id: number };
    fresh.reply({ id: retried.id, started: true });
    fresh.reply({ id: retried.id, engine: 'wasm', report: usableReport(-1) });
    expect(at((await second).report.modes, 0).logLikelihood).toBe(-1);
    // The retry re-armed the queue timer; the old one must not still be
    // pending (it would fire into a finished request and wipe the new handle).
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a late error from a worker that was already replaced', async () => {
    const engine = await freshEngine();
    vi.useFakeTimers();
    const first = engine.evaluatePedigreeAsync(largeInput()).catch((error: unknown) => error);
    const worker = at(FakeWorker.instances, 0);
    await vi.advanceTimersByTimeAsync(1000);
    const second = engine.evaluatePedigreeAsync(largeInput());
    await vi.advanceTimersByTimeAsync(engine.WORKER_QUEUE_DEADLINE_MS - 1000);
    expect(await first).toBeInstanceOf(engine.SolverDeadlineError);
    const fresh = at(FakeWorker.instances, 1);
    const retried = at(fresh.posted, 0) as { id: number };

    // The abandoned worker fires an error after being terminated.
    worker.onerror?.({ target: worker });
    // It must not have rejected the retried solve.
    fresh.reply({ id: retried.id, started: true });
    fresh.reply({ id: retried.id, engine: 'wasm', report: usableReport(-8) });
    expect(at((await second).report.modes, 0).logLikelihood).toBe(-8);
  });

  it('terminates a worker that misses its deadline instead of hanging', async () => {
    const engine = await freshEngine();
    vi.useFakeTimers();
    const solving = engine.evaluatePedigreeAsync(largeInput()).catch((error: unknown) => error);
    const worker = at(FakeWorker.instances, 0);
    const request = at(worker.posted, 0) as { id: number };
    worker.reply({ id: request.id, started: true });
    await vi.advanceTimersByTimeAsync(engine.WORKER_DEADLINE_MS);
    const error = await solving;
    expect(error).toBeInstanceOf(engine.SolverDeadlineError);
    expect(worker.terminated).toBe(true);
  });

  it('records a failure only when the module fails to load', async () => {
    loadModule.mockRejectedValueOnce(new Error('blocked'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const engine = await freshEngine();
    expect(engine.solverBackend()).toBe('typescript');
    expect(engine.solverFailureReason()).toBe('load-failed');
    // Loading again after the rejection reports the same failed state.
    expect(await engine.loadSolver()).toBe('typescript');
    expect(engine.solverFailureReason()).toBe('load-failed');
  });

  it('has no failure reason after a healthy load and Wasm solve', async () => {
    const engine = await freshEngine();
    expect(engine.solverBackend()).toBe('wasm');
    expect(engine.solverFailureReason()).toBeNull();
    evaluate.mockReturnValue(JSON.stringify(usableReport(-1)));
    engine.evaluatePedigree(input());
    expect(engine.solverBackend()).toBe('wasm');
    expect(engine.solverFailureReason()).toBeNull();
  });

  it('records retirement when the Wasm module returns unusable results', async () => {
    const engine = await freshEngine();
    expect(engine.solverFailureReason()).toBeNull();
    evaluate.mockReturnValue(JSON.stringify({ nonsense: true }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    engine.evaluatePedigree(input());
    expect(engine.solverBackend()).toBe('typescript');
    expect(engine.solverFailureReason()).toBe('wasm-retired');
    expect(await engine.loadSolver()).toBe('typescript');
    expect(engine.solverFailureReason()).toBe('wasm-retired');
  });

  it('records retirement when the Wasm lean summary is unusable', async () => {
    vi.stubGlobal('Worker', undefined);
    const engine = await freshEngine();
    evaluateLean.mockReturnValue('{}');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    engine.evaluatePedigreeLean(input(), () => {});
    expect(engine.solverBackend()).toBe('typescript');
    expect(engine.solverFailureReason()).toBe('wasm-retired');
  });

  it('does not mark a TypeScript target refinement of a healthy Wasm solve as a failure', async () => {
    const engine = await freshEngine();
    evaluate.mockReturnValue(JSON.stringify(usableReport(-1)));
    engine.evaluatePedigree(input());
    const base = analyzePedigree(input());
    const refined = analyzePedigree(
      { ...input(), target_individual_id: 'A' },
      { targetOnlyOf: base },
    );
    expect(refined.modes.length).toBeGreaterThan(0);
    expect(engine.solverBackend()).toBe('wasm');
    expect(engine.solverFailureReason()).toBeNull();
  });

  it('reports the current backend when loaded again after the module is retired', async () => {
    const engine = await freshEngine();
    expect(await engine.loadSolver()).toBe('wasm');
    evaluate.mockReturnValue(JSON.stringify({ nonsense: true }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    engine.evaluatePedigree(input());
    expect(engine.solverBackend()).toBe('typescript');
    expect(await engine.loadSolver()).toBe('typescript');
  });

  it('retires the module after one bad report, for the rest of the session', async () => {
    const engine = await freshEngine();
    evaluate.mockReturnValueOnce(JSON.stringify({ nonsense: true }));
    evaluate.mockReturnValue(JSON.stringify(usableReport(0)));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    engine.evaluatePedigree(input());
    const second: AnalysisReport = engine.evaluatePedigree(input());
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(engine.solverBackend()).toBe('typescript');
    // The second solve is the reference engine's, not the mocked module's.
    const reference = analyzePedigree(input());
    expect(second).toEqual(reference);
  });
});
