/**
 * The saved-chart library: what survives a round-trip through storage.
 *
 * The store is normalised on read, because it is user data from an older build
 * (or a hand-edited localStorage entry). These tests pin the parts the app
 * relies on: invalid records are dropped, `null` stays "not recorded", and a
 * family keeps its people, couples and solver settings.
 */
import { at } from './at';
import { describe, expect, it } from 'vitest';
import {
  FAMILY_STORE_KEY,
  MAX_STORED_PERSONS,
  TOMBSTONE_TTL_MS,
  bootFamilyStore,
  createFamily,
  createHolderCache,
  deleteFamilyFromStore,
  familyStorageEventAction,
  emptyFamilyStore,
  mergeFamilyStores,
  mergeSavedFamily,
  normalizeConfig,
  normalizeDeclaredMarkers,
  normalizePersons,
  persistFamilyStore,
  pruneDeleted,
  readFamilyHolders,
  readFamilyStore,
  readFamilyStoreFrom,
  restoredFamilyId,
  uniqueFamilyName,
  type FamilyStore,
  type SavedFamily,
} from './families';
import { parsePedigreeFile, toPedigreeFile } from './export';
import { DEFAULT_CONFIG, type Person } from '../types/genetics';

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  } as unknown as Storage;
}

function person(id: string, patch: Partial<Person> = {}): Person {
  return {
    id,
    label: id,
    sex: 'Female',
    affected: false,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    ...patch,
  };
}

describe('family records', () => {
  it('creates a complete record with defaults and normalised inputs', () => {
    const family = createFamily({
      name: '  My family  ',
      persons: [
        person('A', { affected: null, generation: 2.4 }),
        person('B', { sex: 'Unknown' }),
        person('A'),
        { ...person('C'), id: '' },
      ],
      couples: ['A|B', 'B|A', 'A|missing', 'A|A', 'A|B|C'],
      config: { ...DEFAULT_CONFIG, penetrance: 3, allele_freq_q: -1 },
      overrides: { A: { x: 1, y: 2 }, B: { x: Number.NaN, y: 0 }, ghost: { x: 1, y: 1 } },
      declaredMarkers: [
        { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 4 },
        { markerId: 'rs1', diseaseAllele: 'REF', errorRate: 0.1 },
        { markerId: '', diseaseAllele: 'ALT', errorRate: 0.1 },
      ],
    });

    expect(family.name).toBe('My family');
    // Duplicate and empty ids are dropped; "not recorded" stays null.
    expect(family.persons.map((p) => p.id)).toEqual(['A', 'B']);
    expect(at(family.persons, 0).affected).toBeNull();
    expect(at(family.persons, 0).generation).toBe(2);
    // Couples are de-duplicated, ordered and checked against the people.
    expect(family.couples).toEqual(['A|B']);
    expect(family.config.penetrance).toBe(1);
    expect(family.config.allele_freq_q).toBe(0);
    expect(family.overrides).toEqual({ A: { x: 1, y: 2 } });
    // The first declaration of a marker wins.
    expect(family.declaredMarkers).toHaveLength(1);
    expect(family.declaredMarkers[0]).toMatchObject({ markerId: 'rs1', errorRate: 0.5 });
  });

  it('makes a saved name unique without losing the original', () => {
    const families = [
      { name: 'Taylor' } as SavedFamily,
      { name: 'Taylor 2' } as SavedFamily,
    ];
    expect(uniqueFamilyName('Taylor', families)).toBe('Taylor 3');
    expect(uniqueFamilyName('Other', families)).toBe('Other');
    expect(uniqueFamilyName('   ', [])).toBe('Untitled family');
  });

  it('restores a family id from history only while the family exists', () => {
    const families = [{ id: 'fam-1' }];
    expect(restoredFamilyId('fam-1', families)).toBe('fam-1');
    // Undo after the saved chart was deleted must not claim it is saved.
    expect(restoredFamilyId('fam-gone', families)).toBeNull();
    expect(restoredFamilyId(null, families)).toBeNull();
  });
});

describe('reading the store', () => {
  it('has nothing without storage', () => {
    const r = readFamilyStoreFrom(null);
    expect(r.status === 'ok' ? r.store : emptyFamilyStore()).toEqual({ version: 1, families: [], activeId: null });
  });

  it('survives unreadable, wrong-version and non-array data', () => {
    const r1 = readFamilyStoreFrom(memoryStorage({ [FAMILY_STORE_KEY]: '{oops' }));
    expect((r1.status === 'ok' ? r1.store : emptyFamilyStore()).families).toEqual([]);
    const r2 = readFamilyStoreFrom(memoryStorage({ [FAMILY_STORE_KEY]: JSON.stringify({ version: 2 }) }));
    expect((r2.status === 'ok' ? r2.store : emptyFamilyStore()).families).toEqual([]);
    const r3 = readFamilyStoreFrom(
      memoryStorage({ [FAMILY_STORE_KEY]: JSON.stringify({ version: 1, families: 'x' }) }),
    );
    expect((r3.status === 'ok' ? r3.store : emptyFamilyStore()).families).toEqual([]);
  });

  it('treats a saved note as untrusted HTML', () => {
    const r = readFamilyStoreFrom(
      memoryStorage({
        [FAMILY_STORE_KEY]: JSON.stringify({
          version: 1,
          families: [
            {
              id: 'x',
              name: 'Note',
              persons: [],
              notes: '<p>kept</p><script>alert(1)</script><span style="background:url(javascript:x)">s</span>',
            },
          ],
          activeId: 'x',
        }),
      }),
    );
    const store = r.status === 'ok' ? r.store : emptyFamilyStore();
    expect(at(store.families, 0).notes).toBe('<p>kept</p><span>s</span>');
  });

  it('drops invalid records and duplicate ids, and repairs what it can', () => {
    const r = readFamilyStoreFrom(
      memoryStorage({
        [FAMILY_STORE_KEY]: JSON.stringify({
          version: 1,
          families: [
            { id: 'ok', name: 'Kept', persons: [person('A')], config: { penetrance: 9 } },
            { id: 'ok', name: 'Duplicate id', persons: [] },
            { id: 'bad', name: '', persons: [] },
            { name: 'No id', persons: [] },
            { id: 'bad-persons', name: 'Bad people', persons: 'nope' },
          ],
          activeId: 'missing',
        }),
      }),
    );
    const store = r.status === 'ok' ? r.store : emptyFamilyStore();
    expect(store.families.map((family) => family.id)).toEqual(['ok']);
    expect(at(store.families, 0).config.penetrance).toBe(1);
    // A dangling active id falls back to the first family, not to nothing.
    expect(store.activeId).toBe('ok');
  });

  it('flags a readable entry it had to drop, so no write merges over it', () => {
    // A stored family missing its name is refused by normalizeFamily but is
    // still in storage: booting it as an empty library and writing back would
    // erase it.
    const read = readFamilyStoreFrom(
      memoryStorage({
        [FAMILY_STORE_KEY]: JSON.stringify({
          version: 1,
          families: [
            { id: 'nameless', persons: [] },
            { id: 'ok', name: 'Kept', persons: [] },
          ],
        }),
      }),
    );
    expect(read).toMatchObject({ status: 'ok', dropped: true });
    const boot = bootFamilyStore(read);
    expect(boot.tooMany).toBe(true);
    expect(boot.store.families.map((family) => family.id)).toEqual(['ok']);
  });
});

describe('telling absent storage from unreadable storage', () => {
  it('reads a missing store as absent, not unreadable', () => {
    expect(readFamilyStore(null)).toEqual({ status: 'absent' });
    expect(readFamilyStore('')).toEqual({ status: 'absent' });
    expect(readFamilyStoreFrom(memoryStorage())).toEqual({ status: 'absent' });
  });

  it('reads corrupt JSON, a foreign shape and a future version as unreadable', () => {
    expect(readFamilyStore('{oops')).toEqual({ status: 'unreadable' });
    expect(readFamilyStore('null')).toEqual({ status: 'unreadable' });
    expect(readFamilyStore(JSON.stringify({ version: 2, families: [] }))).toEqual({
      status: 'unreadable',
    });
    expect(readFamilyStore(JSON.stringify({ version: 1, families: 'x' }))).toEqual({
      status: 'unreadable',
    });
  });

  it('reads a valid store as ok, and a refused read as unreadable', () => {
    const family = createFamily({ name: 'Kept', persons: [person('A')] });
    const storage = memoryStorage();
    persistFamilyStore({ version: 1, families: [family], activeId: family.id }, storage);
    const read = readFamilyStoreFrom(storage);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('expected a readable store');
    expect(read.store.families.map((item) => item.id)).toEqual([family.id]);
    // A browser that refuses the read must not look like an empty library:
    // the next write would then overwrite data it never saw.
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
    } as unknown as Storage;
    expect(readFamilyStoreFrom(blocked)).toEqual({ status: 'unreadable' });
  });

  it('boots unreadable storage as an empty library that must not be written', () => {
    expect(bootFamilyStore({ status: 'unreadable' })).toEqual({
      store: { version: 1, families: [], activeId: null },
      unreadable: true,
      tooMany: false,
    });
    expect(bootFamilyStore({ status: 'absent' })).toEqual({
      store: { version: 1, families: [], activeId: null },
      unreadable: false,
      tooMany: false,
    });
    const store: FamilyStore = { version: 1, families: [], activeId: null };
    expect(bootFamilyStore({ status: 'ok', store, tooMany: false, dropped: false })).toEqual({
      store,
      unreadable: false,
      tooMany: false,
    });
  });
});

describe('writing the store', () => {
  it('round-trips through storage', () => {
    const storage = memoryStorage();
    const family = createFamily({ name: 'Round trip', persons: [person('A')] });
    expect(persistFamilyStore({ version: 1, families: [family], activeId: family.id }, storage)).toBe(
      true,
    );
    const r = readFamilyStoreFrom(storage);
    const reloaded = r.status === 'ok' ? r.store : emptyFamilyStore();
    expect(reloaded.families[0]).toMatchObject({ id: family.id, name: 'Round trip' });
    expect(reloaded.activeId).toBe(family.id);
  });

  it('keeps twin links through a save and load', () => {
    const storage = memoryStorage();
    const family = createFamily({
      name: 'Twins',
      persons: [
        person('A', { twin: { id: 'B', zygosity: 'MZ' } }),
        person('B', { twin: { id: 'A', zygosity: 'MZ' } }),
        // A stored half-link (an id with no zygosity) is read as DZ, the way
        // the solver already read it.
        person('C', { twin: { id: 'D', zygosity: 'DZ' } }),
      ],
    });
    persistFamilyStore({ version: 1, families: [family], activeId: family.id }, storage);
    const r = readFamilyStoreFrom(storage);
    const reloaded = at((r.status === 'ok' ? r.store : emptyFamilyStore()).families, 0);
    expect(at(reloaded.persons, 0)).toMatchObject({ twin: { id: 'B', zygosity: 'MZ' } });
    expect(at(reloaded.persons, 1)).toMatchObject({ twin: { id: 'A', zygosity: 'MZ' } });
    expect(at(reloaded.persons, 2)).toMatchObject({ twin: { id: 'D', zygosity: 'DZ' } });
  });
});

describe('merging two windows’ libraries', () => {
  const family = (id: string, updatedAt: number, name = id): SavedFamily => {
    const created = createFamily({ name, persons: [person('A')] });
    return { ...created, id, createdAt: updatedAt, updatedAt };
  };
  const store = (
    families: SavedFamily[],
    deleted?: Record<string, number>,
    activeId: string | null = null,
  ): FamilyStore => ({
    version: 1,
    families,
    activeId,
    ...(deleted ? { deleted } : {}),
  });

  it('keeps the newer copy of a family instead of the stale array', () => {
    // Window A and B both start with F1; B renames and saves it.
    const memory = store([family('f1', 100, 'old name')]);
    const persisted = store([family('f1', 200, 'new name')]);
    const merged = mergeFamilyStores(memory, persisted);
    expect(merged.families.map((entry) => entry.name)).toEqual(['new name']);
    // A family only B knows is not erased by A's stale array.
    const bOnly = mergeFamilyStores(memory, store([family('f1', 100), family('f2', 150)]));
    expect(bOnly.families.map((entry) => entry.id)).toEqual(['f1', 'f2']);
  });

  it('honours a deletion over a stale copy, but a later edit revives it', () => {
    const memory = store([family('f1', 100)]);
    const deleted = store([], { f1: 150 });
    expect(mergeFamilyStores(memory, deleted).families).toEqual([]);
    // A rename after the deletion is newer and wins, as last-writer-wins.
    const renamed = store([family('f1', 200, 'renamed')]);
    expect(mergeFamilyStores(memory, mergeFamilyStores(renamed, deleted)).families).toHaveLength(1);
  });

  it('is idempotent and returns the same object when nothing changed', () => {
    const memory = store([family('f1', 100), family('f2', 100)]);
    const persisted = store([family('f1', 100), family('f3', 100)]);
    const once = mergeFamilyStores(memory, persisted);
    expect(mergeFamilyStores(once, persisted)).toBe(once);
    expect(once.families.map((entry) => entry.id)).toEqual(['f1', 'f2', 'f3']);
  });

  it('reads back a tombstone from storage and drops the family', () => {
    const storage = memoryStorage();
    const f = family('f1', 100);
    persistFamilyStore(store([f], { f1: 150 }, 'f1'), storage);
    const r = readFamilyStoreFrom(storage);
    const back = r.status === 'ok' ? r.store : emptyFamilyStore();
    expect(back.deleted).toEqual({ f1: 150 });
    expect(mergeFamilyStores(store([f]), back).families).toEqual([]);
    // Deleting again keeps the newest tombstone.
    expect(deleteFamilyFromStore(back, 'f1', 200).deleted).toEqual({ f1: 200 });
  });

  it('does not boot a family its tombstone still suppresses', () => {
    const live = family('live', 200);
    const dead = family('dead', 100);
    const tied = family('tied', 300);
    const r = readFamilyStore(
      JSON.stringify({
        version: 1,
        families: [dead, live, tied],
        // Equal timestamps: the tombstone wins, as in the merge.
        deleted: { dead: 150, tied: 300 },
        activeId: 'dead',
      }),
    );
    const parsed = r.status === 'ok' ? r.store : emptyFamilyStore();
    expect(parsed.families.map((entry) => entry.id)).toEqual(['live']);
    // The dead active chart falls back instead of staying active.
    expect(parsed.activeId).toBe('live');
    // The tombstones stay in the store, so a stale window still cannot
    // resurrect the families on merge.
    expect(parsed.deleted).toEqual({ dead: 150, tied: 300 });
    // A deleted chart is deliberate, not unreadable: no banner.
    expect(r.status === 'ok' && r.dropped).toBe(false);
  });

  it('ignores malformed tombstones, keeps a valid active id, and keeps __proto__', () => {
    // Built as JSON: an object literal with __proto__ sets the prototype
    // instead of creating a key, so the old test never reached the parser.
    const r = readFamilyStore(
      '{"version":1,"families":[{"id":"ok","name":"Kept","persons":[]}],"activeId":"ok",' +
        '"deleted":{"ok":"yesterday","bad":null,"__proto__":3}}',
    );
    const parsed = r.status === 'ok' ? r.store : emptyFamilyStore();
    // The null-prototype target makes __proto__ an ordinary own key, so a
    // family with that id keeps its tombstone across a reload.
    expect(Object.getPrototypeOf(parsed.deleted)).toBeNull();
    expect(Object.hasOwn(parsed.deleted ?? {}, '__proto__')).toBe(true);
    expect(Object.hasOwn(parsed.deleted ?? {}, 'ok')).toBe(false);
    expect(Object.hasOwn(parsed.deleted ?? {}, 'bad')).toBe(false);
    expect(parsed.activeId).toBe('ok');
  });

  it('suppresses a family whose id is __proto__ across read and merge', () => {
    const protoFamily = family('__proto__', 100);
    const r = readFamilyStore(
      JSON.stringify({
        version: 1,
        families: [protoFamily],
        activeId: '__proto__',
        deleted: { ['__proto__']: 150 },
      }),
    );
    const parsed = r.status === 'ok' ? r.store : emptyFamilyStore();
    expect(Object.keys(parsed.deleted ?? {})).toEqual(['__proto__']);
    // A stale window still holding the family cannot resurrect it on merge.
    expect(mergeFamilyStores(store([protoFamily]), parsed).families).toEqual([]);
    // And a deliberate save revives it past the tombstone.
    const saved = mergeSavedFamily(store([protoFamily]), parsed, protoFamily);
    expect(saved.family?.id).toBe('__proto__');
    expect(saved.family?.updatedAt).toBe(151);
  });

  it('does not mistake Object.prototype for a tombstone on a plain deleted map', () => {
    // Older builds wrote a plain object. A missing id like "__proto__" would
    // read as Object.prototype through `?.[]`; only an own key is a
    // tombstone, so the save survives.
    const protoFamily = family('__proto__', 100);
    const plainDeleted = { other: 150 } as Record<string, number>;
    const saved = mergeSavedFamily(
      store([protoFamily]),
      store([], plainDeleted),
      protoFamily,
    );
    expect(saved.family?.id).toBe('__proto__');
    expect(saved.family?.updatedAt).toBe(100);
  });

  it('keeps a person whose id is __proto__', () => {
    const storage = memoryStorage({
      [FAMILY_STORE_KEY]:
        '{"version":1,"families":[{"id":"f1","name":"Proto","persons":[{"id":"__proto__","label":"P"}],' +
        '"overrides":{"__proto__":{"x":3,"y":4}}}],"activeId":"f1"}',
    });
    const r = readFamilyStoreFrom(storage);
    const family = at((r.status === 'ok' ? r.store : emptyFamilyStore()).families, 0);
    expect(family.persons.map((p) => p.id)).toEqual(['__proto__']);
    // A plain object would have set its prototype and lost the entry.
    expect(Object.keys(family.overrides)).toEqual(['__proto__']);
    expect(family.overrides['__proto__']).toEqual({ x: 3, y: 4 });
  });

  it('does not lease a family its tombstone still suppresses', () => {
    const storage = memoryStorage({
      [FAMILY_STORE_KEY]: JSON.stringify({
        version: 1,
        families: [
          { id: 'live', name: 'Live', workbenchId: 'wb-live', updatedAt: 200 },
          { id: 'dead', name: 'Dead', workbenchId: 'wb-dead', updatedAt: 100 },
          // Equal timestamps: the tombstone wins, as in the merge.
          { id: 'tied', name: 'Tied', workbenchId: 'wb-tied', updatedAt: 300 },
        ],
        deleted: { dead: 150, tied: 300 },
      }),
    });
    expect(readFamilyHolders(storage).map((family) => family.id)).toEqual(['live']);
  });

  it('dates a legacy holder by createdAt, as the loader does', () => {
    const storage = memoryStorage({
      [FAMILY_STORE_KEY]: JSON.stringify({
        version: 1,
        families: [
          // No updatedAt: its createdAt is the last edit.
          { id: 'legacy', name: 'Legacy', workbenchId: 'wb-legacy', createdAt: 200 },
          // No timestamps at all: the loader dates it now, so only a tombstone
          // from the future could suppress it.
          { id: 'ancient', name: 'Ancient', workbenchId: 'wb-ancient' },
          // A tombstone after createdAt still wins.
          { id: 'dead', name: 'Dead', workbenchId: 'wb-dead', createdAt: 100 },
        ],
        deleted: { legacy: 100, ancient: 1, dead: 150 },
      }),
    });
    expect(readFamilyHolders(storage).map((family) => family.id)).toEqual(['legacy', 'ancient']);
  });

  it('ages tombstones out on the write path', () => {
    const now = 2_000_000_000_000;
    const store: FamilyStore = {
      version: 1,
      families: [],
      activeId: null,
      deleted: { fresh: now - 1000, old: now - TOMBSTONE_TTL_MS - 1 },
    };
    expect(pruneDeleted(store, now).deleted).toEqual({ fresh: now - 1000 });
    // Nothing old enough: the same store comes back.
    expect(pruneDeleted(store, now - TOMBSTONE_TTL_MS + 2000)).toBe(store);
    // The last tombstone gone leaves no empty map.
    const last: FamilyStore = { version: 1, families: [], activeId: null, deleted: { old: 1 } };
    expect(pruneDeleted(last, now).deleted).toBeUndefined();
  });

  it('reads only the holder fields the lease renewal needs', () => {
    const storage = memoryStorage({
      [FAMILY_STORE_KEY]: JSON.stringify({
        version: 1,
        families: [
          { id: 'f1', name: 'One', workbenchId: 'wb-1', notes: '<p>not read</p>' },
          { id: 'f2', name: 'Two' },
          { name: 'no id' },
          null,
        ],
        activeId: 'f1',
      }),
    });
    expect(readFamilyHolders(storage)).toEqual([
      { id: 'f1', name: 'One', workbenchId: 'wb-1' },
      { id: 'f2', name: 'Two', workbenchId: '' },
    ]);
    expect(readFamilyHolders(memoryStorage({ [FAMILY_STORE_KEY]: '{oops' }))).toEqual([]);
  });
});

describe('generation upper bound (FIX-B 1)', () => {
  it('caps a stored generation at the entry count and keeps a non-finite one null', () => {
    const persons = normalizePersons([
      person('A', { generation: 1_000_000_000 }),
      person('B', { generation: Number.POSITIVE_INFINITY }),
      person('C', { generation: 2 }),
      person('D', { generation: -1 }),
      person('E', { generation: 2.6 }),
    ]);
    // The array being normalized has 5 entries, so the importer rule
    // ([0, count]) is the storage reader's rule too.
    expect(at(persons, 0).generation).toBe(5);
    expect(at(persons, 1).generation).toBeNull();
    expect(at(persons, 2).generation).toBe(2);
    expect(at(persons, 3).generation).toBe(0);
    expect(at(persons, 4).generation).toBe(3);
  });

  it('round-trips export -> import for a chart whose stored generation was hostile', () => {
    const persons = normalizePersons([
      person('A', { generation: 1_000_000_000 }),
      person('B', { generation: 0 }),
    ]);
    // Before the cap this export carried 1e9 and the importer refused the
    // app's own file back ("must be ... between 0 and 2").
    const file = toPedigreeFile(persons, DEFAULT_CONFIG);
    const parsed = parsePedigreeFile(JSON.stringify(file));
    expect(at(parsed.persons, 0).generation).toBe(2);
    expect(at(parsed.persons, 1).generation).toBe(0);
  });

  it('caps generation at the kept count, not the raw entry count (invalid entries dropped)', () => {
    // The null entry is dropped, so 1 person is kept from 2 raw entries: the
    // importer caps at the exported cast length (1), and a generation of 3
    // capped at the raw count (2) would export and be refused on reimport.
    const persons = normalizePersons([null, person('A', { generation: 3 })]);
    expect(persons).toHaveLength(1);
    expect(at(persons, 0).generation).toBeLessThanOrEqual(1);
    // Export -> import round-trips instead of being refused by the importer.
    const file = toPedigreeFile(persons, DEFAULT_CONFIG);
    const parsed = parsePedigreeFile(JSON.stringify(file));
    expect(parsed.persons).toHaveLength(1);
    expect(at(parsed.persons, 0).generation).toBeLessThanOrEqual(1);
  });

  it('caps generation at the kept count when duplicate ids are dropped', () => {
    // The second A is a duplicate and is dropped: 2 people kept from 3 raw
    // entries, so A's generation caps at 2, not at the raw count of 3.
    const persons = normalizePersons([
      person('A', { generation: 3 }),
      person('A', { generation: 3 }),
      person('B', { generation: 0 }),
    ]);
    expect(persons.map((p) => p.id)).toEqual(['A', 'B']);
    expect(at(persons, 0).generation).toBeLessThanOrEqual(2);
    const file = toPedigreeFile(persons, DEFAULT_CONFIG);
    const parsed = parsePedigreeFile(JSON.stringify(file));
    expect(at(parsed.persons, 0).generation).toBeLessThanOrEqual(2);
  });
});

describe('person-count cap on stored charts (FIX-B 2)', () => {
  const crowd = (count: number) =>
    Array.from({ length: count }, (_, index) => person(`p${index}`));

  it('treats an over-cap stored family as unreadable, keeping its neighbours', () => {
    const read = readFamilyStore(
      JSON.stringify({
        version: 1,
        families: [
          { id: 'ok', name: 'Kept', persons: [person('A')] },
          { id: 'huge', name: 'Huge', persons: crowd(MAX_STORED_PERSONS + 1) },
          { id: 'also-ok', name: 'Also kept', persons: [person('B')] },
        ],
        activeId: 'ok',
      }),
    );
    expect(read).toMatchObject({ status: 'ok', tooMany: true });
    if (read.status !== 'ok') throw new Error('expected a readable store');
    // The over-cap chart is not booted (a 50,000-node render) and not
    // truncated: it is unreadable, so the banner machinery covers it.
    expect(read.store.families.map((family) => family.id)).toEqual(['ok', 'also-ok']);
  });

  it('loads a chart exactly at the cap', () => {
    const read = readFamilyStore(
      JSON.stringify({
        version: 1,
        families: [{ id: 'full', name: 'Full', persons: crowd(MAX_STORED_PERSONS) }],
        activeId: 'full',
      }),
    );
    expect(read).toMatchObject({ status: 'ok', tooMany: false });
    if (read.status !== 'ok') throw new Error('expected a readable store');
    expect(at(read.store.families, 0).persons).toHaveLength(MAX_STORED_PERSONS);
  });

  it('surfaces tooMany through the boot result', () => {
    const read = readFamilyStore(
      JSON.stringify({
        version: 1,
        families: [{ id: 'huge', name: 'Huge', persons: crowd(MAX_STORED_PERSONS + 1) }],
        activeId: 'huge',
      }),
    );
    expect(bootFamilyStore(read)).toMatchObject({ unreadable: false, tooMany: true });
    expect(bootFamilyStore({ status: 'absent' })).toMatchObject({ tooMany: false });
    expect(bootFamilyStore({ status: 'unreadable' })).toMatchObject({ tooMany: false });
  });
});

describe('declared markers from storage (FIX-B 4 reader)', () => {
  it('normalises haplotype members like a declaration: trimmed, non-empty, unique', () => {
    const kept = normalizeDeclaredMarkers([
      {
        markerId: 'haplotype:rs1,rs2',
        diseaseAllele: 'ALT',
        haplotype: {
          members: [
            { markerId: ' rs1 ', diseaseAllele: 'ALT' },
            // A duplicate after trimming keeps the first declaration.
            { markerId: 'rs1', diseaseAllele: 'REF', errorRate: 0.2 },
            // Naming no marker would be queried as '' and sink the group.
            { markerId: '', diseaseAllele: 'ALT' },
            { markerId: '   ', diseaseAllele: 'ALT' },
            { markerId: 'rs2', diseaseAllele: 'REF' },
          ],
        },
      },
    ]);
    expect(at(kept, 0).haplotype?.members).toEqual([
      { markerId: 'rs1', diseaseAllele: 'ALT' },
      { markerId: 'rs2', diseaseAllele: 'REF' },
    ]);
  });

  it('keeps only well-formed declarations', () => {
    const kept = normalizeDeclaredMarkers([
      { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.01 },
      null,
      'junk',
      {},
      { markerId: 'rs2', diseaseAllele: 'MAYBE' },
      { markerId: 'rs1', diseaseAllele: 'REF', errorRate: 0.1 },
    ]);
    expect(kept).toEqual([
      { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.01 },
    ]);
  });

  it('drops a non-finite minQuality from a declaration and from a haplotype member', () => {
    // JSON `1e999` parses to Infinity. Kept, it would be a quality floor no
    // call can clear, so the marker would contribute nothing instead of its
    // calls being read at the default floor.
    const kept = normalizeDeclaredMarkers([
      {
        markerId: 'rs1',
        diseaseAllele: 'ALT',
        minQuality: Number.POSITIVE_INFINITY,
        haplotype: {
          members: [
            { markerId: 'rs2', diseaseAllele: 'REF', minQuality: Number.POSITIVE_INFINITY },
            { markerId: 'rs3', diseaseAllele: 'ALT', minQuality: 20 },
          ],
        },
      },
    ]);
    expect(kept[0]).not.toHaveProperty('minQuality');
    expect(at(at(kept, 0).haplotype?.members ?? [], 0)).not.toHaveProperty('minQuality');
    // A finite floor survives: only the non-finite value is dropped.
    expect(at(at(kept, 0).haplotype?.members ?? [], 1).minQuality).toBe(20);
  });
});

describe('merge edge cases', () => {
  const family = (id: string, updatedAt: number, name = id): SavedFamily => {
    const created = createFamily({ name, persons: [person('A')] });
    return { ...created, id, createdAt: updatedAt, updatedAt };
  };
  const store = (
    families: SavedFamily[],
    deleted?: Record<string, number>,
    activeId: string | null = null,
  ): FamilyStore => ({
    version: 1,
    families,
    activeId,
    ...(deleted ? { deleted } : {}),
  });

  it('keeps this window’s copy when timestamps tie', () => {
    const mine = family('f1', 100, 'mine');
    const theirs = family('f1', 100, 'theirs');
    expect(mergeFamilyStores(store([mine]), store([theirs])).families[0]).toBe(mine);
  });

  it('refuses non-finite or negative timestamps, so a tombstone can still win', () => {
    // JSON `1e999` parses to Infinity: it would beat every tombstone forever.
    const r = readFamilyStore(
      '{"version":1,"families":[{"id":"f1","name":"Inf","persons":[],"createdAt":1,"updatedAt":1e999},' +
        '{"id":"f2","name":"Neg","persons":[],"createdAt":-1,"updatedAt":-5}],"deleted":{"f1":2,"bad":1e999}}',
    );
    const parsed = r.status === 'ok' ? r.store : emptyFamilyStore();
    // f1's 1e999 updatedAt normalised down to its createdAt (1), so the
    // tombstone (2) suppresses it at read time instead of booting it.
    expect(parsed.families.map((entry) => entry.id)).toEqual(['f2']);
    expect(at(parsed.families, 0).createdAt).toBeGreaterThan(0);
    expect(at(parsed.families, 0).updatedAt).toBe(at(parsed.families, 0).createdAt);
    expect(parsed.deleted).toEqual({ f1: 2 });
    expect(mergeFamilyStores(parsed, parsed).families.map((entry) => entry.id)).toEqual(['f2']);
  });

  it('falls back from a dangling active id to the persisted one, then to the first family', () => {
    const a = family('a', 100);
    const b = family('b', 100);
    expect(mergeFamilyStores(store([a], undefined, 'ghost'), store([b], undefined, 'b')).activeId).toBe(
      'b',
    );
    expect(
      mergeFamilyStores(store([a], undefined, 'ghost'), store([b], undefined, 'also-ghost')).activeId,
    ).toBe('a');
    expect(mergeFamilyStores(store([]), store([])).activeId).toBeNull();
  });

  it('does not mutate either input', () => {
    const memory = store([family('f1', 100)], { f2: 50 }, 'f1');
    const persisted = store([family('f1', 200), family('f3', 10)], { f1: 150 });
    const memoryBefore = JSON.stringify(memory);
    const persistedBefore = JSON.stringify(persisted);
    mergeFamilyStores(memory, persisted);
    expect(JSON.stringify(memory)).toBe(memoryBefore);
    expect(JSON.stringify(persisted)).toBe(persistedBefore);
  });

  it('keeps a revived family when a stale window replays the old tombstone', () => {
    const revived = family('f1', 200);
    expect(mergeFamilyStores(store([revived]), store([], { f1: 150 })).families).toHaveLength(1);
    // A deletion newer than the revival removes it again.
    expect(mergeFamilyStores(store([revived]), store([], { f1: 250 })).families).toEqual([]);
  });

  it('revives a family a save ties with, and reports whether it survived', () => {
    const saved = family('f1', 100);
    const equal = mergeSavedFamily(store([saved]), store([], { f1: 100 }), saved);
    expect(equal.family?.id).toBe('f1');
    // The tie is broken towards the save, not the tombstone.
    expect(equal.family?.updatedAt).toBe(101);
    expect(equal.merged.families.map((entry) => entry.id)).toEqual(['f1']);

    const future = family('f2', 100);
    expect(mergeSavedFamily(store([future]), store([], { f2: 500 }), future).family?.updatedAt).toBe(
      501,
    );

    const plain = family('f3', 100);
    expect(mergeSavedFamily(store([plain]), store([]), plain).family?.updatedAt).toBe(100);
  });

  it('only reacts to localStorage storage events', () => {
    const local = {} as Storage;
    const session = {} as Storage;
    // A sessionStorage clear from another context must not wipe the library.
    expect(familyStorageEventAction({ key: null, storageArea: session }, local)).toBe('ignore');
    expect(
      familyStorageEventAction({ key: FAMILY_STORE_KEY, storageArea: session }, local),
    ).toBe('ignore');
    expect(familyStorageEventAction({ key: null, storageArea: local }, local)).toBe('clear');
    expect(familyStorageEventAction({ key: FAMILY_STORE_KEY, storageArea: local }, local)).toBe(
      'merge',
    );
    expect(familyStorageEventAction({ key: 'other', storageArea: local }, local)).toBe('ignore');
    // Environments that dispatch the event without an area keep the old reading.
    expect(familyStorageEventAction({ key: null, storageArea: null }, local)).toBe('clear');
  });

  it('caches holder reads until a change invalidates them', () => {
    let reads = 0;
    const cache = createHolderCache(() => {
      reads += 1;
      return [{ id: 'f1', name: 'One', workbenchId: 'wb-1' }];
    });
    expect(cache.get()).toHaveLength(1);
    expect(cache.get()).toHaveLength(1);
    expect(reads).toBe(1);
    // A local write or another window's storage event drops the cache.
    cache.invalidate();
    expect(at(cache.get(), 0).workbenchId).toBe('wb-1');
    expect(reads).toBe(2);
  });
});

describe('normalizeConfig', () => {
  it('reads a stored null probability as the fallback, not as 0', () => {
    // `Number(null)` is 0: without the guard a null penetrance reopened as
    // penetrance 0 instead of the default the absent field means.
    const config = normalizeConfig({
      penetrance: null,
      phenocopy_rate: '',
      de_novo_rate: undefined,
      allele_freq_q: null,
    } as unknown as Parameters<typeof normalizeConfig>[0]);
    expect(config.penetrance).toBe(DEFAULT_CONFIG.penetrance);
    expect(config.phenocopy_rate).toBe(DEFAULT_CONFIG.phenocopy_rate);
    expect(config.de_novo_rate).toBe(DEFAULT_CONFIG.de_novo_rate);
    expect(config.allele_freq_q).toBe(DEFAULT_CONFIG.allele_freq_q);
  });

  it('still clamps a stored number into [0, 1]', () => {
    const config = normalizeConfig({ penetrance: 2, phenocopy_rate: -1 });
    expect(config.penetrance).toBe(1);
    expect(config.phenocopy_rate).toBe(0);
  });
});
