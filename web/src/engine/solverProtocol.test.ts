/**
 * The worker message protocol.
 *
 * The worker is the only place a large pedigree is solved, so its request
 * parsing, reply shapes and lean coalescing are tested here against a fake
 * port and a fake solver: no Wasm, no real Worker and no clock.
 */
import { at } from '../utils/at';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSolveHandler,
  parseSolveRequest,
  summariseReport,
  type SolveOutcome,
  type SolveResponse,
} from './solver.worker';
import { DEFAULT_CONFIG, type AnalysisReport, type PedigreeInput } from '../types/genetics';
import { modeStatusOf } from '../utils/modeStatus';

const { evaluateWorker } = vi.hoisted(() => ({ evaluateWorker: vi.fn() }));

vi.mock('../wasm/generated/solver_core.js', () => ({
  default: vi.fn(async () => undefined),
  evaluate_pedigree: (payload: string) => evaluateWorker(payload),
}));

const input: PedigreeInput = {
  schema_version: 1,
  persons: [
    {
      id: 'F',
      label: 'F',
      sex: 'Male',
      affected: false,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
    },
    {
      id: 'M',
      label: 'M',
      sex: 'Female',
      affected: false,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
    },
    {
      id: 'C',
      label: 'C',
      sex: 'Female',
      affected: true,
      obligate_carrier: false,
      deceased: false,
      mother_id: 'M',
      father_id: 'F',
    },
  ],
  config: DEFAULT_CONFIG,
  target_individual_id: 'C',
};

/** The fields the lean reply reads, on a full report shape. */
function reportFixture(): AnalysisReport {
  return {
    schemaVersion: 1,
    warnings: [],
    individuals: [{ id: 'C', label: 'C' }],
    modelPosterior: [],
    targetModelPosterior: [],
    modes: [
      {
        mode: 'AutosomalDominant',
        tooComplex: false,
        strictFeasible: true,
        currentFeasible: true,
        conflicts: [],
        explanation: 'dominant fits',
        validAssignments: 2,
        truncated: false,
        logLikelihood: -1.5,
        individuals: [{ id: 'C', label: 'C', posteriors: [], carrierRisk: 0.75 }],
        target: { id: 'C', posteriors: [], carrierRisk: 0.75 },
      },
      {
        mode: 'AutosomalRecessive',
        tooComplex: false,
        strictFeasible: false,
        currentFeasible: false,
        conflicts: ['C'],
        explanation: 'recessive does not fit',
        validAssignments: 0,
        truncated: false,
        // A ruled-out model's likelihood is -Infinity; over JSON the Wasm
        // report writes it as null, which normaliseReport turns back.
        logLikelihood: Number.NEGATIVE_INFINITY,
        individuals: [{ id: 'C', label: 'C', posteriors: [], carrierRisk: 0 }],
      },
    ],
  };
}

/**
 * The fixture as JSON crosses the Wasm boundary: the wire still carries the
 * flat status, which normaliseReport turns back into the feasibility facts.
 */
function wireFixture(): string {
  const report = reportFixture();
  return JSON.stringify({
    ...report,
    modes: report.modes.map((mode) => ({ ...mode, status: modeStatusOf(mode) })),
  });
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('parseSolveRequest', () => {
  it('reads a full request and leaves out lean when it was not asked for', () => {
    const request = parseSolveRequest({ id: 7, input });
    expect(request).toEqual({ id: 7, input });
    expect(request && 'lean' in request).toBe(false);
  });

  it('keeps lean true and treats lean false as the old full request', () => {
    expect(parseSolveRequest({ id: 1, input, lean: true })).toEqual({
      id: 1,
      input,
      lean: true,
    });
    expect(parseSolveRequest({ id: 1, input, lean: false })).toEqual({ id: 1, input });
  });

  it('rejects anything that is not a solve request', () => {
    expect(parseSolveRequest(null)).toBeNull();
    expect(parseSolveRequest({ id: 'seven', input })).toBeNull();
    expect(parseSolveRequest({ id: 7 })).toBeNull();
    expect(parseSolveRequest({ id: 7, input: {} })).toBeNull();
    expect(parseSolveRequest({ id: 7, input: { persons: 'no' } })).toBeNull();
  });
});

describe('summariseReport', () => {
  it('keeps each mode verdict, score and the focused carrier risk', () => {
    expect(summariseReport(reportFixture(), 'C')).toEqual({
      targetId: 'C',
      modes: [
        {
          mode: 'AutosomalDominant',
          status: 'Compatible',
          logLikelihood: -1.5,
          carrierRisk: 0.75,
        },
        {
          mode: 'AutosomalRecessive',
          status: 'RuledOut',
          logLikelihood: Number.NEGATIVE_INFINITY,
          carrierRisk: 0,
        },
      ],
    });
  });

  it('reports no carrier risk when no person is focused', () => {
    const summary = summariseReport(reportFixture(), null);
    expect(summary.targetId).toBeNull();
    expect(summary.modes.every((mode) => mode.carrierRisk === null)).toBe(true);
  });
});

describe('createSolveHandler', () => {
  it('answers a full request with the report and the engine that made it', async () => {
    const messages: SolveResponse[] = [];
    const solve = vi.fn(async (): Promise<SolveOutcome> => ({
      report: reportFixture(),
      engine: 'wasm',
    }));
    const handle = createSolveHandler(
      { postMessage: (message) => messages.push(message) },
      { solve, schedule: (callback) => callback() },
    );

    handle({ id: 1, input });
    await flush();

    // The worker announces that it started, then answers: the caller's
    // deadline is armed by the first message, not by postMessage.
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ id: 1, started: true });
    expect(messages[1]).toMatchObject({ id: 1, engine: 'wasm' });
    expect(at(messages, 1).report).toEqual(reportFixture());
    expect(at(messages, 1).lean).toBeUndefined();
  });

  it('answers a lean request with only the summary', async () => {
    const messages: SolveResponse[] = [];
    const handle = createSolveHandler(
      { postMessage: (message) => messages.push(message) },
      {
        solve: async () => ({ report: reportFixture(), engine: 'typescript' }),
        schedule: (callback) => callback(),
      },
    );

    handle({ id: 2, input, lean: true });
    await flush();

    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual({
      id: 2,
      engine: 'typescript',
      lean: {
        targetId: 'C',
        modes: [
          {
            mode: 'AutosomalDominant',
            status: 'Compatible',
            logLikelihood: -1.5,
            carrierRisk: 0.75,
          },
          {
            mode: 'AutosomalRecessive',
            status: 'RuledOut',
            logLikelihood: Number.NEGATIVE_INFINITY,
            carrierRisk: 0,
          },
        ],
      },
    });
    expect(at(messages, 0).report).toBeUndefined();
  });

  it('coalesces a lean burst to the newest position, one solve per frame', async () => {
    const messages: SolveResponse[] = [];
    const frames: (() => void)[] = [];
    const resolvers: ((outcome: SolveOutcome) => void)[] = [];
    const solve = vi.fn(
      () =>
        new Promise<SolveOutcome>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const handle = createSolveHandler(
      { postMessage: (message) => messages.push(message) },
      { solve, schedule: (callback) => frames.push(callback) },
    );

    handle({ id: 1, input, lean: true });
    handle({ id: 2, input, lean: true });
    handle({ id: 3, input, lean: true });

    // The burst shares one frame, and the frame starts one solve.
    expect(frames).toHaveLength(1);
    frames.shift()?.();
    expect(solve).toHaveBeenCalledTimes(1);

    // A newer position during that solve waits for the next frame.
    handle({ id: 4, input, lean: true });
    expect(frames).toHaveLength(0);

    resolvers.shift()?.({ report: reportFixture(), engine: 'wasm' });
    await flush();
    expect(messages.map((message) => message.id)).toEqual([3]);
    expect(frames).toHaveLength(1);

    frames.shift()?.();
    expect(solve).toHaveBeenCalledTimes(2);
    resolvers.shift()?.({ report: reportFixture(), engine: 'typescript' });
    await flush();
    expect(messages.map((message) => message.id)).toEqual([3, 4]);
    expect(at(messages, 1).engine).toBe('typescript');
  });

  it('coalesces a burst of full requests to the newest queued one', async () => {
    const messages: SolveResponse[] = [];
    const frames: (() => void)[] = [];
    const resolvers: ((outcome: SolveOutcome) => void)[] = [];
    const solve = vi.fn(
      () =>
        new Promise<SolveOutcome>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const handle = createSolveHandler(
      { postMessage: (message) => messages.push(message) },
      { solve, schedule: (callback) => frames.push(callback) },
    );

    handle({ id: 1, input });
    handle({ id: 2, input });
    handle({ id: 3, input });
    // Before any starts, only the newest survives the burst.
    expect(messages).toEqual([
      { id: 1, superseded: true },
      { id: 2, superseded: true },
    ]);
    expect(frames).toHaveLength(1);
    frames.shift()?.();
    expect(solve).toHaveBeenCalledTimes(1);
    expect(messages.at(-1)).toEqual({ id: 3, started: true });

    // While 3 runs, a newer request waits for the next frame.
    handle({ id: 4, input });
    expect(frames).toHaveLength(0);

    resolvers.shift()?.({ report: reportFixture(), engine: 'wasm' });
    await flush();
    expect(messages.filter((message) => message.report).map((message) => message.id)).toEqual([3]);
    expect(frames).toHaveLength(1);

    frames.shift()?.();
    expect(solve).toHaveBeenCalledTimes(2);
    expect(messages.at(-1)).toEqual({ id: 4, started: true });
    resolvers.shift()?.({ report: reportFixture(), engine: 'typescript' });
    await flush();
    expect(messages.filter((message) => message.report).map((message) => message.id)).toEqual([
      3, 4,
    ]);
    expect(messages.filter((message) => message.report).every((message) => !message.lean)).toBe(
      true,
    );
  });

  it('reports a solver failure against its request id', async () => {
    const messages: SolveResponse[] = [];
    const handle = createSolveHandler(
      { postMessage: (message) => messages.push(message) },
      {
        solve: async () => {
          throw new Error('boom');
        },
        schedule: (callback) => callback(),
      },
    );

    handle({ id: 9, input, lean: true });
    await flush();

    expect(messages).toEqual([{ id: 9, error: 'boom' }]);
  });

  it('ignores messages that are not solve requests', async () => {
    const messages: SolveResponse[] = [];
    const solve = vi.fn(async (): Promise<SolveOutcome> => ({
      report: reportFixture(),
      engine: 'wasm',
    }));
    const handle = createSolveHandler(
      { postMessage: (message) => messages.push(message) },
      { solve, schedule: (callback) => callback() },
    );

    handle(null);
    handle({ id: 'one', input });
    handle({ id: 1 });
    await flush();

    expect(solve).not.toHaveBeenCalled();
    expect(messages).toHaveLength(0);
  });
});

describe('solvePedigree at the Wasm boundary', () => {
  // The Wasm state (loaded, retired) lives in module scope and a retired
  // module stays retired, so each test imports a fresh copy instead of
  // inheriting the previous test's state.
  async function freshWorker(): Promise<typeof import('./solver.worker')> {
    vi.resetModules();
    return import('./solver.worker');
  }

  beforeEach(() => {
    evaluateWorker.mockReset();
  });

  it('uses the Wasm module when it returns a usable report', async () => {
    const { solvePedigree } = await freshWorker();
    evaluateWorker.mockReturnValue(wireFixture());
    const outcome = await solvePedigree(input);
    expect(outcome.engine).toBe('wasm');
    expect(at(outcome.report.modes, 0).mode).toBe('AutosomalDominant');
  });

  it('sanitises the payload before the module sees it', async () => {
    const { solvePedigree } = await freshWorker();
    evaluateWorker.mockReturnValue(wireFixture());
    await solvePedigree({
      ...input,
      config: { ...DEFAULT_CONFIG, penetrance: 2, allele_freq_q: -1 },
      persons: input.persons.map((person, index) => ({
        ...person,
        generation: index === 0 ? 1.5 : null,
      })),
    });
    const payload = JSON.parse(evaluateWorker.mock.calls.at(-1)![0] as string) as PedigreeInput;
    expect(payload.config.penetrance).toBe(1);
    expect(payload.config.allele_freq_q).toBe(0);
    expect(at(payload.persons, 0).generation).toBeNull();
  });

  it('retires a module that returns garbage and answers with the reference engine', async () => {
    const { solvePedigree } = await freshWorker();
    evaluateWorker.mockReturnValue('{}');
    const outcome = await solvePedigree(input);
    expect(outcome.engine).toBe('typescript');
    expect(outcome.report.modes.length).toBe(6);
  });
});
