import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../types/genetics';
import type { PedigreeInput, Person } from '../types/genetics';
import {
  ADVISOR_MAX_SCORED,
  phenotypeAdvisor,
  rankSuggestions,
  type AdvisorSolve,
} from './advisor';
import { analyzePedigree } from './genetics';
import type { AdvisorRequest } from './solver.worker';
import { at } from '../utils/at';
import { modeStatusOf } from '../utils/modeStatus';

function person(id: string, extra: Partial<Person> = {}): Person {
  return {
    id,
    label: id,
    sex: 'Unknown',
    affected: null,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    ...extra,
  };
}

/** The reference engine behind an injected advisor solver. */
const solveWithEngine: AdvisorSolve = (input) => {
  const report = analyzePedigree(input);
  const entry = report.modes[0];
  return {
    status: entry ? modeStatusOf(entry) : 'RuledOut',
    logLikelihood: entry?.logLikelihood ?? Number.NEGATIVE_INFINITY,
  };
};

describe('phenotypeAdvisor', () => {
  it('names the parent whose phenotype decides a dominant reading', async () => {
    // An affected child of an unknown mother and an unaffected father: if she
    // were affected, AD fits; if she were unaffected, AD is impossible.
    const persons = [
      person('M', { sex: 'Female' }),
      person('F', { sex: 'Male', affected: false }),
      person('C', { affected: true, mother_id: 'M', father_id: 'F' }),
    ];
    const [top] = await phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalDominant', {
      solve: solveWithEngine,
    });
    expect(top?.id).toBe('M');
    expect(top?.ifAffected).not.toBe(top?.ifUnaffected);
  });

  it('threads declared marker evidence into the re-solve', async () => {
    // An affected child of an unknown mother and an unaffected father, plus an
    // unknown-phenotype sibling. Without markers the mother's phenotype is
    // decisive for AutosomalDominant (affected <-> Compatible, unaffected <->
    // RuledOut). A declared call reading zero disease copies in the affected
    // child makes the mode impossible under either reading, so the advisor's
    // answer for the same person flips - proof the evidence reached the solve.
    const persons = [
      person('M', { sex: 'Female' }),
      person('F', { sex: 'Male', affected: false }),
      person('C', { affected: true, mother_id: 'M', father_id: 'F' }),
      person('S', { mother_id: 'M', father_id: 'F' }),
    ];
    const without = await phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalDominant', {
      solve: solveWithEngine,
    });
    const motherWithout = without.find((entry) => entry.id === 'M');
    expect(motherWithout?.ifAffected).toBe('Compatible');
    expect(motherWithout?.ifUnaffected).toBe('RuledOut');

    const seen: PedigreeInput[] = [];
    const withMarkers = await phenotypeAdvisor(
      persons,
      [],
      DEFAULT_CONFIG,
      'AutosomalDominant',
      {
        marker_evidence: [{ observed_dosages: { C: 0 }, error_rate: 0 }],
        solve: (input) => {
          seen.push(input);
          return solveWithEngine(input);
        },
      },
    );
    // Every re-solve, in both readings, carried the declared marker.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((input) => input.marker_evidence?.length === 1)).toBe(true);
    // With the marker in play both readings of the mother are RuledOut, so
    // she no longer separates anything: the advisor drops her instead of
    // recommending a phenotype that the declared evidence has already settled.
    expect(withMarkers.find((entry) => entry.id === 'M')).toBeUndefined();
  });

  it('returns nothing when every phenotype is recorded', async () => {
    const persons = [
      person('M', { affected: false }),
      person('C', { affected: true, mother_id: 'M' }),
    ];
    expect(
      await phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalDominant', {
        solve: solveWithEngine,
      }),
    ).toEqual([]);
  });

  it('bounds the solves, not only the suggestions shown', async () => {
    // Forty unrecorded founders: the old code re-solved every one twice and
    // only then kept two.
    const persons = Array.from({ length: 40 }, (_, index) => person(`p${index}`));
    const solve = vi.fn(solveWithEngine);
    await phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalDominant', {
      maxPeople: 2,
      solve,
    });
    expect(solve.mock.calls.length).toBeLessThanOrEqual(2 * ADVISOR_MAX_SCORED);
  });

  it('respects the people cap', async () => {
    // Eight separate affected children, each with an unrecorded parent: every
    // flip changes the parent's likelihood, so all eight are candidates.
    const persons: Person[] = [];
    for (let index = 0; index < 8; index += 1) {
      const female = index % 2 === 1;
      persons.push(person(`p${index}`, { sex: female ? 'Female' : 'Male' }));
      persons.push(
        person(`c${index}`, {
          affected: true,
          mother_id: female ? `p${index}` : null,
          father_id: female ? null : `p${index}`,
        }),
      );
    }
    expect(
      await phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalRecessive', {
        maxPeople: 3,
        solve: solveWithEngine,
      }),
    ).toHaveLength(3);
  });

  it('scores in the page when no worker exists', async () => {
    // Node has no Worker: the fallback still answers, so the feature never
    // depends on the worker being available.
    const persons = [
      person('M', { sex: 'Female' }),
      person('F', { sex: 'Male', affected: false }),
      person('C', { affected: true, mother_id: 'M', father_id: 'F' }),
    ];
    const [top] = await phenotypeAdvisor(persons, [], DEFAULT_CONFIG, 'AutosomalDominant');
    expect(top?.id).toBe('M');
  });
});

describe('rankSuggestions', () => {
  it('keeps the ranking semantics: strongest separation first, no-op readings dropped', () => {
    const ranked = rankSuggestions(
      [
        {
          id: 'a',
          ifAffected: { status: 'Compatible', logLikelihood: -1 },
          ifUnaffected: { status: 'Compatible', logLikelihood: -1 },
        },
        {
          id: 'b',
          ifAffected: { status: 'Compatible', logLikelihood: -1 },
          ifUnaffected: { status: 'RuledOut', logLikelihood: Number.NEGATIVE_INFINITY },
        },
        {
          id: 'c',
          ifAffected: { status: 'Compatible', logLikelihood: -3 },
          ifUnaffected: { status: 'Compatible', logLikelihood: -1 },
        },
      ],
      [person('a'), person('b'), person('c')],
      2,
    );
    expect(ranked.map((entry) => entry.id)).toEqual(['b', 'c']);
    expect(ranked[0]?.separation).toBe(Number.POSITIVE_INFINITY);
    expect(ranked[1]?.separation).toBe(2);
  });
});

// --- The worker client ---

/** The Worker the advisor would spawn, driven by hand. */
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
  fail(event: unknown) {
    this.onerror?.(event);
  }
}

async function freshAdvisor(): Promise<typeof import('./advisor')> {
  vi.resetModules();
  return import('./advisor');
}

const family = [
  person('M', { sex: 'Female' }),
  person('F', { sex: 'Male', affected: false }),
  person('C', { affected: true, mother_id: 'M', father_id: 'F' }),
];

describe('the advisor worker client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    FakeWorker.instances = [];
  });

  it('posts one request for the shortlist and ranks the reply', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const advisor = await freshAdvisor();
    const run = advisor.phenotypeAdvisor(family, [], DEFAULT_CONFIG, 'AutosomalDominant');
    const worker = at(FakeWorker.instances, 0);
    const request = at(worker.posted, 0) as AdvisorRequest;
    expect(request.candidates).toEqual(['M']);
    expect(request.mode).toBe('AutosomalDominant');
    // The worker builds the candidate phenotypes, so the base pedigree
    // crosses the boundary once.
    expect(request.input.persons.find((entry) => entry.id === 'M')?.affected).toBeNull();

    worker.reply({
      id: request.id,
      engine: 'wasm',
      advisor: {
        entries: [
          {
            id: 'M',
            ifAffected: { status: 'Compatible', logLikelihood: -1 },
            ifUnaffected: { status: 'RuledOut', logLikelihood: Number.NEGATIVE_INFINITY },
          },
        ],
      },
    });
    await expect(run).resolves.toEqual([
      {
        id: 'M',
        label: 'M',
        ifAffected: 'Compatible',
        ifUnaffected: 'RuledOut',
        separation: Number.POSITIVE_INFINITY,
      },
    ]);
  });

  it('ignores a reply for an unknown request and rejects a superseded one', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const advisor = await freshAdvisor();
    const run = advisor.phenotypeAdvisor(family, [], DEFAULT_CONFIG, 'AutosomalDominant');
    const worker = at(FakeWorker.instances, 0);
    const request = at(worker.posted, 0) as AdvisorRequest;
    worker.reply({ id: request.id + 100, advisor: { entries: [] } });
    worker.reply({ id: request.id, superseded: true });
    await expect(run).rejects.toBeInstanceOf(advisor.AdvisorSupersededError);
  });

  it('falls back to an in-page solve when the worker answers garbage', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const advisor = await freshAdvisor();
    const run = advisor.phenotypeAdvisor(family, [], DEFAULT_CONFIG, 'AutosomalDominant');
    const worker = at(FakeWorker.instances, 0);
    const request = at(worker.posted, 0) as AdvisorRequest;
    worker.reply({ id: request.id, advisor: { entries: 'no' } });
    const [top] = await run;
    expect(top?.id).toBe('M');
  });

  it('falls back when the worker cannot be created', async () => {
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          throw new Error('no worker here');
        }
      },
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const advisor = await freshAdvisor();
    const [top] = await advisor.phenotypeAdvisor(
      family,
      [],
      DEFAULT_CONFIG,
      'AutosomalDominant',
    );
    expect(top?.id).toBe('M');
  });

  it('falls back and drops the worker when it errors', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const advisor = await freshAdvisor();
    const run = advisor.phenotypeAdvisor(family, [], DEFAULT_CONFIG, 'AutosomalDominant');
    const worker = at(FakeWorker.instances, 0);
    worker.fail(new Error('worker crashed'));
    // The worker is an optimisation: its crash is answered in the page, and
    // the dead instance is forgotten so the next run can make a fresh one.
    const [top] = await run;
    expect(top?.id).toBe('M');
    expect(worker.terminated).toBe(true);
  });

  it('drops a wedged worker when its deadline passes instead of waiting forever', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('Worker', FakeWorker);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const advisor = await freshAdvisor();
      const run = advisor.phenotypeAdvisor(family, [], DEFAULT_CONFIG, 'AutosomalDominant');
      const worker = at(FakeWorker.instances, 0);
      const expectation = expect(run).rejects.toBeInstanceOf(advisor.AdvisorDeadlineError);
      await vi.advanceTimersByTimeAsync(advisor.ADVISOR_DEADLINE_MS);
      await expectation;
      expect(worker.terminated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a late error from a replaced worker reject a newer request', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const advisor = await freshAdvisor();
    const first = advisor.phenotypeAdvisor(family, [], DEFAULT_CONFIG, 'AutosomalDominant');
    const oldWorker = at(FakeWorker.instances, 0);
    oldWorker.fail(new Error('worker crashed'));
    await first;
    const second = advisor.phenotypeAdvisor(family, [], DEFAULT_CONFIG, 'AutosomalDominant');
    const newWorker = at(FakeWorker.instances, 1);
    const request = at(newWorker.posted, 0) as AdvisorRequest;
    oldWorker.fail(new Error('late error from the old worker'));
    newWorker.reply({ id: request.id, engine: 'typescript', advisor: { entries: [] } });
    await expect(second).resolves.toEqual([]);
    expect(newWorker.terminated).toBe(false);
  });
});
