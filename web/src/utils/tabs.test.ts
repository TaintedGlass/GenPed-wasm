import { describe, expect, it } from 'vitest';
import { at } from './at';
import { DEFAULT_CONFIG, type Person } from '../types/genetics';
import { MAX_STORED_PERSONS } from './families';
import {
  ACTIVE_TAB_STORE_KEY,
  NOTE_MAX_BYTES,
  TABS_STORE_KEY,
  bootTabs,
  chartSignature,
  emptyChartState,
  isTabDirty,
  loadActiveTabId,
  makeTab,
  mergeTabsForPersist,
  mergeTabsForPersistIfChanged,
  mergeTabsFromStorage,
  noteCommitDecision,
  noteStorageLimit,
  persistActiveTabId,
  persistTabs,
  readTabs,
  readTabsCached,
  readTabsFrom,
  reconcileTabsWithFamilies,
  resolveActiveTabId,
  tabsStorageEventAction,
  tabsToWrite,
  type FamilyTab,
} from './tabs';

/** A storage stub that behaves like localStorage for the two tab keys. */
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  } as unknown as Storage;
}

/** A storage stub with real `length`/`key`, so the size budget can measure it. */
function sizedStorage(entries: Record<string, string>): Storage {
  const keys = Object.keys(entries);
  return {
    get length() {
      return keys.length;
    },
    key: (index: number) => keys[index] ?? null,
    getItem: (key: string) => entries[key] ?? null,
    setItem: (key: string, value: string) => {
      if (!(key in entries)) keys.push(key);
      entries[key] = value;
    },
    removeItem: (key: string) => {
      delete entries[key];
      keys.splice(keys.indexOf(key), 1);
    },
  } as unknown as Storage;
}

describe('the note size budget', () => {
  it('is capped for an empty browser, and shrinks as storage fills', () => {
    expect(noteStorageLimit(sizedStorage({}))).toEqual({
      kind: 'available',
      bytes: NOTE_MAX_BYTES,
    });
    const twoMegabytes = 'x'.repeat(2 * 1024 * 1024);
    // Keys count too, and a UTF-16 character is two bytes of quota.
    expect(noteStorageLimit(sizedStorage({ big: twoMegabytes }))).toEqual({
      kind: 'available',
      bytes:
        5 * 1024 * 1024 - 2 * ('big'.length + twoMegabytes.length) - 256 * 1024,
    });
  });

  it('is zero when nothing more can be stored, but not when storage is absent', () => {
    expect(noteStorageLimit(sizedStorage({ full: 'x'.repeat(5 * 1024 * 1024) }))).toEqual({
      kind: 'available',
      bytes: 0,
    });
    // Nothing to measure: the note can still be edited for this session, and
    // the write failure is reported separately.
    expect(noteStorageLimit(null)).toEqual({ kind: 'blocked' });
  });

  it('refuses a growing edit over the cap and keeps a shrinking one', () => {
    const budget = { kind: 'available', bytes: 100 } as const;
    const over = 'x'.repeat(60); // 120 bytes
    expect(noteCommitDecision(over, 'x'.repeat(10), budget)).toMatchObject({
      commit: false,
    });
    // The same content, made smaller, is always kept: otherwise a note above
    // the cap could never be edited back down.
    expect(noteCommitDecision('x'.repeat(40), over, budget)).toEqual({
      commit: true,
      message: null,
    });
    // A same-size rewrite while over the cap is not a way down.
    expect(noteCommitDecision('y'.repeat(60), over, budget).commit).toBe(false);
  });

  it('keeps editing when storage is blocked, but says it will not be saved', () => {
    const decision = noteCommitDecision('anything', '', { kind: 'blocked' });
    expect(decision.commit).toBe(true);
    expect(decision.message).toMatch(/cannot be saved/i);
  });
});

describe('the active tab survives a reload', () => {
  it('is stored beside the tabs without changing their plain-array format', () => {
    const storage = memoryStorage();
    const first = makeTab(emptyChartState(), { title: 'One' });
    const second = makeTab(emptyChartState(), { title: 'Two' });
    persistTabs([first, second], storage);
    persistActiveTabId(second.id, storage);

    // An older build reads the tabs key as a plain array; that must not change.
    expect(Array.isArray(JSON.parse(storage.getItem(TABS_STORE_KEY) ?? ''))).toBe(true);
    const r = readTabsFrom(storage);
    const loadedTabs = r.status === 'ok' ? r.tabs : [];
    expect(loadedTabs.map((tab) => tab.id)).toEqual([first.id, second.id]);
    expect(resolveActiveTabId(loadedTabs, loadActiveTabId(storage))).toBe(second.id);
  });

  it('falls back to the first tab when the stored one was closed', () => {
    const storage = memoryStorage();
    const first = makeTab(emptyChartState(), { title: 'One' });
    persistTabs([first], storage);
    persistActiveTabId('tab-that-is-gone', storage);
    const r = readTabsFrom(storage);
    expect(resolveActiveTabId(r.status === 'ok' ? r.tabs : [], loadActiveTabId(storage))).toBe(first.id);
  });

  it('has no preference when nothing was stored', () => {
    const storage = memoryStorage();
    expect(loadActiveTabId(storage)).toBeNull();
    expect(resolveActiveTabId([], null)).toBeNull();
  });

  it('forgets the active tab when it is cleared', () => {
    const storage = memoryStorage();
    persistActiveTabId('tab-1', storage);
    expect(storage.getItem(ACTIVE_TAB_STORE_KEY)).toBe('tab-1');
    persistActiveTabId(null, storage);
    expect(storage.getItem(ACTIVE_TAB_STORE_KEY)).toBeNull();
  });

  it('treats a stored note as untrusted HTML', () => {
    const storage = memoryStorage();
    const tab = makeTab(
      {
        ...emptyChartState(),
        notes: '<p>kept</p><script>alert(1)</script><img src="x" onerror="alert(1)">',
      },
      { title: 'Note' },
    );
    persistTabs([tab], storage);
    const r = readTabsFrom(storage);
    expect(at(r.status === 'ok' ? r.tabs : [], 0).notes).toBe('<p>kept</p>');
  });

  it('keeps twin links when a tab is stored and read back', () => {
    const storage = memoryStorage();
    const twins: Person[] = [
      {
        id: 'A',
        label: 'A',
        sex: 'Male',
        affected: true,
        obligate_carrier: false,
        deceased: false,
        twin: { id: 'B', zygosity: 'MZ' },
      },
      {
        id: 'B',
        label: 'B',
        sex: 'Male',
        affected: false,
        obligate_carrier: false,
        deceased: false,
        twin: { id: 'A', zygosity: 'MZ' },
      },
    ];
    const tab = makeTab({ ...emptyChartState(), persons: twins }, { title: 'Twins' });
    persistTabs([tab], storage);
    const r = readTabsFrom(storage);
    const loaded = at(r.status === 'ok' ? r.tabs : [], 0);
    expect(loaded.persons.map((p) => [p.id, p.twin?.id, p.twin?.zygosity])).toEqual([
      ['A', 'B', 'MZ'],
      ['B', 'A', 'MZ'],
    ]);
  });

  it('keeps a detached tab marked so a reload still prompts on close', () => {
    const storage = memoryStorage();
    const tab = { ...makeTab(emptyChartState(), { title: 'Gone' }), familyDeleted: true };
    persistTabs([tab], storage);
    const r = readTabsFrom(storage);
    const loaded = at(r.status === 'ok' ? r.tabs : [], 0);
    expect(loaded.familyDeleted).toBe(true);
    expect(isTabDirty(loaded)).toBe(true);
  });
});

describe('storage that refuses to answer', () => {
  const broken = {
    get length() {
      return 1;
    },
    key: () => 'blocked',
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
    removeItem: () => {
      throw new Error('blocked');
    },
  } as unknown as Storage;

  it('reads as empty instead of breaking the app', () => {
    const r = readTabsFrom(broken);
    expect(r.status === 'ok' ? r.tabs : []).toEqual([]);
    expect(loadActiveTabId(broken)).toBeNull();
    expect(() => persistActiveTabId('t1', broken)).not.toThrow();
    // A browser that refuses site data has no budget to report, but that is
    // not the same as a full one: the note stays editable.
    expect(noteStorageLimit(broken)).toEqual({ kind: 'blocked' });
  });

  it('reads as unreadable, not absent, so nothing is saved over it', () => {
    expect(readTabsFrom(broken)).toEqual({ status: 'unreadable' });
    const boot = bootTabs(readTabsFrom(broken));
    expect(boot.unreadable).toBe(true);
    expect(boot.tabs).toHaveLength(1);
  });

  it('reads unparseable tab data as no tabs', () => {
    const storage = memoryStorage();
    storage.setItem(TABS_STORE_KEY, '{not json');
    const r = readTabsFrom(storage);
    expect(r.status === 'ok' ? r.tabs : []).toEqual([]);
  });

  it('has no storage at all outside a browser', () => {
    const r = readTabsFrom();
    expect(r.status === 'ok' ? r.tabs : []).toEqual([]);
    expect(loadActiveTabId()).toBeNull();
    expect(() => persistActiveTabId(null, null)).not.toThrow();
    expect(readTabsFrom(null)).toEqual({ status: 'absent' });
  });
});

describe('telling absent tabs from unreadable tabs', () => {
  it('reads a missing store as absent', () => {
    expect(readTabsFrom(memoryStorage())).toEqual({ status: 'absent' });
    expect(readTabsFrom(null)).toEqual({ status: 'absent' });
  });

  it('reads corrupt JSON and a foreign shape as unreadable', () => {
    const storage = memoryStorage();
    storage.setItem(TABS_STORE_KEY, '{not json');
    expect(readTabsFrom(storage)).toEqual({ status: 'unreadable' });
    // A newer build's envelope, not the plain array this build writes.
    storage.setItem(TABS_STORE_KEY, JSON.stringify({ version: 2, tabs: [] }));
    expect(readTabsFrom(storage)).toEqual({ status: 'unreadable' });
  });

  it("reads an empty-string value as unreadable, not absent", () => {
    // '' is a value that exists (getItem returns null for a missing key) but
    // is not JSON: reporting it absent would let a storage listener merge it
    // as an empty strip and drop every clean synced tab as closed elsewhere.
    expect(readTabs('')).toEqual({ status: 'unreadable' });
    const storage = memoryStorage();
    storage.setItem(TABS_STORE_KEY, '');
    expect(readTabsFrom(storage)).toEqual({ status: 'unreadable' });
    // Protected like any unreadable value: boot keeps the banner and no write
    // path may save over it until the user resets it.
    expect(bootTabs(readTabsFrom(storage)).unreadable).toBe(true);
    expect(readTabsCached('', null)).toEqual({ read: { status: 'unreadable' }, cache: null });
  });

  it('reads a valid list as ok', () => {
    const tab = makeTab(emptyChartState(), { title: 'One' });
    const storage = memoryStorage();
    persistTabs([tab], storage);
    const read = readTabsFrom(storage);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    expect(read.tabs.map((item) => item.id)).toEqual([tab.id]);
  });

  it('boots unreadable tabs as one fresh chart that must not be saved over', () => {
    const boot = bootTabs({ status: 'unreadable' });
    expect(boot.unreadable).toBe(true);
    expect(boot.tabs).toHaveLength(1);
    expect(bootTabs({ status: 'absent' })).toMatchObject({ unreadable: false });
    const stored = [makeTab(emptyChartState(), { title: 'Stored' })];
    expect(bootTabs({ status: 'ok', tabs: stored, tooMany: false, dropped: false })).toEqual({
      tabs: stored,
      unreadable: false,
      tooMany: false,
    });
  });
});

describe('reconciling a cross-window rename', () => {
  it('adopts the library name into a clean tab and its baseline', () => {
    const tab = makeTab(emptyChartState(), { title: 'Old name', familyId: 'f1' });
    const next = at(reconcileTabsWithFamilies([tab], [{ id: 'f1', name: 'New name' }]), 0);
    expect(next.title).toBe('New name');
    expect(next.baseline.title).toBe('New name');
    // Still clean: the rename is not an edit of this tab.
    expect(next.title).toBe(next.baseline.title);
  });

  it('leaves a tab with its own edits alone, and returns the same array otherwise', () => {
    const created = makeTab(emptyChartState(), { title: 'Old name', familyId: 'f1' });
    // An edit after creation: the chart no longer matches its baseline.
    const edited = { ...created, persons: [person('A')] };
    expect(at(reconcileTabsWithFamilies([edited], [{ id: 'f1', name: 'New name' }]), 0)).toBe(edited);
    const clean = makeTab(emptyChartState(), { title: 'Same', familyId: 'f1' });
    const tabs = [clean];
    expect(reconcileTabsWithFamilies(tabs, [{ id: 'f1', name: 'Same' }])).toBe(tabs);
  });

  it('does not discard a title-only edit', () => {
    const created = makeTab(emptyChartState(), { title: 'Old name', familyId: 'f1' });
    // Renamed in this window, not yet saved: the chart content is unchanged,
    // but the title differs from its baseline and is the user's edit.
    const renamed = { ...created, title: 'My new name' };
    expect(at(reconcileTabsWithFamilies([renamed], [{ id: 'f1', name: 'Old name' }]), 0)).toBe(
      renamed,
    );
  });

  it('detaches a tab whose family was deleted in another window', () => {
    const clean = makeTab(emptyChartState(), { title: 'Gone elsewhere', familyId: 'f1' });
    const next = at(reconcileTabsWithFamilies([clean], []), 0);
    expect(next.familyId).toBeNull();
    // The title and the chart are kept: it is a draft now, not a new chart.
    expect(next.title).toBe('Gone elsewhere');
    expect(next.persons).toEqual(clean.persons);
    expect(next.baseline).toBe(clean.baseline);
    // And it no longer reads as saved: closing it must ask before dropping
    // the only copy of a chart deleted elsewhere.
    expect(next.familyDeleted).toBe(true);
    expect(isTabDirty(next)).toBe(true);
    // A tab whose family still exists stays clean.
    const kept = reconcileTabsWithFamilies([clean], [{ id: 'f1', name: 'Gone elsewhere' }]);
    expect(at(kept, 0).familyDeleted).toBeUndefined();
    expect(isTabDirty(at(kept, 0))).toBe(false);
  });
});

describe('reading stored tabs defensively (F3)', () => {
  const validPerson = {
    id: 'A',
    label: 'A',
    sex: 'Female',
    affected: true,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
  };

  it('drops a null person entry instead of crashing boot, keeping the tab and its valid people', () => {
    const text = JSON.stringify([
      {
        id: 'tab-1',
        title: 'Broken person',
        persons: [validPerson, null, 'string-entry', { noId: true }],
        couples: ['A|B'],
        config: { penetrance: 0.5 },
        focusedMode: 'AutosomalDominant',
        overrides: {},
        selectedId: 'A',
        notes: '',
        baseline: { title: 'Broken person', persons: [validPerson, null] },
      },
    ]);
    let read: ReturnType<typeof readTabs> | undefined;
    expect(() => {
      read = readTabs(text);
    }).not.toThrow();
    expect(read?.status).toBe('ok');
    if (read?.status !== 'ok') throw new Error('expected readable tabs');
    const loaded = at(read.tabs, 0);
    expect(loaded.persons.map((p) => p.id)).toEqual(['A']);
    expect(loaded.baseline.persons.map((p) => p.id)).toEqual(['A']);
    // A couple naming a dropped person cannot survive either.
    expect(loaded.couples).toEqual([]);
  });

  it('filters non-string and dangling couple entries instead of crashing coupleFromKey', () => {
    const text = JSON.stringify([
      {
        id: 'tab-1',
        title: 'Couples',
        persons: [validPerson, { ...validPerson, id: 'B', label: 'B' }],
        couples: [42, null, { a: 1 }, '', 'A|B', 'B|A', 'A|A', 'A', 'A|B|C', 'A|ZZ'],
        config: {},
        focusedMode: 'AutosomalRecessive',
        overrides: {},
        selectedId: null,
        notes: '',
      },
    ]);
    const read = readTabs(text);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    // One canonical pair: duplicates collapse, non-strings and dangling
    // person references never reach the renderer.
    expect(at(read.tabs, 0).couples).toEqual(['A|B']);
    expect(at(read.tabs, 0).focusedMode).toBe('AutosomalRecessive');
  });

  it('clamps a raw-spread config and rejects a bogus focusedMode', () => {
    const text = JSON.stringify([
      {
        id: 'tab-1',
        title: 'Config',
        persons: [validPerson],
        couples: [],
        config: {
          penetrance: 7,
          phenocopy_rate: 'high',
          de_novo_rate: -1,
          allele_freq_q: null,
          founder_inbreeding: 'sometimes',
          evil_extra: 123,
        },
        focusedMode: 'BogusMode',
        overrides: { A: { x: 1, y: 2 }, ghost: { x: 0, y: 0 }, B: { x: 'no', y: 1 } },
        selectedId: 'ghost',
        notes: '',
      },
    ]);
    const read = readTabs(text);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    const loaded = at(read.tabs, 0);
    // Clamped into [0,1] field by field, extras dropped: penetrance 7 -> 1,
    // the non-number phenocopy rate falls back to the default, a null allele
    // frequency falls back too (Number(null) is 0, but absent means default,
    // not a literal 0), a negative rate clamps to the floor, and a
    // non-numeric inbreeding is off.
    expect(loaded.config).toEqual({
      penetrance: 1,
      phenocopy_rate: DEFAULT_CONFIG.phenocopy_rate,
      de_novo_rate: 0,
      allele_freq_q: DEFAULT_CONFIG.allele_freq_q,
      founder_inbreeding: null,
    });
    expect(loaded.focusedMode).toBe('AutosomalDominant');
    expect(loaded.overrides).toEqual({ A: { x: 1, y: 2 } });
    // A selection naming nobody is cleared, not left dangling.
    expect(loaded.selectedId).toBeNull();
  });

  it('keeps one corrupt tab from poisoning the others stored beside it', () => {
    const text = JSON.stringify([
      { id: 'tab-bad', title: 'Bad', persons: 'not-an-array' },
      {
        id: 'tab-good',
        title: 'Good',
        persons: [validPerson],
        couples: [],
        config: { penetrance: 0.25 },
        focusedMode: 'YLinked',
        overrides: {},
        selectedId: 'A',
        notes: '<p>kept</p>',
      },
      null,
      'junk',
    ]);
    const read = readTabs(text);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    expect(read.tabs.map((tab) => tab.id)).toEqual(['tab-good']);
    expect(at(read.tabs, 0).config.penetrance).toBe(0.25);
    expect(at(read.tabs, 0).focusedMode).toBe('YLinked');
    // The dropped entries are still in storage: reading them out and saving
    // the survivors back would erase them without a banner.
    expect(read.dropped).toBe(true);
    expect(read.tooMany).toBe(false);
    expect(bootTabs(read)).toMatchObject({ tooMany: true });
  });

  it('keeps founder inbreeding null-off and clamps it when it is a number', () => {
    const text = JSON.stringify([
      {
        id: 'tab-1',
        title: 'Inbreeding',
        persons: [validPerson],
        couples: [],
        config: { founder_inbreeding: 2 },
        focusedMode: 'AutosomalDominant',
        overrides: {},
        selectedId: null,
        notes: '',
      },
    ]);
    const read = readTabs(text);
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    expect(at(read.tabs, 0).config.founder_inbreeding).toBe(1);
  });

  it('drops a stored sheet that is not finite or not positive, and keeps a whole one', () => {
    const tabWithSheet = (sheet: unknown) =>
      JSON.stringify([
        {
          id: 'tab-1',
          title: 'Sheet',
          persons: [validPerson],
          couples: [],
          config: {},
          focusedMode: 'AutosomalDominant',
          overrides: {},
          selectedId: null,
          notes: '',
          sheet,
        },
      ]);
    const badOrigin = readTabs(tabWithSheet({ x: 'no', y: 0, width: 100, height: 100 }));
    expect(badOrigin.status).toBe('ok');
    if (badOrigin.status !== 'ok') throw new Error('expected readable tabs');
    // Width and height alone do not make a sheet: an unvalidated x would
    // pass straight into layout. The whole sheet falls back to fitting.
    expect(at(badOrigin.tabs, 0).sheet).toBeNull();
    // The canvas divides by width/height and builds the viewBox from them: a
    // zero or negative size is a blank chart, so it fits instead.
    for (const sheet of [
      { x: 0, y: 0, width: 0, height: 100 },
      { x: 0, y: 0, width: 100, height: 0 },
      { x: 0, y: 0, width: -10, height: 100 },
      { x: 0, y: 0, width: 100, height: -10 },
    ]) {
      const read = readTabs(tabWithSheet(sheet));
      if (read.status !== 'ok') throw new Error('expected readable tabs');
      expect(at(read.tabs, 0).sheet).toBeNull();
    }
    const good = readTabs(tabWithSheet({ x: 1, y: 2, width: 100, height: 100 }));
    if (good.status !== 'ok') throw new Error('expected readable tabs');
    expect(at(good.tabs, 0).sheet).toEqual({ x: 1, y: 2, width: 100, height: 100 });
  });
});

describe('merging tabs written by another window (F10)', () => {
  function storedTab(id: string, patch: Partial<FamilyTab> = {}): FamilyTab {
    const tab = makeTab(emptyChartState(), { title: `Tab ${id}` });
    const withId = { ...tab, id, workbenchId: `wb-${id}` };
    // A title edit is an edit: makeTab records it in the baseline too, so a
    // patched tab is the clean tab another window would have stored.
    const patched =
      patch.title === undefined
        ? withId
        : {
            ...withId,
            title: patch.title,
            baseline: { ...withId.baseline, title: patch.title },
          };
    return { ...patched, ...patch };
  }

  it('adds a tab that exists only in the other window, in stored order', () => {
    const local = storedTab('tab-a');
    const remoteOnly = storedTab('tab-z');
    const incoming = [storedTab('tab-a'), remoteOnly];
    const merged = mergeTabsFromStorage([local], incoming);
    expect(merged.map((tab) => tab.id)).toEqual(['tab-a', 'tab-z']);
    // Identity: the incoming object itself is adopted, not a copy.
    expect(at(merged, 1)).toBe(remoteOnly);
  });

  it('does not re-adopt a locally closed tab on the persist path', () => {
    const closed = storedTab('tab-closed');
    expect(mergeTabsForPersist([], [closed], new Set(), new Set(['tab-closed']))).toEqual([]);
  });

  it('does not resurrect a closed tab from a second stale write', () => {
    // The first stale merge consumed the sync snapshot; the closed-id guard
    // must outlive it.
    const closed = storedTab('tab-closed');
    expect(mergeTabsFromStorage([], [closed], new Set(), new Set(['tab-closed']))).toEqual([]);
  });

  it('keeps a tab opened here since the last write on the listener path', () => {
    // Without the sync history a clean local-only tab looks closed elsewhere
    // and is dropped; it was merely never written yet.
    const old = storedTab('tab-old');
    const draft = storedTab('tab-new');
    const synced = new Set(['tab-old']);
    expect(
      mergeTabsFromStorage([old, draft], [old], synced).map((tab) => tab.id),
    ).toEqual(['tab-old', 'tab-new']);
    // The old keep-all rule still applies when no history is available.
    expect(mergeTabsFromStorage([old, draft], [old]).map((tab) => tab.id)).toEqual(['tab-old']);
  });

  it('does not resurrect a tab this window closed on the listener path', () => {
    const closed = storedTab('tab-closed');
    const synced = new Set(['tab-closed']);
    // A stale strip still lists it, but this window closed it after the write.
    expect(mergeTabsFromStorage([], [closed], synced)).toEqual([]);
    // Without history, storage is the only word and it is adopted.
    expect(mergeTabsFromStorage([], [closed]).map((tab) => tab.id)).toEqual(['tab-closed']);
  });

  it('lets a newer remote tab replace the local one only when the local tab is clean', () => {
    const localClean = storedTab('tab-a', { title: 'Local' });
    // Stored tabs carry no timestamp, so the merge judges by content: the
    // title differs from what the incoming value recorded.
    const remote = storedTab('tab-a', { title: 'Remote title' });
    const merged = mergeTabsFromStorage([localClean], [remote]);
    expect(at(merged, 0).title).toBe('Remote title');
  });

  it('adopts the incoming tab when only an identity field differs, not just content', () => {
    // Same chart, same title, clean on both sides — but the other window
    // saved it, so its copy carries the library binding. Content equality
    // alone would keep the local unbound draft and lose that binding.
    const local = storedTab('tab-a');
    for (const patch of [
      { familyId: 'fam-1' },
      { familyDeleted: true },
      { presetId: 'preset-1' },
      { workbenchId: 'wb-other' },
    ] as Partial<FamilyTab>[]) {
      const remote = { ...storedTab('tab-a'), ...patch };
      const merged = mergeTabsFromStorage([local], [remote]);
      expect(at(merged, 0)).toBe(remote);
    }
    // And with every identity field matching, the local copy is kept.
    expect(mergeTabsFromStorage([local], [{ ...local }])[0]).toBe(local);
  });

  it('keeps the local sheet when a clean tab adopts an incoming copy', () => {
    // The sheet is presentation, not saved content. A locally auto-fitted or
    // grown sheet must not force wholesale adoption (the fit/persist loop),
    // and adopting a remote rename must not discard it either.
    const sheet = { x: 0, y: 0, width: 400, height: 300 };
    const local = { ...storedTab('tab-a'), sheet };
    // Sheet-only difference: same tab, local copy kept by identity.
    expect(mergeTabsFromStorage([local], [storedTab('tab-a')])[0]).toBe(local);
    // A remote content change is adopted, but the local sheet survives.
    const remote = { ...storedTab('tab-a', { title: 'Remote title' }), sheet: null };
    const merged = mergeTabsFromStorage([local], [remote]);
    expect(at(merged, 0).title).toBe('Remote title');
    expect(at(merged, 0).sheet).toEqual(sheet);
    // Repeated merges are stable: the second one changes nothing.
    const once = mergeTabsFromStorage([local], [remote]);
    expect(mergeTabsFromStorage(once, [remote])).toBe(once);
  });

  it('never overwrites a dirty local tab with the incoming copy', () => {
    const base = storedTab('tab-a', { title: 'Original' });
    // The user's unsaved edits: content moved away from the baseline.
    const dirty = { ...base, persons: [person('A')] };
    const remote = storedTab('tab-a', { title: 'Remote title' });
    const merged = mergeTabsFromStorage([dirty], [remote]);
    expect(at(merged, 0)).toBe(dirty);
  });

  it('keeps a local tab the other window has closed when it carries unsaved edits', () => {
    const base = storedTab('tab-a', { title: 'Original' });
    const dirty = { ...base, persons: [person('A')] };
    const merged = mergeTabsFromStorage([dirty], []);
    expect(merged).toEqual([dirty]);
  });

  it('obeys a remote close of a clean local tab', () => {
    const clean = storedTab('tab-a', { title: 'Original' });
    const merged = mergeTabsFromStorage([clean], []);
    expect(merged).toEqual([]);
  });

  it('orders merged tabs by the incoming window, keeping local-only tabs at the end', () => {
    const a = storedTab('tab-a');
    const b = storedTab('tab-b');
    const c = storedTab('tab-c');
    // The other window reordered its strip to c, a and closed b - but b is
    // this window's unsaved draft, so it survives, after the window's order.
    const dirtyB = { ...b, persons: [person('P')] };
    const merged = mergeTabsFromStorage([a, dirtyB, c], [storedTab('tab-c'), storedTab('tab-a')]);
    expect(merged.map((tab) => tab.id)).toEqual(['tab-c', 'tab-a', 'tab-b']);
  });

  it('returns the same array when the incoming value changes nothing', () => {
    const a = storedTab('tab-a');
    // A fresh object with identical content (what a same-window write then a
    // re-read would produce) must not churn state or re-render.
    const sameBody = { ...a, baseline: { ...a.baseline } };
    expect(mergeTabsFromStorage([a], [sameBody])).toBeDefined();
    const local = [a];
    expect(mergeTabsFromStorage(local, [sameBody])).toBe(local);
    // And merging the very same list is a no-op by identity.
    expect(mergeTabsFromStorage(local, local)).toBe(local);
  });

  it('ignores storage events that are not the tabs key on localStorage', () => {
    const fake = {} as Storage;
    expect(tabsStorageEventAction({ key: 'other', storageArea: fake }, fake)).toBe('ignore');
    expect(tabsStorageEventAction({ key: TABS_STORE_KEY, storageArea: fake }, fake)).toBe('merge');
    // A null key means clear(): the whole origin was wiped elsewhere.
    expect(tabsStorageEventAction({ key: null, storageArea: fake }, fake)).toBe('clear');
    // A tabs key REMOVED (newValue null) is "no value", not an empty strip:
    // the listener takes the clear path instead of merging an empty list and
    // arming suppression against a base that can never match.
    expect(
      tabsStorageEventAction({ key: TABS_STORE_KEY, newValue: null, storageArea: fake }, fake),
    ).toBe('clear');
    // A real value still merges.
    expect(
      tabsStorageEventAction({ key: TABS_STORE_KEY, newValue: '[]', storageArea: fake }, fake),
    ).toBe('merge');
    // sessionStorage events must never be read as the tab strip.
    expect(tabsStorageEventAction({ key: TABS_STORE_KEY, storageArea: {} as Storage }, fake)).toBe(
      'ignore',
    );
  });
});

describe('merging on the write path (persistTabsNow)', () => {
  function storedTab(id: string, patch: Partial<FamilyTab> = {}): FamilyTab {
    const tab = makeTab(emptyChartState(), { title: `Tab ${id}` });
    const withId = { ...tab, id, workbenchId: `wb-${id}` };
    return { ...withId, ...patch };
  }

  it('keeps a clean tab created since the last write, which storage does not know yet', () => {
    // A preset just opened is clean (its baseline is itself) and absent from
    // the stored strip. The listener merge would read that as "closed
    // elsewhere" and drop it; the write path must publish it instead.
    const existing = storedTab('tab-a');
    const fresh = storedTab('tab-new');
    const merged = mergeTabsForPersist([existing, fresh], [storedTab('tab-a')]);
    expect(merged.map((tab) => tab.id)).toEqual(['tab-a', 'tab-new']);
    expect(at(merged, 1)).toBe(fresh);
  });

  it('adopts a tab another window wrote after our last persist', () => {
    const mine = storedTab('tab-a');
    const theirs = storedTab('tab-z');
    const merged = mergeTabsForPersist([mine], [storedTab('tab-a'), theirs]);
    expect(merged.map((tab) => tab.id)).toEqual(['tab-a', 'tab-z']);
    expect(at(merged, 1)).toBe(theirs);
  });

  it('keeps local order instead of the stored strip order', () => {
    const a = storedTab('tab-a');
    const b = storedTab('tab-b');
    const merged = mergeTabsForPersist([b, a], [storedTab('tab-a'), storedTab('tab-b')]);
    expect(merged.map((tab) => tab.id)).toEqual(['tab-b', 'tab-a']);
    expect(at(merged, 0)).toBe(b);
    expect(at(merged, 1)).toBe(a);
  });

  it('lets a stored save win over a clean local tab, and a dirty local tab win over storage', () => {
    const clean = storedTab('tab-a');
    const saved = { ...storedTab('tab-a'), familyId: 'fam-1' };
    expect(mergeTabsForPersist([clean], [saved])[0]).toBe(saved);
    const dirty = { ...storedTab('tab-a'), notes: 'unsaved' };
    expect(mergeTabsForPersist([dirty], [saved])[0]).toBe(dirty);
  });

  it('returns the local array itself when storage already holds it', () => {
    const local = [storedTab('tab-a'), storedTab('tab-b')];
    const persisted = local.map((tab) => ({ ...tab }));
    expect(mergeTabsForPersist(local, persisted)).toBe(local);
  });

  it('drops a clean tab that was synced but is gone from storage (closed elsewhere)', () => {
    // The write raced the storage event: without the synced set the clean
    // local-only tab would be kept and the close written back.
    const a = storedTab('tab-a');
    const closed = storedTab('tab-b');
    const merged = mergeTabsForPersist([a, closed], [storedTab('tab-a')], new Set(['tab-a', 'tab-b']));
    expect(merged.map((tab) => tab.id)).toEqual(['tab-a']);
  });

  it('keeps a dirty tab closed elsewhere in memory but holds it back from storage', () => {
    const draft = { ...storedTab('tab-b'), notes: 'unsaved edits' };
    const synced = new Set(['tab-a', 'tab-b']);
    const persisted = [storedTab('tab-a')];
    const merged = mergeTabsForPersist([storedTab('tab-a'), draft], persisted, synced);
    // Still on screen: closing this window must not destroy the only copy.
    expect(merged.map((tab) => tab.id)).toEqual(['tab-a', 'tab-b']);
    expect(at(merged, 1)).toBe(draft);
    // But not written back: that would resurrect the tab closed elsewhere.
    expect(tabsToWrite(merged, persisted, synced).map((tab) => tab.id)).toEqual(['tab-a']);
  });

  it('does not merge when storage has not moved since the last read or write', () => {
    // A preset loaded in place (or a chart just saved) is clean but not yet
    // published: the stored copy is this window's own older value. Merging it
    // back reverted the tab title and made the saved chart read dirty again.
    const base = storedTab('tab-a');
    const local = {
      ...base,
      title: 'Starter trio',
      baseline: { ...base.baseline, title: 'Starter trio' },
    };
    expect(isTabDirty(local)).toBe(false);
    // The merge alone lets the stale stored copy win...
    expect(mergeTabsForPersist([local], [base])[0]).toBe(base);
    // ...but an unchanged raw means there is nothing remote to adopt.
    expect(mergeTabsForPersistIfChanged([local], [base], false)[0]).toBe(local);
    // A changed raw still merges, so a genuine remote edit or close wins.
    expect(mergeTabsForPersistIfChanged([local], [base], true)[0]).toBe(base);
  });

  it('still holds back a draft closed elsewhere when storage has not moved', () => {
    const persisted = [storedTab('tab-a')];
    const held = { ...storedTab('tab-b'), notes: 'unsaved edits' };
    const synced = new Set(['tab-a', 'tab-b']);
    const merged = mergeTabsForPersistIfChanged(
      [...persisted, held],
      persisted,
      false,
      synced,
    );
    // Still on screen...
    expect(merged.map((tab) => tab.id)).toEqual(['tab-a', 'tab-b']);
    // ...and still not written back over the remote close.
    expect(tabsToWrite(merged, persisted, synced).map((tab) => tab.id)).toEqual(['tab-a']);
  });

  it('publishes a local-only tab created since the last sync', () => {
    const fresh = storedTab('tab-new');
    const merged = mergeTabsForPersist(
      [storedTab('tab-a'), fresh],
      [storedTab('tab-a')],
      new Set(['tab-a']),
    );
    expect(merged.map((tab) => tab.id)).toEqual(['tab-a', 'tab-new']);
    expect(at(merged, 1)).toBe(fresh);
  });

  it('does not re-adopt a tab this window closed before the persist recorded it', () => {
    // The tab is still in storage, but it was in the last-synced set and is
    // gone locally: this window closed it, so the persist must not undo that.
    const merged = mergeTabsForPersist(
      [storedTab('tab-a')],
      [storedTab('tab-a'), storedTab('tab-b')],
      new Set(['tab-a', 'tab-b']),
    );
    expect(merged.map((tab) => tab.id)).toEqual(['tab-a']);
  });

  it('leaves a stale window following the stored order, and publishes a real reorder', () => {
    const a = storedTab('tab-a');
    const b = storedTab('tab-b');
    // Local order is unchanged since the sync (a, b); another window put b
    // first deliberately, so the stale window must adopt that order.
    const stale = mergeTabsForPersist(
      [a, b],
      [storedTab('tab-b'), storedTab('tab-a')],
      new Set(['tab-a', 'tab-b']),
    );
    expect(stale.map((tab) => tab.id)).toEqual(['tab-b', 'tab-a']);
    // Here the user reordered locally (b, a) after the sync (a, b): publish
    // the local order instead of the stored one.
    const reordered = mergeTabsForPersist(
      [b, a],
      [storedTab('tab-a'), storedTab('tab-b')],
      new Set(['tab-a', 'tab-b']),
    );
    expect(reordered.map((tab) => tab.id)).toEqual(['tab-b', 'tab-a']);
    expect(reordered[0]).toBe(b);
  });

  it('adopts remote content but keeps the local sheet, selection and focused mode', () => {
    const sheet = { x: 0, y: 0, width: 500, height: 400 };
    const local = {
      ...makeTab(
        {
          ...emptyChartState(),
          persons: [person('A')],
          selectedId: 'A',
          focusedMode: 'AutosomalRecessive',
        },
        { title: 'Chart' },
      ),
      id: 'tab-a',
      workbenchId: 'wb-tab-a',
      sheet,
    };
    const remote = {
      ...makeTab(
        {
          ...emptyChartState(),
          persons: [person('A'), person('B')],
          selectedId: 'B',
          focusedMode: 'YLinked',
        },
        { title: 'Remote' },
      ),
      id: 'tab-a',
      workbenchId: 'wb-tab-a',
      sheet: null,
    };
    const adopted = at(mergeTabsForPersist([local], [remote]), 0);
    expect(adopted.title).toBe('Remote');
    expect(adopted.persons.map((entry) => entry.id)).toEqual(['A', 'B']);
    // The selected person still exists in the adopted cast: keep the choice.
    expect(adopted.selectedId).toBe('A');
    expect(adopted.focusedMode).toBe('AutosomalRecessive');
    expect(adopted.sheet).toEqual(sheet);
    // A selection naming nobody in the adopted cast is dropped in favour of
    // the incoming one (which the incoming cast does name).
    const gone = at(
      mergeTabsFromStorage(
        [local],
        [{ ...remote, persons: [person('C')], selectedId: 'C' }],
      ),
      0,
    );
    expect(gone.selectedId).toBe('C');
  });
});

describe('partial baselines from older builds (FIX-B 3)', () => {
  const person = (id: string): Person => ({
    id,
    label: id,
    sex: 'Female',
    affected: false,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
  });

  it('reloads clean when the baseline carries only persons and title', () => {
    const text = JSON.stringify([
      {
        id: 'tab-1',
        title: 'Partial',
        persons: [person('A'), person('B')],
        couples: ['A|B'],
        config: { ...DEFAULT_CONFIG, penetrance: 0.8 },
        focusedMode: 'AutosomalDominant',
        overrides: { A: { x: 1, y: 2 } },
        selectedId: 'A',
        notes: '',
        baseline: { title: 'Partial', persons: [person('A'), person('B')] },
      },
    ]);
    const read = readTabs(text);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    const loaded = at(read.tabs, 0);
    // Absent baseline fields fall back to the tab's own normalized fields,
    // so nothing reads as an edit that was never made.
    expect(loaded.baseline.couples).toEqual(['A|B']);
    expect(loaded.baseline.config).toEqual(loaded.config);
    expect(loaded.baseline.overrides).toEqual({ A: { x: 1, y: 2 } });
    expect(isTabDirty(loaded)).toBe(false);
  });

  it('still honours a present baseline, so a real edit stays dirty', () => {
    const text = JSON.stringify([
      {
        id: 'tab-1',
        title: 'Edited',
        persons: [person('A'), person('B')],
        couples: ['A|B'],
        config: { ...DEFAULT_CONFIG, penetrance: 0.8 },
        focusedMode: 'AutosomalDominant',
        overrides: {},
        selectedId: 'A',
        notes: '',
        // Present but different: the saved coupling and penetrance.
        baseline: {
          title: 'Edited',
          persons: [person('A'), person('B')],
          couples: [],
          config: { ...DEFAULT_CONFIG, penetrance: 0.5 },
          overrides: {},
        },
      },
    ]);
    const read = readTabs(text);
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    expect(at(read.tabs, 0).baseline.couples).toEqual([]);
    expect(at(read.tabs, 0).baseline.config.penetrance).toBe(0.5);
    expect(isTabDirty(at(read.tabs, 0))).toBe(true);
  });
});

describe('malformed declared markers from storage (FIX-B 4)', () => {
  it('loads with only the valid entry, in the tab and the baseline alike', () => {
    const valid = { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.01 };
    const text = JSON.stringify([
      {
        id: 'tab-1',
        title: 'Markers',
        persons: [
          {
            id: 'A',
            label: 'A',
            sex: 'Female',
            affected: true,
            obligate_carrier: false,
            deceased: false,
            mother_id: null,
            father_id: null,
          },
        ],
        couples: [],
        config: {},
        focusedMode: 'AutosomalDominant',
        overrides: {},
        selectedId: 'A',
        notes: '',
        declaredMarkers: [
          valid,
          null,
          'junk',
          {},
          { markerId: 'rs2', diseaseAllele: 'MAYBE', errorRate: 0.1 },
        ],
        baseline: {
          title: 'Markers',
          persons: [
            {
              id: 'A',
              label: 'A',
              sex: 'Female',
              affected: true,
              obligate_carrier: false,
              deceased: false,
              mother_id: null,
              father_id: null,
            },
          ],
          declaredMarkers: [valid, null, 'junk'],
        },
      },
    ]);
    const read = readTabs(text);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    const loaded = at(read.tabs, 0);
    // Malformed entries never reach collectDeclaredEvidence, which reads
    // `request.markerId` on every entry and would throw on these.
    expect(loaded.declaredMarkers).toEqual([valid]);
    expect(loaded.baseline.declaredMarkers).toEqual([valid]);
    for (const marker of loaded.declaredMarkers) {
      expect(typeof marker.markerId).toBe('string');
    }
  });

  it('keeps a stored tab clean when its baseline markers were malformed the same way', () => {
    const valid = { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.01 };
    const personA = {
      id: 'A',
      label: 'A',
      sex: 'Female',
      affected: true,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
    };
    const text = JSON.stringify([
      {
        id: 'tab-1',
        title: 'Markers',
        persons: [personA],
        couples: [],
        config: {},
        focusedMode: 'AutosomalDominant',
        overrides: {},
        selectedId: 'A',
        notes: '',
        declaredMarkers: [valid, null],
        baseline: { title: 'Markers', persons: [personA], declaredMarkers: [valid, null] },
      },
    ]);
    const read = readTabs(text);
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    expect(isTabDirty(at(read.tabs, 0))).toBe(false);
  });
});

describe('generation upper bound in stored tabs (FIX-B 1)', () => {
  it('caps a stored 1e9 generation at the tab entry count', () => {
    const text = JSON.stringify([
      {
        id: 'tab-1',
        title: 'Hostile generation',
        persons: [
          {
            id: 'A',
            label: 'A',
            sex: 'Male',
            affected: false,
            obligate_carrier: false,
            deceased: false,
            generation: 1_000_000_000,
          },
        ],
        couples: [],
        config: {},
        focusedMode: 'AutosomalDominant',
        overrides: {},
        selectedId: 'A',
        notes: '',
      },
    ]);
    const read = readTabs(text);
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    expect(at(at(read.tabs, 0).persons, 0).generation).toBe(1);
  });
});

describe('person-count cap on stored tabs (FIX-B 2)', () => {
  const crowd = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `p${index}`,
      label: `p${index}`,
      sex: 'Unknown',
      affected: false,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
    }));

  it('treats an over-cap stored tab as unreadable, keeping its neighbours', () => {
    const text = JSON.stringify([
      { id: 'ok', title: 'Kept', persons: crowd(1), couples: [], config: {}, overrides: {} },
      { id: 'huge', title: 'Huge', persons: crowd(MAX_STORED_PERSONS + 1), couples: [], config: {}, overrides: {} },
      { id: 'also-ok', title: 'Also kept', persons: crowd(1), couples: [], config: {}, overrides: {} },
    ]);
    const read = readTabs(text);
    expect(read).toMatchObject({ status: 'ok', tooMany: true });
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    expect(read.tabs.map((tab) => tab.id)).toEqual(['ok', 'also-ok']);
    expect(bootTabs(read)).toMatchObject({ tooMany: true });
    expect(bootTabs(read).tabs.map((tab) => tab.id)).toEqual(['ok', 'also-ok']);
  });

  it('loads a tab exactly at the cap', () => {
    const text = JSON.stringify([
      { id: 'full', title: 'Full', persons: crowd(MAX_STORED_PERSONS), couples: [], config: {}, overrides: {} },
    ]);
    const read = readTabs(text);
    expect(read).toMatchObject({ status: 'ok', tooMany: false });
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    expect(at(read.tabs, 0).persons).toHaveLength(MAX_STORED_PERSONS);
  });
});

describe('hostile stored tab shapes never throw out of readTabs (FINAL-FIX-STORAGE 2)', () => {
  const personA = {
    id: 'A',
    label: 'A',
    sex: 'Female',
    affected: true,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
  };
  const baseTab = (patch: Record<string, unknown> = {}) => ({
    id: 'tab-1',
    title: 'Hostile',
    persons: [personA],
    couples: [],
    config: {},
    focusedMode: 'AutosomalDominant',
    overrides: {},
    selectedId: null,
    notes: '',
    ...patch,
  });

  it('treats a non-object baseline as absent and loads the tab sanitized', () => {
    for (const baseline of ['junk', null, 42, [], true]) {
      const text = JSON.stringify([baseTab({ baseline })]);
      let read: ReturnType<typeof readTabs> | undefined;
      expect(() => {
        read = readTabs(text);
      }).not.toThrow();
      expect(read?.status).toBe('ok');
      if (read?.status !== 'ok') throw new Error('expected readable tabs');
      expect(read.tabs).toHaveLength(1);
      expect(at(read.tabs, 0).baseline.persons.map((p) => p.id)).toEqual(['A']);
      // Wrong-type baseline falls back to the tab's own fields: still clean.
      expect(isTabDirty(at(read.tabs, 0))).toBe(false);
    }
  });

  it('treats wrong-typed present baseline fields as absent', () => {
    const personB = { ...personA, id: 'B', label: 'B' };
    const valid = { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.01 };
    const text = JSON.stringify([
      baseTab({
        persons: [personA, personB],
        couples: ['A|B'],
        config: { penetrance: 0.8 },
        overrides: { A: { x: 1, y: 2 } },
        declaredMarkers: [valid],
        baseline: {
          title: 'Hostile',
          persons: [personA, personB],
          couples: 'x',
          config: 42,
          overrides: [1],
          declaredMarkers: { a: 1 },
        },
      }),
    ]);
    let read: ReturnType<typeof readTabs> | undefined;
    expect(() => {
      read = readTabs(text);
    }).not.toThrow();
    expect(read?.status).toBe('ok');
    if (read?.status !== 'ok') throw new Error('expected readable tabs');
    const loaded = at(read.tabs, 0);
    expect(loaded.baseline.couples).toEqual(loaded.couples);
    expect(loaded.baseline.config).toEqual(loaded.config);
    expect(loaded.baseline.overrides).toEqual(loaded.overrides);
    expect(loaded.baseline.declaredMarkers).toEqual(loaded.declaredMarkers);
    expect(isTabDirty(loaded)).toBe(false);
  });

  it('drops hostile declared-marker entries without throwing (incl. junk haplotype)', () => {
    const valid = { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.01 };
    const hostile = [
      valid,
      { markerId: 'rs2', diseaseAllele: 'ALT', errorRate: 0.01, haplotype: 'junk' },
      { markerId: 'rs3', diseaseAllele: 'ALT', errorRate: 0.01, haplotype: { members: 'junk' } },
      {
        markerId: 'rs4',
        diseaseAllele: 'ALT',
        errorRate: 0.01,
        haplotype: { members: [null, 'junk', 42, { markerId: 'm1', diseaseAllele: 'REF' }] },
      },
      null,
      'junk',
      42,
      [],
    ];
    const text = JSON.stringify([
      baseTab({
        declaredMarkers: hostile,
        baseline: { title: 'Hostile', persons: [personA], declaredMarkers: hostile },
      }),
    ]);
    let read: ReturnType<typeof readTabs> | undefined;
    expect(() => {
      read = readTabs(text);
    }).not.toThrow();
    expect(read?.status).toBe('ok');
    if (read?.status !== 'ok') throw new Error('expected readable tabs');
    const loaded = at(read.tabs, 0);
    expect(loaded.declaredMarkers.map((marker) => marker.markerId)).toEqual([
      'rs1',
      'rs2',
      'rs3',
      'rs4',
    ]);
    expect(at(loaded.declaredMarkers, 1).haplotype).toBeUndefined();
    expect(
      at(loaded.declaredMarkers, 3).haplotype?.members.map((member) => member.markerId),
    ).toEqual([
      'm1',
    ]);
    expect(isTabDirty(loaded)).toBe(false);
  });

  it('keeps neighbours loading when one tab is hostile, and never throws', () => {
    const text = JSON.stringify([
      baseTab({ id: 'bad', baseline: 'junk', declaredMarkers: [{ haplotype: 'junk' }] }),
      baseTab({ id: 'good', title: 'Good' }),
    ]);
    let read: ReturnType<typeof readTabs> | undefined;
    expect(() => {
      read = readTabs(text);
    }).not.toThrow();
    expect(read?.status).toBe('ok');
    if (read?.status !== 'ok') throw new Error('expected readable tabs');
    expect(read.tabs.map((tab) => tab.id)).toEqual(['bad', 'good']);
  });
});

describe('a lossy but readable tab store is protected (dropped)', () => {
  const tabOf = (id: string, patch: Record<string, unknown> = {}) => ({
    id,
    title: id,
    persons: [person('A')],
    couples: [],
    config: {},
    focusedMode: 'AutosomalDominant',
    overrides: {},
    selectedId: null,
    notes: '',
    ...patch,
  });

  it('loads the healthy neighbour when one cast is not an array, and protects the store', () => {
    const read = readTabs(JSON.stringify([tabOf('bad', { persons: 'not-an-array' }), tabOf('good')]));
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    expect(read.tabs.map((tab) => tab.id)).toEqual(['good']);
    expect(read.tooMany).toBe(false);
    // The bad entry is still in storage: a write of the survivor list would
    // erase it silently, so the read reports it and the caller protects.
    expect(read.dropped).toBe(true);
    expect(bootTabs(read)).toMatchObject({ tooMany: true });
  });

  it('drops a tab whose BASELINE cast is over the person cap, keeping neighbours', () => {
    const crowd = Array.from({ length: MAX_STORED_PERSONS + 1 }, (_, index) => person(`p${index}`));
    const read = readTabs(
      JSON.stringify([tabOf('huge', { baseline: { title: 'huge', persons: crowd } }), tabOf('good')]),
    );
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    expect(read.tabs.map((tab) => tab.id)).toEqual(['good']);
    expect(read.tooMany).toBe(true);
    expect(read.dropped).toBe(true);
  });

  it('keeps the first copy of a duplicated tab id', () => {
    const read = readTabs(
      JSON.stringify([
        tabOf('tab-1', { title: 'First', notes: '<p>first</p>' }),
        tabOf('tab-1', { title: 'Second', notes: '<p>second</p>' }),
      ]),
    );
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected readable tabs');
    // One tab, so a later patch or close cannot act on two copies; first wins
    // like `readFamilyStore`.
    expect(read.tabs.map((tab) => tab.title)).toEqual(['First']);
    expect(at(read.tabs, 0).notes).toBe('<p>first</p>');
    // A redundant duplicate is not a lost chart, so it does not protect.
    expect(read.dropped).toBe(false);
  });
});

describe('the cached re-read on the persist path', () => {
  it('reuses the parsed strip only while storage holds the exact raw value', () => {
    const storage = memoryStorage();
    const tab = makeTab(emptyChartState(), { title: 'One' });
    persistTabs([tab], storage);
    const raw = storage.getItem(TABS_STORE_KEY) as string;
    const once = readTabsCached(raw, null);
    expect(once.read.status).toBe('ok');
    expect(once.cache).not.toBeNull();
    // Same raw: the cached read is reused, no second parse.
    const twice = readTabsCached(raw, once.cache);
    expect(twice.read).toBe(once.read);
    expect(twice.cache).toBe(once.cache);
    // Different raw: a real read, and a protected result is never cached.
    const bad = readTabsCached('{not json', once.cache);
    expect(bad.read).toEqual({ status: 'unreadable' });
    expect(bad.cache).toBeNull();
  });
});

describe('the chart signature cache', () => {
  it('does not change results after an immutable update', () => {
    const base = { ...emptyChartState(), persons: [person('A')] };
    const first = chartSignature(base);
    expect(chartSignature(base)).toBe(first);
    const updated = { ...base, persons: [person('B')] };
    expect(chartSignature(updated)).not.toBe(first);
    expect(chartSignature(base)).toBe(first);
    // Dirty checks through the cache still see a real edit.
    const tab = makeTab(base, { title: 'Chart' });
    expect(isTabDirty(tab)).toBe(false);
    expect(isTabDirty({ ...tab, persons: [person('B')] })).toBe(true);
  });
});

function person(id: string): Person {
  return {
    id,
    label: id,
    sex: 'Female',
    affected: false,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
  };
}
