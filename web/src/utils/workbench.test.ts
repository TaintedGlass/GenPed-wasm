import { at, entry } from './at';
import { describe, expect, it } from 'vitest';
import { createFamily, emptyFamilyStore, persistFamilyStore, readFamilyStoreFrom, type FamilyStore } from './families';
import { emptyChartState, makeTab, readTabsFrom } from './tabs';
import {
  chartTitlesByWorkbench,
  closeTabWorkbenches,
  createReleaseRetryQueue,
  droppedWorkbenches,
  dropWorkbenchLease,
  heldWorkbenches,
  historyHeldWorkbenches,
  leasedByOther,
  leasedWorkbenches,
  leasesNeedRenewal,
  LEGACY_WORKBENCH_LEASE_KEY,
  liveScopesNow,
  liveWorkbenchScopes,
  mayReleaseWorkbench,
  nextLeaseHeld,
  persistedFamilyHolders,
  planRelease,
  planWorkbenchRelease,
  pruneWorkbenchLeases,
  readWorkbenchLeases,
  renewWorkbenchLeases,
  shouldRenewLeases,
  WORKBENCH_LEASE_PREFIX,
  WORKBENCH_LEASE_RENEW_MS,
  WORKBENCH_LEASE_TTL_MS,
  WORKBENCH_RELEASE_RETRY_MS,
  workbenchInUse,
  writeWorkbenchLeases,
} from './workbench';

/** A Storage stub backed by a Map, with the index/key API localStorage has. */
function memoryStorage(): Storage {
  const memory = new Map<string, string>();
  return {
    get length() {
      return memory.size;
    },
    clear: () => memory.clear(),
    getItem: (key: string) => memory.get(key) ?? null,
    key: (index: number) => [...memory.keys()][index] ?? null,
    removeItem: (key: string) => void memory.delete(key),
    setItem: (key: string, value: string) => void memory.set(key, value),
  } as Storage;
}

/** A storage stub that hands back one serialised tab array. */
function tabStorage(raw: unknown[]): Storage {
  return {
    getItem: () => JSON.stringify(raw),
    setItem: () => undefined,
  } as unknown as Storage;
}

/** A minimal, believable family to save. */
const people = [
  {
    id: 'n1',
    label: 'I-1',
    sex: 'Male' as const,
    affected: false,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    generation: 0,
  },
];

const saved = (over: Partial<Parameters<typeof createFamily>[0]> = {}) =>
  createFamily({ name: 'A family', persons: people, ...over });

describe('a saved chart keeps its genomic workbench', () => {
  it('records the workbench id and the declared evidence', () => {
    const family = saved({
      workbenchId: 'wb-1',
      declaredMarkers: [{ markerId: 'rs334', diseaseAllele: 'ALT', errorRate: 0.001, minQuality: 30 }],
      weighByQuality: true,
    });
    expect(family.workbenchId).toBe('wb-1');
    expect(family.declaredMarkers).toEqual([
      { markerId: 'rs334', diseaseAllele: 'ALT', errorRate: 0.001, minQuality: 30 },
    ]);
    expect(family.weighByQuality).toBe(true);
  });

  it('keeps a haplotype group’s members and their settings', () => {
    const family = saved({
      declaredMarkers: [
        {
          markerId: 'haplotype:rs1,rs2',
          diseaseAllele: 'ALT',
          errorRate: 0.01,
          haplotype: {
            members: [
              { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.01, minQuality: 20 },
              { markerId: 'rs2', diseaseAllele: 'REF', errorRate: 0.02 },
            ],
          },
        },
      ],
    });
    // A library save/load must not turn one group declaration into a bare marker.
    expect(at(family.declaredMarkers, 0).haplotype?.members).toEqual([
      { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.01, minQuality: 20 },
      { markerId: 'rs2', diseaseAllele: 'REF', errorRate: 0.02 },
    ]);
  });

  it('gives a chart saved before workbenches existed no id, rather than a guess', () => {
    const family = saved();
    // Empty is the legacy bucket: its calls stay unclaimed until a chart asks
    // for them, which is the whole point of not inventing an id here.
    expect(family.workbenchId).toBe('');
    expect(family.declaredMarkers).toEqual([]);
    expect(family.weighByQuality).toBe(false);
  });

  it('drops a declared marker that storage mangled', () => {
    const family = saved({
      declaredMarkers: [
        { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.001 },
        { markerId: 'rs1', diseaseAllele: 'REF', errorRate: 0.2 }, // duplicate marker
        { markerId: '', diseaseAllele: 'ALT', errorRate: 0.001 } as never,
        { markerId: 'rs2', diseaseAllele: 'BOTH' as never, errorRate: 0.001 },
        { markerId: 'rs3', diseaseAllele: 'REF', errorRate: 9 }, // clamped, not dropped
      ],
    });
    expect(family.declaredMarkers.map((entry) => entry.markerId)).toEqual(['rs1', 'rs3']);
    expect(at(family.declaredMarkers, 1).errorRate).toBe(0.5);
  });

  it('round-trips through storage', () => {
    const memory = new Map<string, string>();
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, value),
    } as unknown as Storage;
    const store: FamilyStore = {
      version: 1,
      families: [
        saved({
          workbenchId: 'wb-9',
          declaredMarkers: [{ markerId: 'rs334', diseaseAllele: 'REF', errorRate: 0.002 }],
          weighByQuality: true,
        }),
      ],
      activeId: null,
    };
    persistFamilyStore(store, storage);
    const r = readFamilyStoreFrom(storage);
    const back = r.status === 'ok' ? r.store : emptyFamilyStore();
    expect(at(back.families, 0).workbenchId).toBe('wb-9');
    expect(at(at(back.families, 0).declaredMarkers, 0).diseaseAllele).toBe('REF');
    expect(at(back.families, 0).weighByQuality).toBe(true);
  });
});

describe('workbench ownership', () => {
  const tabs = [{ workbenchId: 'wb-open', title: 'Open chart' }];
  const families = [
    { workbenchId: 'wb-saved', name: 'Saved chart' },
    { workbenchId: 'wb-open', name: 'Stale saved title' },
  ];

  it('keeps a workbench while a tab or a saved family points at it', () => {
    expect(workbenchInUse('wb-open', tabs, families)).toBe(true);
    expect(workbenchInUse('wb-saved', tabs, families)).toBe(true);
    expect(workbenchInUse('wb-gone', tabs, families)).toBe(false);
    // The legacy empty id is not a workbench to release.
    expect(workbenchInUse('', tabs, families)).toBe(false);
  });

  it('names attachments from open tabs and saved families, tabs first', () => {
    expect(chartTitlesByWorkbench(tabs, families)).toEqual({
      'wb-saved': 'Saved chart',
      'wb-open': 'Open chart',
    });
  });

  it('keeps a __proto__ workbench id as an entry, not a prototype', () => {
    const titles = chartTitlesByWorkbench([{ workbenchId: '__proto__', title: 'Proto' }], []);
    expect(Object.hasOwn(titles, '__proto__')).toBe(true);
    expect(titles['__proto__']).toBe('Proto');
    expect(Object.getPrototypeOf(titles)).toBeNull();
  });

  it('does not release a workbench the chart just saved still holds', () => {
    const emptyTabs: { workbenchId: string }[] = [];
    const emptyFamilies: { workbenchId: string }[] = [];
    // Nothing holds it: the rows may be detached.
    expect(mayReleaseWorkbench('wb-1', emptyTabs, emptyFamilies)).toBe(true);
    // The save prompt's pending action runs before React renders the new
    // family, so the old lists say "unused". The just-saved family is the
    // holder that was missing, and it must veto the release.
    const justSaved = { workbenchId: 'wb-1' };
    expect(mayReleaseWorkbench('wb-1', emptyTabs, emptyFamilies, justSaved)).toBe(false);
    // A different workbench is unaffected by that save.
    expect(mayReleaseWorkbench('wb-2', emptyTabs, emptyFamilies, justSaved)).toBe(true);
    // The legacy empty id is never released.
    expect(mayReleaseWorkbench('', emptyTabs, emptyFamilies)).toBe(false);
  });

  it('lists every workbench held by a tab or a saved family once', () => {
    expect(
      heldWorkbenches(
        [{ workbenchId: 'wb-open' }, { workbenchId: '' }],
        [{ workbenchId: 'wb-saved' }, { workbenchId: 'wb-open' }],
      ),
    ).toEqual(['wb-open', 'wb-saved']);
  });
});

describe('cross-window workbench leases', () => {
  it('keeps another window’s live lease and expires it after the TTL', () => {
    const leases = renewWorkbenchLeases({}, ['wb-1'], 'window-a', 1000);
    expect(leases).toEqual({ 'wb-1': { 'window-a': 1000 } });
    // Our own lease never blocks us.
    expect(leasedByOther(leases, 'wb-1', 'window-a', 2000)).toBe(false);
    // Another window holding the same workbench does.
    expect(leasedByOther(leases, 'wb-1', 'window-b', 2000)).toBe(true);
    // A crashed window's lease expires instead of blocking cleanup forever.
    expect(
      leasedByOther(leases, 'wb-1', 'window-b', 1000 + WORKBENCH_LEASE_TTL_MS),
    ).toBe(false);
  });

  it('outlives a throttled hidden tab: the TTL spans many renewal periods', () => {
    // A hidden tab may only get a timer once a minute. A lease must not expire
    // between two renewals, or another window would detach its workbench.
    expect(WORKBENCH_LEASE_TTL_MS).toBeGreaterThanOrEqual(5 * WORKBENCH_LEASE_RENEW_MS);
    const leases = renewWorkbenchLeases({}, ['wb-1'], 'hidden-window', 0);
    const stillLive = WORKBENCH_LEASE_TTL_MS - 1;
    expect(leasedByOther(leases, 'wb-1', 'other-window', stillLive)).toBe(true);
  });

  it('gives each window its own key, so two renewals cannot erase each other', () => {
    const storage = memoryStorage();
    writeWorkbenchLeases({ 'wb-1': { 'window-a': 1000 } }, 'window-a', storage, 1000);
    writeWorkbenchLeases({ 'wb-2': { 'window-b': 2000 } }, 'window-b', storage, 2000);
    expect(readWorkbenchLeases(storage)).toEqual({
      'wb-1': { 'window-a': 1000 },
      'wb-2': { 'window-b': 2000 },
    });
    // Renewing A rewrites only A's key: B's entry is untouched.
    writeWorkbenchLeases({ 'wb-1': { 'window-a': 3000 } }, 'window-a', storage, 3000);
    expect(readWorkbenchLeases(storage)).toEqual({
      'wb-1': { 'window-a': 3000 },
      'wb-2': { 'window-b': 2000 },
    });
    // An owner with nothing left removes its key entirely.
    writeWorkbenchLeases({}, 'window-a', storage);
    expect(readWorkbenchLeases(storage)).toEqual({ 'wb-2': { 'window-b': 2000 } });
  });

  it('reports a refused lease write instead of pretending it was held', () => {
    const storage = memoryStorage();
    expect(
      writeWorkbenchLeases({ 'wb-1': { 'window-a': 1000 } }, 'window-a', storage, 1000),
    ).toBe(true);
    const previous = new Set(['wb-1']);
    // A successful write records exactly the held set.
    expect(nextLeaseHeld(previous, ['wb-1', 'wb-2'], true)).toEqual(new Set(['wb-1', 'wb-2']));
    // A refused one keeps the old set, so the next renewal is not throttled
    // by a lease that never reached storage.
    expect(nextLeaseHeld(previous, ['wb-1', 'wb-2'], false)).toBe(previous);
    const blocked = {
      get length() {
        return 0;
      },
      key: () => null,
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('quota');
      },
    } as unknown as Storage;
    expect(
      writeWorkbenchLeases({ 'wb-1': { 'window-a': 1000 } }, 'window-a', blocked, 1000),
    ).toBe(false);
    expect(writeWorkbenchLeases({}, 'window-a', blocked, 1000)).toBe(false);
    // No storage at all is not a successful write either.
    expect(
      writeWorkbenchLeases({ 'wb-1': { 'window-a': 1000 } }, 'window-a', null, 1000),
    ).toBe(false);
  });

  it('lets two windows share a workbench and drops only one lease at a time', () => {
    const first = renewWorkbenchLeases({}, ['wb-1'], 'window-a', 1000);
    const shared = renewWorkbenchLeases(first, ['wb-1'], 'window-b', 2000);
    expect(Object.keys(entry(shared, 'wb-1')).sort()).toEqual(['window-a', 'window-b']);
    const afterA = dropWorkbenchLease(shared, 'wb-1', 'window-a');
    expect(afterA['wb-1']).toEqual({ 'window-b': 2000 });
    expect(dropWorkbenchLease(afterA, 'wb-1', 'window-b')).toEqual({});
  });

  it('drops a lease only after the detach, so a failed detach keeps the claim', () => {
    // The App writes the lease back only once detachDataset resolved; the
    // pure step it applies then is this one, and it must leave other owners.
    const leases = { 'wb-1': { 'window-a': 1000, 'window-b': 1000 } };
    expect(dropWorkbenchLease(leases, 'wb-1', 'window-a')).toEqual({
      'wb-1': { 'window-b': 1000 },
    });
  });

  it('renews from what is held now, dropping this window’s stale entries', () => {
    const leases = renewWorkbenchLeases({}, ['wb-old', 'wb-kept'], 'window-a', 1000);
    const renewed = renewWorkbenchLeases(leases, ['wb-kept'], 'window-a', 2000);
    expect(renewed).toEqual({ 'wb-kept': { 'window-a': 2000 } });
  });

  it('round-trips through storage and ignores junk', () => {
    const storage = memoryStorage();
    expect(readWorkbenchLeases(storage)).toEqual({});
    writeWorkbenchLeases({ 'wb-1': { 'window-a': 1000 } }, 'window-a', storage, 1000);
    expect(readWorkbenchLeases(storage)).toEqual({ 'wb-1': { 'window-a': 1000 } });
    storage.setItem(`${WORKBENCH_LEASE_PREFIX}junk`, '{"at":"soon","workbenches":["wb-9"]}');
    storage.setItem(`${WORKBENCH_LEASE_PREFIX}broken`, 'not json');
    storage.setItem('unrelated-key', '{"wb-1":{"a":1}}');
    expect(readWorkbenchLeases(storage)).toEqual({ 'wb-1': { 'window-a': 1000 } });
  });

  it('counts another window’s lease as live in the orphan sweep', () => {
    const now = 10_000;
    const leases = renewWorkbenchLeases({}, ['wb-other-window'], 'window-b', now);
    // This window's lists cannot see that chart, but the sweep must keep it.
    expect(leasedWorkbenches(leases, now)).toEqual(['wb-other-window']);
    expect(liveWorkbenchScopes(['wb-local'], leases, now)).toEqual([
      'wb-local',
      'wb-other-window',
    ]);
    // Once the lease expires, the workbench is no longer protected.
    expect(
      liveWorkbenchScopes(['wb-local'], leases, now + WORKBENCH_LEASE_TTL_MS),
    ).toEqual(['wb-local']);
  });

  it('reads leases again at click time, so a chart opened since still counts', () => {
    const storage = memoryStorage();
    const now = 10_000;
    // At render time nothing is leased.
    expect(liveScopesNow(['wb-local'], () => readWorkbenchLeases(storage), now)).toEqual([
      'wb-local',
    ]);
    // Another window opens a chart between render and click.
    writeWorkbenchLeases({ 'wb-other': { 'window-b': now } }, 'window-b', storage, now);
    expect(liveScopesNow(['wb-local'], () => readWorkbenchLeases(storage), now)).toEqual([
      'wb-local',
      'wb-other',
    ]);
  });

  it('prunes dead owners’ keys and the legacy key during renewal', () => {
    const storage = memoryStorage();
    const now = 100_000;
    writeWorkbenchLeases({ 'wb-live': { 'window-live': now } }, 'window-live', storage, now);
    writeWorkbenchLeases(
      { 'wb-dead': { 'window-dead': now - WORKBENCH_LEASE_TTL_MS - 1 } },
      'window-dead',
      storage,
      now - WORKBENCH_LEASE_TTL_MS - 1,
    );
    storage.setItem(`${WORKBENCH_LEASE_PREFIX}broken`, 'not json');
    storage.setItem(LEGACY_WORKBENCH_LEASE_KEY, '{"wb-old":{"window-old":1}}');
    // This window's own stale key must survive the prune: it is rewritten next.
    storage.setItem(`${WORKBENCH_LEASE_PREFIX}window-me`, '{"at":0,"workbenches":["wb-me"]}');

    pruneWorkbenchLeases(storage, now, 'window-me');

    expect(storage.getItem(LEGACY_WORKBENCH_LEASE_KEY)).toBeNull();
    expect(storage.getItem(`${WORKBENCH_LEASE_PREFIX}window-dead`)).toBeNull();
    expect(storage.getItem(`${WORKBENCH_LEASE_PREFIX}broken`)).toBeNull();
    expect(storage.getItem(`${WORKBENCH_LEASE_PREFIX}window-live`)).not.toBeNull();
    expect(storage.getItem(`${WORKBENCH_LEASE_PREFIX}window-me`)).not.toBeNull();
  });
});

describe('releasing a workbench', () => {
  it('re-checks the lease after opening the store before detaching', () => {
    // Nothing holds it and no lease was live before opening.
    expect(planWorkbenchRelease({ held: false, leased: false, opened: false })).toBe('open');
    // Another window opened the chart while the store was opening: wait.
    expect(planWorkbenchRelease({ held: false, leased: true, opened: true })).toBe('wait');
    // The lease is gone by the final check: detach.
    expect(planWorkbenchRelease({ held: false, leased: false, opened: true })).toBe('detach');
    // A holder found again skips everything.
    expect(planWorkbenchRelease({ held: true, leased: false, opened: true })).toBe('skip');
    // A retry waits for the other window's lease to expire.
    expect(WORKBENCH_RELEASE_RETRY_MS).toBeGreaterThan(WORKBENCH_LEASE_TTL_MS);
  });

  it('re-reads every holder after the store opens, not just the lease', () => {
    const base = {
      workbenchId: 'wb-1',
      tabs: [] as { workbenchId: string }[],
      families: [] as { workbenchId: string }[],
      persistedFamilies: [] as { id: string; workbenchId: string; name: string }[],
      history: [] as { past: { workbenchId: string }[]; present: { workbenchId: string }; future: { workbenchId: string }[] }[],
      leased: false,
      opened: false,
    };
    expect(planRelease(base)).toBe('open');
    // A family saved in another window while the store opened must veto the
    // final check, even though the first check saw nothing.
    expect(
      planRelease({
        ...base,
        persistedFamilies: [{ id: 'f1', workbenchId: 'wb-1', name: 'Saved' }],
        opened: true,
      }),
    ).toBe('skip');
    // The lease is re-checked the same way.
    expect(planRelease({ ...base, leased: true, opened: true })).toBe('wait');
    expect(planRelease({ ...base, opened: true })).toBe('detach');
    // A just-saved chart is a holder before its state renders.
    expect(planRelease({ ...base, justSaved: { workbenchId: 'wb-1' }, opened: true })).toBe('skip');
    // The family being deleted does not veto its own release.
    expect(
      planRelease({
        ...base,
        persistedFamilies: [{ id: 'f1', workbenchId: 'wb-1', name: 'Gone' }],
        ignoringFamilyId: 'f1',
        opened: true,
      }),
    ).toBe('detach');
    // An undo entry that can restore the workbench holds it too.
    expect(
      planRelease({
        ...base,
        history: [{ past: [], present: { workbenchId: 'wb-1' }, future: [] }],
        opened: true,
      }),
    ).toBe('skip');
  });

  it('releases every workbench a closing tab’s history could restore', () => {
    // Loading a preset moved the tab to wb-now and pushed wb-old into history.
    const history = {
      past: [{ workbenchId: 'wb-old' }, { workbenchId: '' }],
      present: { workbenchId: 'wb-now' },
      future: [{ workbenchId: 'wb-redo' }, { workbenchId: 'wb-old' }],
    };
    expect(closeTabWorkbenches('wb-now', history)).toEqual(['wb-now', 'wb-old', 'wb-redo']);
    expect(closeTabWorkbenches('wb-now', undefined)).toEqual(['wb-now']);
    expect(closeTabWorkbenches('', undefined)).toEqual([]);
  });
});

describe('what must keep a workbench alive', () => {
  it('keeps every workbench an undo or redo entry can restore', () => {
    const held = historyHeldWorkbenches([
      {
        past: [{ workbenchId: 'wb-old' }, { workbenchId: '' }],
        present: { workbenchId: 'wb-now' },
        future: [{ workbenchId: 'wb-redo' }],
      },
      { past: [], present: { workbenchId: 'wb-old' }, future: [] },
    ]);
    expect(held).toEqual(['wb-now', 'wb-old', 'wb-redo']);
  });

  it('reads saved families from the persisted store, minus one just deleted', () => {
    const families = [
      { id: 'fam-1', workbenchId: 'wb-1', name: 'One' },
      { id: 'fam-2', workbenchId: 'wb-2', name: 'Two' },
      { id: 'fam-3', workbenchId: '', name: 'Legacy' },
    ];
    expect(persistedFamilyHolders(families)).toEqual([
      { workbenchId: 'wb-1', name: 'One' },
      { workbenchId: 'wb-2', name: 'Two' },
      { workbenchId: '', name: 'Legacy' },
    ]);
    // The family being deleted is still in the store until the state change is
    // written; it must not veto its own release.
    expect(persistedFamilyHolders(families, 'fam-2')).toEqual([
      { workbenchId: 'wb-1', name: 'One' },
      { workbenchId: '', name: 'Legacy' },
    ]);
  });

  it('does not release a workbench a persisted family in another window holds', () => {
    const persisted = persistedFamilyHolders([
      { id: 'fam-other', workbenchId: 'wb-1', name: 'Other window' },
    ]);
    expect(mayReleaseWorkbench('wb-1', [], persisted)).toBe(false);
    expect(mayReleaseWorkbench('wb-2', [], persisted)).toBe(true);
  });
});

describe('a tab carries its chart\u2019s workbench', () => {
  it('gives a new chart its own id', () => {
    const first = makeTab(emptyChartState(), { title: 'One' });
    const second = makeTab(emptyChartState(), { title: 'Two' });
    expect(first.workbenchId).toBeTruthy();
    expect(second.workbenchId).not.toBe(first.workbenchId);
    expect(first.declaredMarkers).toEqual([]);
  });

  it('restores the workbench of a reopened chart', () => {
    const tab = makeTab(emptyChartState(), {
      title: 'Restored',
      workbenchId: 'wb-7',
      declaredMarkers: [{ markerId: 'rs334', diseaseAllele: 'ALT', errorRate: 0.001 }],
      weighByQuality: true,
    });
    const r = readTabsFrom(
      tabStorage([
        {
          ...emptyChartState(),
          id: tab.id,
          workbenchId: tab.workbenchId,
          declaredMarkers: tab.declaredMarkers,
          weighByQuality: tab.weighByQuality,
          familyId: null,
          title: tab.title,
          presetId: null,
          sheet: null,
        },
      ]),
    );
    const back = at(r.status === 'ok' ? r.tabs : [], 0);
    expect(back.workbenchId).toBe('wb-7');
    expect(back.declaredMarkers).toHaveLength(1);
    expect(back.weighByQuality).toBe(true);
  });

  it('gives a tab from an older build a stable workbench rather than the legacy one', () => {
    const text = tabStorage([
      { id: 't1', title: 'Old', ...emptyChartState() },
      { id: 't2', title: 'Old 2', ...emptyChartState() },
    ]);
    const once = readTabsFrom(text);
    const twice = readTabsFrom(text);
    const first = once.status === 'ok' ? once.tabs : [];
    const second = twice.status === 'ok' ? twice.tabs : [];
    // Every read, in every window, must agree, or the scope changes under the
    // chart on the first persist and orphans its genomic rows.
    expect(first.map((tab) => tab.workbenchId)).toEqual(['wb-t1', 'wb-t2']);
    expect(second.map((tab) => tab.workbenchId)).toEqual(['wb-t1', 'wb-t2']);
    expect(at(first, 0).workbenchId).not.toBe('');
    expect(at(first, 0).declaredMarkers).toEqual([]);
  });
});

describe('ids from storage are data, not prototypes', () => {
  it('round-trips a __proto__ workbench and owner through the lease store', () => {
    const storage = memoryStorage();
    const leases = renewWorkbenchLeases({}, ['__proto__'], '__proto__', 1000);
    expect(JSON.parse(JSON.stringify(leases))).toEqual(
      JSON.parse('{"__proto__":{"__proto__":1000}}'),
    );
    writeWorkbenchLeases(leases, '__proto__', storage, 1000);
    const back = readWorkbenchLeases(storage);
    expect(entry(entry(back, '__proto__'), '__proto__')).toBe(1000);
    expect(leasedByOther(back, '__proto__', 'another-window', 1000)).toBe(true);
    expect(dropWorkbenchLease(back, '__proto__', '__proto__')).toEqual({});
  });
});

describe('history trimming and renewal throttling', () => {
  it('reports the workbenches a history edit stopped holding', () => {
    const before = [
      {
        past: [{ workbenchId: 'wb-old' }],
        present: { workbenchId: 'wb-now' },
        future: [{ workbenchId: 'wb-redo' }],
      },
    ];
    const after = [{ past: [], present: { workbenchId: 'wb-now' }, future: [] }];
    expect(droppedWorkbenches(before, after)).toEqual(['wb-old', 'wb-redo']);
    // An id another entry still holds is not reported.
    const shared = [
      { past: [], present: { workbenchId: 'wb-x' }, future: [] },
      { past: [{ workbenchId: 'wb-x' }], present: { workbenchId: 'wb-y' }, future: [] },
    ];
    expect(droppedWorkbenches([...shared, at(before, 0)], shared)).toEqual([
      'wb-now',
      'wb-old',
      'wb-redo',
    ]);
  });

  it('throttles lease renewals to one per second', () => {
    expect(shouldRenewLeases(0, 999)).toBe(false);
    expect(shouldRenewLeases(0, 1000)).toBe(true);
    expect(shouldRenewLeases(5000, 5500)).toBe(false);
    expect(shouldRenewLeases(5000, 6000)).toBe(true);
  });

  it('does not throttle the first lease of a newly held workbench', () => {
    const held = new Set(['wb-1']);
    // Inside the throttle window, but wb-2 was never leased by this window.
    expect(leasesNeedRenewal(5000, 5500, ['wb-1', 'wb-2'], held)).toBe(true);
    // Same held set: the throttle applies as before.
    expect(leasesNeedRenewal(5000, 5500, ['wb-1'], held)).toBe(false);
    // A second later the periodic renewal runs anyway.
    expect(leasesNeedRenewal(5000, 6000, ['wb-1'], held)).toBe(true);
    // Released ids are not a reason to renew.
    expect(leasesNeedRenewal(5000, 5500, [], held)).toBe(false);
  });

  it('schedules one retry per id, cancels it, and fires it', () => {
    const timers: { run: (() => void) | null }[] = [];
    const queue = createReleaseRetryQueue(1000, {
      set: (run) => {
        timers.push({ run });
        return timers.length - 1;
      },
      clear: (handle) => {
        at(timers, handle as number).run = null;
      },
    });
    const fired: string[] = [];
    const run = (id: string) => fired.push(id);
    expect(queue.schedule('wb-1', run)).toBe(true);
    // A second veto while the retry waits does not pile up.
    expect(queue.schedule('wb-1', run)).toBe(false);
    expect(queue.pending()).toEqual(['wb-1']);
    at(timers, 0).run?.();
    expect(fired).toEqual(['wb-1']);
    expect(queue.pending()).toEqual([]);

    queue.schedule('wb-2', run);
    queue.cancel('wb-2');
    expect(queue.pending()).toEqual([]);
    expect(at(timers, 1).run).toBeNull();
  });

  it('keeps a retry re-scheduled inside run() when the timer fires synchronously', () => {
    const waiting: { run: (() => void) | null }[] = [];
    let sync = true;
    const queue = createReleaseRetryQueue(1000, {
      set: (run) => {
        if (sync) {
          // An injected timer is allowed to fire before set returns.
          run();
          return -1;
        }
        waiting.push({ run });
        return waiting.length - 1;
      },
      clear: (handle) => {
        if (handle === -1) return;
        at(waiting, handle as number).run = null;
      },
    });
    const fired: string[] = [];
    queue.schedule('wb-1', (id) => {
      fired.push(id);
      sync = false;
      // The retry itself schedules the next attempt.
      queue.schedule(id, (next) => fired.push(`again:${next}`));
    });
    expect(fired).toEqual(['wb-1']);
    // The queue must hold the timer made inside run(), not the fired one.
    expect(queue.pending()).toEqual(['wb-1']);
    expect(queue.schedule('wb-1', () => fired.push('third'))).toBe(false);
    queue.cancel('wb-1');
    expect(at(waiting, 0).run).toBeNull();
    expect(queue.pending()).toEqual([]);
  });
});
