import type { InheritanceMode, Person, SolverConfig, TwinLink } from '../types/genetics';
import type { DeclaredMarker, HaplotypeMember } from '../genomics/declaredEvidence';
import { DEFAULT_CONFIG } from '../types/genetics';
import type { Point } from '../engine/layout';
import { sanitiseNoteHtml } from './noteHtml';
import { defaultStorage } from './storage';

export const FAMILY_STORE_KEY = 'genped.families.v1';

/**
 * The largest stored chart this app will boot, in people.
 *
 * Storage is user data, so it gets the same bound the importer applies
 * (`MAX_IMPORTED_PERSONS` in App.tsx, which derives from this constant): a
 * hand-edited store with 50,000 people would otherwise boot into a
 * 50,000-node render. A stored chart past the cap is
 * not truncated - truncating a saved chart silently is a different chart -
 * it is unreadable, so the existing unreadable-storage banner covers it
 * and its neighbours in the store still load.
 */
export const MAX_STORED_PERSONS = 1000;

/** Whether a stored entry's people already exceed `MAX_STORED_PERSONS`. */
export function personsExceedCap(raw: unknown): boolean {
  return Array.isArray(raw) && raw.length > MAX_STORED_PERSONS;
}

/**
 * The sentence refusing a chart past `MAX_STORED_PERSONS`, or null.
 *
 * One wording for every gate: the App's import refusal
 * (`importedPersonRefusal` delegates here), the file parsers'
 * early throw (`parsePedigreeFile`, `parsePed` — before the cycle walk, so a
 * hostile pick is refused without paying for it), and the quick-add commit
 * gate. `name` is whatever the reader can honestly call the input: a file
 * name at the App layer, a generic label ("This file", "This PED table")
 * inside a parser that was never handed one.
 */
export function personCapRefusal(name: string, count: number): string | null {
  if (count <= MAX_STORED_PERSONS) return null;
  return `“${name}” holds ${count.toLocaleString('en-GB')} people, more than the ${MAX_STORED_PERSONS.toLocaleString('en-GB')} this app can draw and solve in one chart. Import a smaller region, or split the file.`;
}

export interface SavedFamily {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  tag: string;
  blurb: string;
  expectation: string;
  sourcePresetId: string | null;
  persons: Person[];
  couples: string[];
  config: SolverConfig;
  focusedMode: InheritanceMode;
  selectedId: string | null;
  overrides: Record<string, Point>;
  /** Rich-text notes that belong to this saved chart. */
  notes: string;
  /** A pinned family stays at the top of the library. */
  pinned: boolean;
  /**
   * Which genomic workbench belongs to this chart. Empty means the chart
   * predates per-chart workbenches: its calls, if any, sit in the legacy
   * bucket until this chart or another one claims them.
   */
  workbenchId: string;
  /** Markers declared as evidence for this family. */
  declaredMarkers: DeclaredMarker[];
  weighByQuality: boolean;
}

export interface FamilyStore {
  version: 1;
  families: SavedFamily[];
  activeId: string | null;
  /**
   * Family id → when it was deleted.
   *
   * Windows share localStorage but not memory, so a stale window still holds a
   * family another window deleted. A tombstone outlives the record: a merge
   * drops the family unless a later edit (`updatedAt` after the deletion)
   * intentionally revives it. Absent in stores written before deletions were
   * merged, which reads as "nothing deleted".
   */
  deleted?: Record<string, number>;
}

export interface NewFamilyInput {
  name: string;
  tag?: string;
  blurb?: string;
  expectation?: string;
  sourcePresetId?: string | null;
  persons: Person[];
  couples?: string[];
  config?: SolverConfig;
  focusedMode?: InheritanceMode;
  selectedId?: string | null;
  overrides?: Record<string, Point>;
  notes?: string;
  pinned?: boolean;
  workbenchId?: string;
  declaredMarkers?: DeclaredMarker[];
  weighByQuality?: boolean;
}

const MODES: InheritanceMode[] = [
  'AutosomalDominant',
  'AutosomalRecessive',
  'XLinkedDominant',
  'XLinkedRecessive',
  'YLinked',
  'Mitochondrial',
];

/**
 * How long a deletion is remembered.
 *
 * A tombstone only has to outlive a window that still holds the deleted family
 * in memory. Tab leases expire after ten minutes, so a window stale by weeks is
 * already far outside any real session; keeping tombstones forever would grow
 * the store without bound and make every merge re-serialise all of them. The
 * tradeoff is explicit: a window left open for longer than this could merge a
 * deleted family back, which is why the window is measured in weeks.
 */
export const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60_000;

function newId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return `fam-${cryptoApi.randomUUID()}`;
  }
  return `fam-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function clamp01(value: unknown, fallback: number): number {
  // `Number(null)` and `Number('')` are both 0, not NaN: a stored null (or
  // empty) probability would otherwise become a literal 0 — penetrance 0 —
  // instead of the fallback the absent field means.
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

/**
 * The one reader normalizers, shared with the tab store.
 *
 * A stored tab is the same chart content as a stored family, so `readTabs`
 * runs it through exactly these functions (`normalizePersons`,
 * `normalizeCouples`, `normalizeConfig`, `normalizeOverrides`) instead of
 * trusting the stored JSON. Exported for that reuse; the family reader's own
 * semantics are unchanged.
 */
export function normalizeConfig(raw: unknown): SolverConfig {
  const config = (raw ?? {}) as Partial<SolverConfig>;
  // Off is null, not zero: the checkbox is checked exactly when a number is
  // stored, and an old saved family without the field reopens with it off.
  const founderInbreeding =
    typeof config.founder_inbreeding === 'number' &&
    Number.isFinite(config.founder_inbreeding)
      ? clamp01(config.founder_inbreeding, 0)
      : null;
  return {
    penetrance: clamp01(config.penetrance, DEFAULT_CONFIG.penetrance),
    phenocopy_rate: clamp01(config.phenocopy_rate, DEFAULT_CONFIG.phenocopy_rate),
    de_novo_rate: clamp01(config.de_novo_rate, DEFAULT_CONFIG.de_novo_rate),
    allele_freq_q: clamp01(config.allele_freq_q, DEFAULT_CONFIG.allele_freq_q),
    founder_inbreeding: founderInbreeding,
  };
}

export function normalizePersons(raw: unknown): Person[] {
  if (!Array.isArray(raw)) return [];
  const ids = new Set<string>();
  const persons: Person[] = [];
  // A generation is a row index downstream (layout, the file format), so it
  // is capped at one row per KEPT person below - the same [0, count] rule
  // `parsePedigreeFile` enforces on the exported cast. Capping at the raw
  // entry count would let entries dropped here (invalid, duplicate ids)
  // inflate the cap: a stored `[null, {id: A, generation: 3}]` keeps one
  // person, and a generation capped at 2 would export and then be refused
  // on reimport. The cap is therefore applied after the loop, once the kept
  // count is known (cycle-2 fix 3).

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const p = entry as Partial<Person>;
    if (typeof p.id !== 'string' || !p.id || ids.has(p.id)) continue;
    ids.add(p.id);
    // Stored records still write the twin fields flat (older charts wrote them
    // independently); the app model keeps one link. A recorded id with no
    // zygosity reads as DZ, which is how the solver and the twin editor
    // already treated it; a zygosity with no id names no pair.
    const stored = p as Partial<Person> & {
      twin_id?: unknown;
      twin_zygosity?: unknown;
    };
    const twinId =
      typeof stored.twin?.id === 'string' && stored.twin.id
        ? stored.twin.id
        : typeof stored.twin_id === 'string' && stored.twin_id
          ? stored.twin_id
          : null;
    const twinZygosity = stored.twin?.zygosity ?? stored.twin_zygosity;
    const twin: TwinLink | undefined = twinId
      ? { id: twinId, zygosity: twinZygosity === 'MZ' ? 'MZ' : 'DZ' }
      : undefined;
    persons.push({
      id: p.id,
      label: typeof p.label === 'string' ? p.label : p.id,
      sex: p.sex === 'Male' || p.sex === 'Female' ? p.sex : 'Unknown',
      // null means "not recorded", which is different evidence from false
      // ("unaffected"); Boolean(null) would silently turn one into the other.
      affected: p.affected === true ? true : p.affected === false ? false : null,
      obligate_carrier: Boolean(p.obligate_carrier),
      deceased: Boolean(p.deceased),
      mother_id: typeof p.mother_id === 'string' ? p.mother_id : null,
      father_id: typeof p.father_id === 'string' ? p.father_id : null,
      // Non-finite already reads as null ("not recorded"); a finite one is
      // rounded and floored at 0 here, then capped at the kept count after
      // the loop.
      generation:
        typeof p.generation === 'number' && Number.isFinite(p.generation)
          ? Math.max(0, Math.round(p.generation))
          : null,
      ...(twin ? { twin } : {}),
    });
  }
  // Cap each generation at the kept count (see the note above): entries
  // dropped as invalid or duplicate must not leave a generation the importer
  // would refuse on the way back in.
  const maxGeneration = persons.length;
  for (const person of persons) {
    if (typeof person.generation === 'number' && person.generation > maxGeneration) {
      person.generation = maxGeneration;
    }
  }
  return persons;
}

export function normalizeCouples(raw: unknown, persons: Person[]): string[] {
  if (!Array.isArray(raw)) return [];
  const ids = new Set(persons.map((p) => p.id));
  const seen = new Set<string>();
  const couples: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    // Exactly one separator: a key with more came from an id containing “|”,
    // and guessing where it split would invent the wrong couple.
    const parts = entry.split('|');
    if (parts.length !== 2) continue;
    const [a, b] = parts;
    if (!a || !b || a === b || !ids.has(a) || !ids.has(b)) continue;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seen.has(key)) continue;
    seen.add(key);
    couples.push(key);
  }
  return couples;
}

export function normalizeOverrides(raw: unknown, persons: Person[]): Record<string, Point> {
  if (!raw || typeof raw !== 'object') return {};
  const ids = new Set(persons.map((p) => p.id));
  // Null prototype: a person id is external data and may be "__proto__".
  const overrides: Record<string, Point> = Object.create(null);
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!ids.has(id) || !value || typeof value !== 'object') continue;
    const point = value as Partial<Point>;
    if (typeof point.x !== 'number' || typeof point.y !== 'number') continue;
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    overrides[id] = { x: point.x, y: point.y };
  }
  return overrides;
}

/**
 * A timestamp from storage, or a fallback.
 *
 * A timestamp is merge order and tombstone comparison: a non-finite one (JSON
 * `1e999` parses to Infinity) would beat every tombstone and every other window
 * forever. Negative values are equally meaningless. The holder reader and the
 * full loader share this so both judge a legacy family by the same clock.
 */
function finiteTimestamp(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function normalizeFamily(raw: unknown): SavedFamily | null {
  if (!raw || typeof raw !== 'object') return null;
  const family = raw as Partial<SavedFamily>;
  if (typeof family.id !== 'string' || !family.id) return null;
  if (typeof family.name !== 'string' || !family.name.trim()) return null;
  // Past the person cap the entry is unreadable, not truncated (see
  // MAX_STORED_PERSONS): this build will not boot a cast it refuses to
  // import, and dropping people silently would invent a different chart.
  if (personsExceedCap(family.persons)) return null;
  const persons = normalizePersons(family.persons);
  // An empty chart is still a chart the user saved: only a non-array is
  // unreadable, not an empty list.
  if (!Array.isArray(family.persons)) return null;
  const now = Date.now();
  const createdAt = finiteTimestamp(family.createdAt, now);
  const updatedAt = finiteTimestamp(family.updatedAt, createdAt);
  const focusedMode =
    family.focusedMode && MODES.includes(family.focusedMode)
      ? family.focusedMode
      : 'AutosomalDominant';
  const selectedId =
    typeof family.selectedId === 'string' && persons.some((p) => p.id === family.selectedId)
      ? family.selectedId
      : (persons.find((p) => p.affected)?.id ?? persons[0]?.id ?? null);
  return {
    id: family.id,
    name: family.name.trim(),
    createdAt,
    updatedAt,
    tag: typeof family.tag === 'string' ? family.tag : 'MINE',
    blurb:
      typeof family.blurb === 'string'
        ? family.blurb
        : 'A locally saved pedigree. Edit anyone, add relatives, and save it here when it is ready.',
    expectation:
      typeof family.expectation === 'string'
        ? family.expectation
        : 'Saved in this browser. Select a person to edit the chart or switch models.',
    sourcePresetId:
      typeof family.sourcePresetId === 'string' ? family.sourcePresetId : null,
    persons,
    couples: normalizeCouples(family.couples, persons),
    config: normalizeConfig(family.config),
    focusedMode,
    selectedId,
    overrides: normalizeOverrides(family.overrides, persons),
    // A saved note is untrusted HTML: it may predate the sanitizer or have
    // been written by another build. The notebook assigns it with innerHTML.
    notes: typeof family.notes === 'string' ? sanitiseNoteHtml(family.notes) : '',
    pinned: Boolean(family.pinned),
    // A chart saved before workbenches existed has no id, and an empty scope is
    // the legacy bucket rather than a guess at some other chart's calls.
    workbenchId: typeof family.workbenchId === 'string' ? family.workbenchId : '',
    declaredMarkers: normalizeDeclaredMarkers(family.declaredMarkers),
    weighByQuality: Boolean(family.weighByQuality),
  };
}

/**
 * A declared marker survives storage only if it still names a marker and an allele.
 *
 * Shared with the tab reader, which kept its markers verbatim: a malformed
 * stored entry (null, a string, an object with no marker) would otherwise
 * reach `collectDeclaredEvidence`, which reads `request.markerId` on every
 * entry and throws - discarding all evidence, valid markers included.
 */
export function normalizeDeclaredMarkers(raw: unknown): DeclaredMarker[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const kept: DeclaredMarker[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Partial<DeclaredMarker>;
    const markerId = typeof item.markerId === 'string' ? item.markerId.trim() : '';
    if (!markerId || seen.has(markerId)) continue;
    if (item.diseaseAllele !== 'REF' && item.diseaseAllele !== 'ALT') continue;
    const errorRate =
      typeof item.errorRate === 'number' && Number.isFinite(item.errorRate)
        ? Math.min(0.5, Math.max(0, item.errorRate))
        : 0.001;
    // A merged haplotype group carries its members; dropping them on a
    // library save/load would silently turn one declaration into a bare marker.
    // Members get the same trim, non-empty and duplicate check as the
    // declaration itself: a member that names no marker would be queried as
    // markerId '' and could make the whole group non-viable, so it would
    // contribute no evidence at all - where a bare declaration is dropped.
    const members: HaplotypeMember[] = [];
    if (Array.isArray(item.haplotype?.members)) {
      const memberIds = new Set<string>();
      for (const member of item.haplotype.members) {
        if (!member || typeof member !== 'object') continue;
        const markerId = typeof member.markerId === 'string' ? member.markerId.trim() : '';
        if (!markerId || memberIds.has(markerId)) continue;
        if (member.diseaseAllele !== 'REF' && member.diseaseAllele !== 'ALT') continue;
        memberIds.add(markerId);
        members.push({
          markerId,
          diseaseAllele: member.diseaseAllele,
          ...(typeof member.errorRate === 'number' && Number.isFinite(member.errorRate)
            ? { errorRate: Math.min(0.5, Math.max(0, member.errorRate)) }
            : {}),
          ...(typeof member.minQuality === 'number' &&
          Number.isFinite(member.minQuality) &&
          member.minQuality > 0
            ? { minQuality: member.minQuality }
            : {}),
        });
      }
    }
    seen.add(markerId);
    kept.push({
      markerId,
      diseaseAllele: item.diseaseAllele,
      errorRate,
      ...(typeof item.minQuality === 'number' &&
      Number.isFinite(item.minQuality) &&
      item.minQuality > 0
        ? { minQuality: item.minQuality }
        : {}),
      ...(members.length > 0 ? { haplotype: { members } } : {}),
    });
  }
  return kept;
}

export function createFamily(input: NewFamilyInput): SavedFamily {
  const now = Date.now();
  const persons = normalizePersons(input.persons);
  return {
    id: newId(),
    name: input.name.trim() || 'Untitled family',
    createdAt: now,
    updatedAt: now,
    tag: input.tag ?? 'MINE',
    blurb:
      input.blurb ??
      'A locally saved pedigree. Edit anyone, add relatives, and save it here when it is ready.',
    expectation:
      input.expectation ??
      'Saved in this browser. Select a person to edit the chart or switch models.',
    sourcePresetId: input.sourcePresetId ?? null,
    persons,
    couples: normalizeCouples(input.couples ?? [], persons),
    config: normalizeConfig(input.config),
    focusedMode: input.focusedMode ?? 'AutosomalDominant',
    selectedId:
      input.selectedId && persons.some((p) => p.id === input.selectedId)
        ? input.selectedId
        : (persons[0]?.id ?? null),
    overrides: normalizeOverrides(input.overrides ?? {}, persons),
    notes: sanitiseNoteHtml(input.notes ?? ''),
    pinned: Boolean(input.pinned),
    workbenchId: input.workbenchId ?? '',
    declaredMarkers: normalizeDeclaredMarkers(input.declaredMarkers),
    weighByQuality: Boolean(input.weighByQuality),
  };
}

export function uniqueFamilyName(name: string, families: SavedFamily[]): string {
  const base = name.trim() || 'Untitled family';
  const taken = new Set(families.map((family) => family.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  let index = 2;
  while (taken.has(`${base} ${index}`.toLowerCase())) index += 1;
  return `${base} ${index}`;
}

/**
 * The family id an undo may restore, or null.
 *
 * History entries keep the family a chart belonged to, but the family can be
 * deleted while the entry waits in the undo stack. Restoring a dead id would
 * make the tab claim "Saved to charts" for a chart that is gone.
 */
export function restoredFamilyId(
  id: string | null,
  families: { id: string }[],
): string | null {
  return id && families.some((family) => family.id === id) ? id : null;
}

/** Keep only well-formed tombstones; storage is user data and may be mangled. */
function normalizeDeleted(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const deleted: Record<string, number> = Object.create(null);
  for (const [id, at] of Object.entries(raw as Record<string, unknown>)) {
    // The target has a null prototype, so even "__proto__" is an ordinary
    // own key here (a family may legitimately have that id) - and JSON.parse
    // gives it to us as an own property, not a prototype setter.
    if (!id) continue;
    if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) continue;
    deleted[id] = at;
  }
  return deleted;
}

/** An empty library, for a first run or an explicit reset. */
export function emptyFamilyStore(): FamilyStore {
  return { version: 1, families: [], activeId: null };
}

/**
 * What storage holds for the library.
 *
 * `unreadable` is not `absent`: the value is there but this build cannot read
 * it (damaged JSON, or a store a newer build wrote). Treating it as empty and
 * writing back would destroy the user's saved charts, so every write path has
 * to tell the two apart.
 */
export type FamilyStoreRead =
  | { status: 'absent' }
  | { status: 'ok'; store: FamilyStore; tooMany: boolean; dropped: boolean }
  | { status: 'unreadable' };

/** Parse a stored library, distinguishing an absent store from an unreadable one. */
export function readFamilyStore(text: string | null): FamilyStoreRead {
  if (!text) return { status: 'absent' };
  try {
    const raw = JSON.parse(text) as Partial<FamilyStore> | null;
    if (!raw || typeof raw !== 'object' || raw.version !== 1 || !Array.isArray(raw.families)) {
      return { status: 'unreadable' };
    }
    const seen = new Set<string>();
    const families: SavedFamily[] = [];
    const deleted = normalizeDeleted(raw.deleted);
    let tooMany = false;
    let dropped = false;
    for (const entry of raw.families) {
      // An over-cap entry is unreadable (normalizeFamily returns null for
      // it); `tooMany` is how the reader says so, so the caller can show
      // the unreadable-storage banner instead of booting it silently gone.
      const rawPersons =
        entry && typeof entry === 'object'
          ? (entry as Partial<SavedFamily>).persons
          : undefined;
      if (personsExceedCap(rawPersons)) tooMany = true;
      const family = normalizeFamily(entry);
      if (!family) {
        // Readable entry, refused by this build (a missing name, say). It is
        // still in storage, so writing the survivors back would erase it:
        // flag the loss exactly like the tabs reader's `dropped`.
        dropped = true;
        continue;
      }
      // A tombstone at or after the family's last edit wins, as in the merge
      // and the holder reader: a stale window can write a deleted family back
      // next to its tombstone, and booting it would make it the active chart
      // until the first write-effect merge dropped it. This is not `dropped`:
      // the family is deliberately gone, not unreadable.
      const tombstone = deleted[family.id];
      if (tombstone !== undefined && tombstone >= family.updatedAt) continue;
      if (seen.has(family.id)) continue;
      seen.add(family.id);
      families.push(family);
    }
    const activeId =
      typeof raw.activeId === 'string' && families.some((f) => f.id === raw.activeId)
        ? raw.activeId
        : (families[0]?.id ?? null);
    return {
      status: 'ok',
      tooMany,
      dropped,
      store: {
        version: 1,
        families,
        activeId,
        ...(Object.keys(deleted).length ? { deleted } : {}),
      },
    };
  } catch {
    return { status: 'unreadable' };
  }
}

/**
 * Read the library from Storage without writing anything.
 *
 * A refused read is `unreadable`, not `absent`: the data may be there and a
 * later write must not replace what this window could not see.
 */
export function readFamilyStoreFrom(
  storage: Storage | null = defaultStorage(),
): FamilyStoreRead {
  if (!storage) return { status: 'absent' };
  try {
    return readFamilyStore(storage.getItem(FAMILY_STORE_KEY));
  } catch {
    return { status: 'unreadable' };
  }
}

/**
 * The library to start the app with, and whether storage must be left alone.
 *
 * Unreadable storage boots an empty in-memory library but keeps the flag, so
 * the app neither writes over the stored value nor reconciles tabs against a
 * list it could not read.
 */
export function bootFamilyStore(read: FamilyStoreRead): {
  store: FamilyStore;
  unreadable: boolean;
  tooMany: boolean;
} {
  if (read.status === 'ok') {
    // `dropped` protects exactly like `tooMany`: a refused entry still exists
    // in storage, so no write may merge over it.
    return { store: read.store, unreadable: false, tooMany: read.tooMany || read.dropped };
  }
  return {
    store: emptyFamilyStore(),
    unreadable: read.status === 'unreadable',
    tooMany: false,
  };
}

function mergeDeleted(
  memory: Record<string, number> = {},
  persisted: Record<string, number> = {},
): Record<string, number> {
  // Null prototype: ids are external data and may be "__proto__". That is an
  // ordinary own key on a null-prototype map, not a setter, so it is merged
  // like any other id instead of being skipped (which resurrected it).
  const merged: Record<string, number> = Object.assign(Object.create(null), memory);
  for (const [id, stamp] of Object.entries(persisted)) {
    const existing = merged[id];
    if (existing === undefined || !(existing >= stamp)) merged[id] = stamp;
  }
  return merged;
}

function sameDeleted(
  a: Record<string, number> = {},
  b: Record<string, number> = {},
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return aKeys.length === bKeys.length && aKeys.every((key) => a[key] === b[key]);
}

/**
 * Merge this window's library with the persisted one.
 *
 * Each family is last-writer-wins by `updatedAt`, so a rename or an edit in one
 * window is not erased by a stale array from another. Deletions are honoured
 * through tombstones: a family stays gone unless an edit is newer than its
 * deletion. The memory order is kept for the families it knows; families only
 * the persisted store knows are appended. Returns `memory` itself when nothing
 * changed, so a caller can compare by identity before re-rendering.
 */
export function mergeFamilyStores(memory: FamilyStore, persisted: FamilyStore): FamilyStore {
  const deleted = mergeDeleted(memory.deleted, persisted.deleted);
  const winners = new Map<string, SavedFamily>();
  for (const family of memory.families) winners.set(family.id, family);
  for (const family of persisted.families) {
    const current = winners.get(family.id);
    if (!current || family.updatedAt > current.updatedAt) winners.set(family.id, family);
  }
  const families: SavedFamily[] = [];
  const seen = new Set<string>();
  for (const family of [...memory.families, ...persisted.families]) {
    if (seen.has(family.id)) continue;
    seen.add(family.id);
    const winner = winners.get(family.id);
    if (!winner) continue;
    const deletedAt = Object.hasOwn(deleted, family.id) ? deleted[family.id] : undefined;
    if (deletedAt !== undefined && deletedAt >= winner.updatedAt) continue;
    families.push(winner);
  }
  const activeId =
    memory.activeId && families.some((family) => family.id === memory.activeId)
      ? memory.activeId
      : persisted.activeId && families.some((family) => family.id === persisted.activeId)
        ? persisted.activeId
        : (families[0]?.id ?? null);
  const unchanged =
    activeId === memory.activeId &&
    families.length === memory.families.length &&
    families.every((family, index) => family === memory.families[index]) &&
    sameDeleted(deleted, memory.deleted);
  if (unchanged) return memory;
  return {
    version: 1,
    families,
    activeId,
    ...(Object.keys(deleted).length ? { deleted } : {}),
  };
}

/**
 * Merge one deliberate save into the persisted library.
 *
 * The merge is last-writer-wins, and a tombstone wins a tie (`>=`). A save the
 * user just clicked is newer than a deletion another window made, so it revives
 * the family by bumping its timestamp past the tombstone instead of silently
 * losing it. Returns the family as the merged store now holds it, or null when
 * even that did not survive: the caller must then not mark the tab saved.
 */
export function mergeSavedFamily(
  store: FamilyStore,
  persisted: FamilyStore,
  family: SavedFamily,
): { family: SavedFamily | null; merged: FamilyStore } {
  // `deleted` is a plain object in stores from older builds and a
  // null-prototype map here; `?.[family.id]` would return `Object.prototype`
  // for an id like "__proto__" that has no own tombstone, so only an own key
  // counts.
  const tombstone =
    persisted.deleted && Object.hasOwn(persisted.deleted, family.id)
      ? persisted.deleted[family.id]
      : undefined;
  const candidate =
    tombstone !== undefined && tombstone >= family.updatedAt
      ? { ...family, updatedAt: tombstone + 1 }
      : family;
  const next: FamilyStore = {
    ...store,
    families: store.families.map((item) => (item.id === candidate.id ? candidate : item)),
    activeId: candidate.id,
  };
  const merged = mergeFamilyStores(next, persisted);
  return {
    family: merged.families.find((item) => item.id === candidate.id) ?? null,
    merged,
  };
}

/** Delete a family, leaving a tombstone a stale window cannot resurrect. */
export function deleteFamilyFromStore(
  store: FamilyStore,
  id: string,
  now: number = Date.now(),
): FamilyStore {
  return {
    version: 1,
    families: store.families.filter((family) => family.id !== id),
    activeId: store.activeId === id ? null : store.activeId,
    deleted: { ...(store.deleted ?? {}), [id]: now },
  };
}

/** One family as the lease reader needs it: no notes, people or config. */
export interface FamilyHolder {
  id: string;
  name: string;
  workbenchId: string;
}

/**
 * Read only what workbench leasing needs from the persisted library.
 *
 * `readFamilyStoreFrom` normalises every family, including sanitising each note,
 * and lease renewal runs on every tab change (each pointer move of a drag).
 * This reader parses the same JSON but touches only id, name and workbenchId.
 * A family its tombstone still suppresses is skipped: a stale window could
 * have written it back next to the tombstone, and leasing it forever would
 * block the workbench's release.
 */
export function readFamilyHolders(
  storage: Storage | null = defaultStorage(),
): FamilyHolder[] {
  if (!storage) return [];
  try {
    const text = storage.getItem(FAMILY_STORE_KEY);
    if (!text) return [];
    const raw = JSON.parse(text) as { families?: unknown; deleted?: unknown };
    if (!raw || !Array.isArray(raw.families)) return [];
    const deleted = normalizeDeleted(raw.deleted);
    const now = Date.now();
    const holders: FamilyHolder[] = [];
    for (const entry of raw.families) {
      if (!entry || typeof entry !== 'object') continue;
      const family = entry as {
        id?: unknown;
        name?: unknown;
        workbenchId?: unknown;
        createdAt?: unknown;
        updatedAt?: unknown;
      };
      if (typeof family.id !== 'string' || !family.id) continue;
      // The same timestamps `normalizeFamily` reads: a legacy family with no
      // updatedAt is dated by its createdAt (or now), not by 0, which any
      // tombstone would suppress.
      const createdAt = finiteTimestamp(family.createdAt, now);
      const updatedAt = finiteTimestamp(family.updatedAt, createdAt);
      // The same rule the merge applies: a tombstone at or after the family's
      // last edit wins.
      const tombstone = deleted[family.id];
      if (tombstone !== undefined && tombstone >= updatedAt) continue;
      holders.push({
        id: family.id,
        name: typeof family.name === 'string' ? family.name : '',
        workbenchId: typeof family.workbenchId === 'string' ? family.workbenchId : '',
      });
    }
    return holders;
  } catch {
    return [];
  }
}

/**
 * Drop tombstones old enough that no window can still be holding their family.
 *
 * Called on the write path, so the persisted store stays bounded; the merge
 * itself keeps every tombstone it is given. See `TOMBSTONE_TTL_MS` for the
 * documented tradeoff.
 */
export function pruneDeleted(store: FamilyStore, now: number = Date.now()): FamilyStore {
  const deleted = store.deleted;
  if (!deleted) return store;
  const kept: Record<string, number> = Object.create(null);
  for (const [id, at] of Object.entries(deleted)) {
    if (now - at < TOMBSTONE_TTL_MS) kept[id] = at;
  }
  if (Object.keys(kept).length === Object.keys(deleted).length) return store;
  if (Object.keys(kept).length > 0) return { ...store, deleted: kept };
  const { deleted: _dropped, ...rest } = store;
  return rest;
}

/** What a cross-window storage event means for the family library. */
export type FamilyStorageEventAction = 'ignore' | 'clear' | 'merge';

/**
 * Decide what one `storage` event does to the library.
 *
 * The event fires for every Storage of the origin, sessionStorage included.
 * Reacting to a sessionStorage clear would wipe the whole saved library and
 * write an empty store back, so only localStorage events count. A null key is
 * `clear()` on that storage; the family key is a new library value; everything
 * else is unrelated. Pure so the three cases are tested without a browser.
 */
export function familyStorageEventAction(
  event: { key: string | null; storageArea: Storage | null },
  localStorage: Storage | null,
): FamilyStorageEventAction {
  if (event.storageArea !== null && event.storageArea !== localStorage) return 'ignore';
  if (event.key === null) return 'clear';
  if (event.key === FAMILY_STORE_KEY) return 'merge';
  return 'ignore';
}

/**
 * A lazily-read cache of the persisted library's holders, dropped on any
 * change. Lease renewal runs on every tab change, and reading the library
 * means parsing it; the cache is what keeps a drag from doing that work, and
 * invalidation is what keeps it from leasing a deleted family forever.
 */
export function createHolderCache(read: () => FamilyHolder[]): {
  get: () => FamilyHolder[];
  invalidate: () => void;
} {
  let cached: FamilyHolder[] | null = null;
  return {
    get: () => (cached ??= read()),
    invalidate: () => {
      cached = null;
    },
  };
}

/**
 * Save the family library.
 *
 * Returns false when there was nowhere to write or the write failed (quota,
 * blocked storage). Editing must not break for that, but the caller needs to
 * know a save did not happen.
 */
export function persistFamilyStore(
  store: FamilyStore,
  storage: Storage | null = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(FAMILY_STORE_KEY, JSON.stringify(store));
    return true;
  } catch {
    return false;
  }
}
