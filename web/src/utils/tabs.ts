import type { DeclaredMarker } from '../genomics/declaredEvidence';
/**
 * Open charts, and the tabs that show them.
 *
 * A chart is the thing the user works on. A tab is an open view of a chart, so
 * several charts can be open at once and the user can move between them
 * without losing anything.
 *
 * The family library holds the charts that have been *saved*. A tab that has
 * never been saved is a draft: it lives in the tab strip and in this browser's
 * storage, but it is not in the library, so skimming through the teaching
 * charts does not fill the library with empty copies.
 */
import { DEFAULT_CONFIG, type InheritanceMode, type Person, type SolverConfig } from '../types/genetics';
import type { Point, Rect } from '../engine/layout';
import { sanitiseNoteHtml } from './noteHtml';
import { defaultStorage } from './storage';
import {
  normalizeConfig,
  normalizeCouples,
  normalizeDeclaredMarkers,
  normalizeOverrides,
  normalizePersons,
  personsExceedCap,
} from './families';

export const TABS_STORE_KEY = 'genped.tabs.v1';

/** The editable content of a chart. */
export interface ChartState {
  persons: Person[];
  couples: string[];
  config: SolverConfig;
  focusedMode: InheritanceMode;
  overrides: Record<string, Point>;
  selectedId: string | null;
  /** Rich-text notes that belong to this chart alone. */
  notes: string;
  /**
   * The evidence settings are chart content: changing a declared marker or the
   * per-call weighting can change the report, so it must make a chart dirty and
   * be restorable by undo like any other edit.
   */
  declaredMarkers?: DeclaredMarker[];
  weighByQuality?: boolean;
}

export interface FamilyTab extends ChartState {
  id: string;
  /**
   * The genomic workbench this chart reads and writes. Stable for the life of
   * the chart, saved with it, so a reopened family finds its own calls instead
   * of another family's.
   */
  workbenchId: string;
  /** Markers declared as evidence for this chart's family. */
  declaredMarkers: DeclaredMarker[];
  /** Weigh each call by its stored quality, for this chart. */
  weighByQuality: boolean;
  /** The library entry this tab is bound to, once it has been saved. */
  familyId: string | null;
  /**
   * The library entry this tab was bound to is gone (deleted in another
   * window). The chart stays open as a draft, but it counts as unsaved so
   * closing it asks before dropping the only copy.
   */
  familyDeleted?: boolean;
  title: string;
  /** The preset this tab was opened from, so a second click focuses it. */
  presetId: string | null;
  /** Size of the paper the chart is drawn on. `null` fits the cast. */
  sheet: Rect | null;
  /**
   * The state the tab had when it was opened or last saved, name included:
   * renaming a chart is an edit like any other, so it can be saved.
   */
  baseline: ChartState & { title: string };
}

/**
 * Signatures already computed for a state object.
 *
 * `isTabDirty` runs on every render (the tab strip asks it per tab), and a
 * signature includes the notes, which can be megabytes. Chart state is
 * replaced immutably - no caller edits a state object in place and expects a
 * new signature - so a cache keyed on the object itself is sound: a changed
 * chart is a new object and misses. A WeakMap keeps no chart alive.
 */
const signatureCache = new WeakMap<object, string>();

/**
 * A signature of the content that counts as an edit.
 *
 * The selection and the focused model are not edits: choosing a person to
 * look at, or switching models to compare them, must not make a chart look
 * unsaved.
 */
export function chartSignature(state: ChartState): string {
  const cached = signatureCache.get(state);
  if (cached !== undefined) return cached;
  const signature = JSON.stringify({
    persons: state.persons,
    couples: state.couples,
    config: state.config,
    overrides: Object.keys(state.overrides)
      .sort()
      .map((id) => [id, state.overrides[id]]),
    notes: state.notes,
    declaredMarkers: state.declaredMarkers ?? [],
    weighByQuality: Boolean(state.weighByQuality),
  });
  signatureCache.set(state, signature);
  return signature;
}

/** Has this chart been changed since it was opened or last saved? */
export function isTabDirty(tab: FamilyTab): boolean {
  return (
    tab.familyDeleted === true ||
    chartSignature(tab) !== chartSignature(tab.baseline) ||
    tab.title !== tab.baseline.title
  );
}

export function emptyChartState(): ChartState {
  return {
    persons: [],
    couples: [],
    config: { ...DEFAULT_CONFIG },
    focusedMode: 'AutosomalDominant',
    overrides: {},
    selectedId: null,
    notes: '',
  };
}

export function newTabId(): string {
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * The workbench a stored tab without one gets.
 *
 * Deterministic: every read, in every window, must agree, or the scope changes
 * under the chart 280 ms after boot and orphans its genomic rows. Derived from
 * the tab id, which is unique in the strip. Never the legacy empty scope.
 */
export function restoredWorkbenchId(tabId: string): string {
  return `wb-${tabId}`;
}

/** A tab with the given content, not yet saved. */
export function makeTab(
  state: ChartState,
  options: {
    title: string;
    presetId?: string | null;
    familyId?: string | null;
    /** Restoring a saved chart keeps its workbench; a new chart gets its own. */
    workbenchId?: string | null;
    declaredMarkers?: DeclaredMarker[];
    weighByQuality?: boolean;
  },
): FamilyTab {
  // Options win over the state's own fields when the caller supplies them;
  // each is applied once, so baseline and tab agree. (The App passes them in
  // options today; state fields are the fallback for older callers.)
  const declaredMarkers = options.declaredMarkers ?? state.declaredMarkers ?? [];
  const weighByQuality = options.weighByQuality ?? state.weighByQuality ?? false;
  return {
    ...state,
    id: newTabId(),
    workbenchId: options.workbenchId || newTabId(),
    declaredMarkers,
    weighByQuality,
    familyId: options.familyId ?? null,
    title: options.title,
    presetId: options.presetId ?? null,
    sheet: null,
    baseline: {
      ...state,
      declaredMarkers,
      weighByQuality,
      title: options.title,
    },
  };
}

/**
 * The largest note, in bytes, this browser can still be expected to keep.
 *
 * Open tabs (including the notes) live in localStorage. Its quota is measured
 * in bytes while a JavaScript string is UTF-16, so one character costs two
 * bytes: a browser that allows 5 MiB keeps about 2.5M characters, not 5M.
 * Everything here is in those bytes, the same unit the quota is enforced in.
 * The cap is what is left after everything already stored, minus headroom for
 * the rest of the chart: the note is the one field that grows without bound
 * (an embedded picture is base64 text), so it is the one that must refuse
 * before a write fails. It is a soft limit on a shared quota, not a
 * guarantee: the write result is still checked.
 */
export const NOTE_MAX_BYTES = 2 * 1024 * 1024;
/** Space kept for the chart itself: people, couples, calls, other tabs. */
const NOTE_HEADROOM_BYTES = 256 * 1024;
/** The conservative localStorage quota, in bytes, when the browser reports none. */
const ASSUMED_LOCAL_STORAGE_BYTES = 5 * 1024 * 1024;

/** The bytes a string occupies in localStorage: UTF-16, two per code unit. */
export function noteBytes(text: string): number {
  return text.length * 2;
}

/**
 * What is left for a note: a byte budget, or storage that cannot be read.
 *
 * "Blocked" is not "full": a browser refusing site data leaves nothing to
 * measure, but the note must stay editable for the session (and say it will
 * not be saved) rather than becoming a read-only editor at zero bytes.
 */
export type NoteBudget = { kind: 'available'; bytes: number } | { kind: 'blocked' };

export function noteStorageLimit(storage: Storage | null = defaultStorage()): NoteBudget {
  if (!storage) return { kind: 'blocked' };
  let used = 0;
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key === null) continue;
      used += noteBytes(key) + noteBytes(storage.getItem(key) ?? '');
    }
  } catch {
    return { kind: 'blocked' };
  }
  return {
    kind: 'available',
    bytes: Math.max(
      0,
      Math.min(NOTE_MAX_BYTES, ASSUMED_LOCAL_STORAGE_BYTES - used - NOTE_HEADROOM_BYTES),
    ),
  };
}

/** A note size in the units people read, from a byte count. */
function formatNoteBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

/** Whether a note commit may proceed, and what to say when it may not. */
export interface NoteCommitDecision {
  commit: boolean;
  message: string | null;
}

/**
 * Decide whether an edit to a note may be committed.
 *
 * A shrinking edit is always kept, even while the note is still above the
 * cap: refusing it would trap the user above the limit with no way down. When
 * storage is blocked the edit is kept too - the note cannot be saved either
 * way, and a read-only editor would only lose the work - but the message says
 * plainly that it will not survive.
 */
export function noteCommitDecision(
  next: string,
  current: string,
  budget: NoteBudget,
): NoteCommitDecision {
  if (budget.kind === 'blocked') {
    return {
      commit: true,
      message:
        'This browser is not letting the app store data, so this note cannot be saved. It stays in this tab until you close it; allow site data to keep it.',
    };
  }
  const nextBytes = noteBytes(next);
  if (nextBytes > budget.bytes && nextBytes >= noteBytes(current)) {
    return {
      commit: false,
      message: `This note is ${formatNoteBytes(nextBytes)}, but this browser can keep about ${formatNoteBytes(budget.bytes)} in total. Remove a picture or some text, or free up site storage.`,
    };
  }
  return { commit: true, message: null };
}

/**
 * Adopt a library rename into the open tabs bound to that family, and detach a
 * tab whose family was deleted in another window.
 *
 * A rename in another window reaches this one through the merged family store,
 * but the open tab keeps the old title. Its next save would then write the old
 * name back with a fresh `updatedAt`, silently undoing the rename. Only a tab
 * with no edits of its own is reconciled: `isTabDirty` counts a title edit too,
 * because a dirty tab's title may be part of what the user is about to save.
 * Returns the same array when nothing changed.
 *
 * A family id the store no longer knows is a chart deleted elsewhere (the merge
 * keeps tombstones, so a live family cannot be merely absent). Keeping the id
 * would make the tab claim "Saved to charts" and disable Save; clearing it
 * turns the tab back into a draft that can be saved under a new id.
 */
export function reconcileTabsWithFamilies(
  tabs: FamilyTab[],
  families: { id: string; name: string }[],
): FamilyTab[] {
  const byId = new Map(families.map((family) => [family.id, family]));
  let changed = false;
  const next = tabs.map((tab) => {
    if (!tab.familyId) return tab;
    const family = byId.get(tab.familyId);
    if (!family) {
      changed = true;
      // The chart itself stays open: only the claim that it is saved goes.
      // `familyDeleted` makes `isTabDirty` true, so closing the tab asks
      // before the last copy of a chart deleted elsewhere disappears.
      return { ...tab, familyId: null, familyDeleted: true };
    }
    // Any edit, title included, is the user's: only a clean tab adopts a
    // rename from the library.
    if (isTabDirty(tab)) return tab;
    if (tab.title === family.name && tab.baseline.title === family.name) return tab;
    changed = true;
    return {
      ...tab,
      title: family.name,
      baseline: { ...tab.baseline, title: family.name },
    };
  });
  return changed ? next : tabs;
}

/**
 * What storage holds for the open tabs.
 *
 * `unreadable` is not `absent`: the value exists but this build cannot read it
 * (damaged JSON, or a format a newer build wrote). Starting from an empty list
 * and saving it back would discard every open chart, so the app has to tell the
 * two apart and leave unreadable storage alone.
 *
 * `dropped` is the readable-but-lossy case: an entry this build refused (a
 * non-array cast, a tab whose normalisation threw, ...) is gone from `tabs`
 * while its raw value is still in storage. Writing the survivor list back
 * would erase it, so a dropped entry protects the store exactly as `tooMany`
 * does, even though the rest of the strip loads.
 */
export type TabsRead =
  | { status: 'absent' }
  | { status: 'ok'; tabs: FamilyTab[]; tooMany: boolean; dropped: boolean }
  | { status: 'unreadable' };

/**
 * Whether a stored value is a plain record: a non-null, non-array object.
 *
 * Baseline fields dispatch on container type (FINAL-FIX-STORAGE 2): a
 * hand-edited store can carry `config: 42` or `overrides: [1]`, and only the
 * right container type may be normalised on its own terms — anything else
 * counts as absent and falls back to the tab's own field.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The modes a stored tab may focus; anything else is not a mode this build knows. */
const FOCUSED_MODES: InheritanceMode[] = [
  'AutosomalDominant',
  'AutosomalRecessive',
  'XLinkedDominant',
  'XLinkedRecessive',
  'YLinked',
  'Mitochondrial',
];

/**
 * One stored tab's chart content, normalized, or null when the tab itself is
 * not usable.
 *
 * The content fields run through the same normalizers the family reader uses
 * (`normalizePersons`/`normalizeCouples`/`normalizeConfig`/`normalizeOverrides`
 * from `families.ts`): stored JSON is untrusted, a `null` person would throw
 * in render, a non-string couple entry would throw in `coupleFromKey`, and a
 * raw-spread config could carry non-finite numbers into the solvers. Invalid
 * entries are dropped, never repaired speculatively. A tab whose `persons`
 * is not an array at all is the one case skipped rather than normalized: it
 * does not name a chart, and skipping it must not discard its neighbours.
 */
function normalizeStoredTab(
  tab: Partial<FamilyTab>,
  saved: Partial<ChartState & { title: string }>,
): { state: ChartState; title: string; baseline: ChartState & { title: string } } | null {
  if (!Array.isArray(tab.persons)) return null;
  // Past the stored-person cap the tab is unreadable, not truncated (see
  // MAX_STORED_PERSONS in families.ts): the reader reports it through
  // `tooMany` so the unreadable banner covers it, and its neighbours load.
  if (personsExceedCap(tab.persons)) return null;
  // The baseline is content too: an over-cap one would otherwise reach
  // `normalizePersons` unbounded, and `chartSignature` would re-stringify it
  // on every dirty check and persist it back. Treat it like the current cast.
  if (personsExceedCap(saved.persons)) return null;
  const persons = normalizePersons(tab.persons);
  const focusedMode =
    tab.focusedMode && FOCUSED_MODES.includes(tab.focusedMode)
      ? tab.focusedMode
      : 'AutosomalDominant';
  const title =
    typeof tab.title === 'string' && tab.title ? tab.title : 'Untitled chart';
  const state: ChartState = {
    persons,
    couples: normalizeCouples(tab.couples, persons),
    config: normalizeConfig(tab.config),
    focusedMode,
    overrides: normalizeOverrides(tab.overrides, persons),
    // A selection naming nobody is dropped, never left dangling into render.
    selectedId:
      typeof tab.selectedId === 'string' && persons.some((p) => p.id === tab.selectedId)
        ? tab.selectedId
        : null,
    // Stored HTML is untrusted: it is written into the notebook with
    // innerHTML, so a note from an older build or a hand-edited store gets
    // the same allowlist as one typed today.
    notes: typeof tab.notes === 'string' ? sanitiseNoteHtml(tab.notes) : '',
  };
  // The baseline is normalized against the baseline's own people, not the
  // tab's: an old tab's saved state may name a smaller (or larger) cast.
  // A field the saved state does not carry at all falls back to the tab's
  // own normalized field - the semantics an older build's raw spread had -
  // so a partial baseline (persons and title only) reloads clean instead
  // of reading as dirty forever against DEFAULT_CONFIG and empty couples.
  // A field that IS present is normalized on its own terms, even when it
  // normalizes to empty: that emptiness is the saved state, not an absence.
  const basePersons = Array.isArray(saved.persons) ? normalizePersons(saved.persons) : persons;
  const baselineTitle =
    typeof saved.title === 'string' && saved.title ? saved.title : title;
  // Tabs persisted by an older build have no marker fields in their baseline;
  // fall back to the tab's current values so an old tab does not read as dirty
  // merely because the field did not exist yet. Both sides run through the
  // family reader's normalizer: stored markers are untrusted, and a
  // malformed entry would throw in collectDeclaredEvidence on markerId.
  const declaredMarkers = Array.isArray(saved.declaredMarkers)
    ? normalizeDeclaredMarkers(saved.declaredMarkers)
    : normalizeDeclaredMarkers(tab.declaredMarkers);
  const weighByQuality =
    typeof saved.weighByQuality === 'boolean'
      ? saved.weighByQuality
      : Boolean(tab.weighByQuality);
  // Dispatch on container type, not mere presence (FINAL-FIX-STORAGE 2): a
  // present-but-wrong-typed baseline field (`couples: "x"`, `config: 42`,
  // `overrides: [1]`) is corruption, not a saved state — treating it as the
  // baseline would normalize it to empty/default and read the tab dirty
  // forever. Wrong type counts as absent and falls back to the tab's own
  // normalized field, exactly like a partial baseline from an older build.
  const baseline: ChartState & { title: string } = {
    persons: basePersons,
    couples: Array.isArray(saved.couples)
      ? normalizeCouples(saved.couples, basePersons)
      : state.couples,
    config: isPlainRecord(saved.config) ? normalizeConfig(saved.config) : state.config,
    focusedMode:
      saved.focusedMode && FOCUSED_MODES.includes(saved.focusedMode)
        ? saved.focusedMode
        : focusedMode,
    overrides: isPlainRecord(saved.overrides)
      ? normalizeOverrides(saved.overrides, basePersons)
      : state.overrides,
    selectedId:
      typeof saved.selectedId === 'string' && basePersons.some((p) => p.id === saved.selectedId)
        ? saved.selectedId
        : state.selectedId,
    notes: typeof saved.notes === 'string' ? sanitiseNoteHtml(saved.notes) : state.notes,
    declaredMarkers,
    weighByQuality,
    title: baselineTitle,
  };
  return { state, title, baseline };
}

/** Parse stored tabs, distinguishing an absent store from an unreadable one. */
export function readTabs(text: string | null): TabsRead {
  // Only a missing value is absent. '' is a value that exists but is not JSON
  // (damaged, or a botched external write): reporting it absent would let the
  // storage listener merge it as an empty strip and drop every clean synced
  // tab as if closed elsewhere, histories included.
  if (text === null) return { status: 'absent' };
  try {
    const raw = JSON.parse(text) as unknown;
    if (!Array.isArray(raw)) return { status: 'unreadable' };
    const tabs: FamilyTab[] = [];
    const seen = new Set<string>();
    let tooMany = false;
    let dropped = false;
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') {
        // Junk between valid tabs still exists in storage; dropping it
        // silently would let the first save erase it without a banner.
        dropped = true;
        continue;
      }
      const tab = entry as Partial<FamilyTab>;
      if (typeof tab.id !== 'string' || !tab.id) {
        dropped = true;
        continue;
      }
      // Two entries with one id would make later patches and closes act on
      // both copies. First wins, as in `readFamilyStore`; the duplicate is
      // redundant, not a lost chart, so it does not set `dropped`.
      if (seen.has(tab.id)) continue;
      // An over-cap tab is unreadable (normalizeStoredTab returns null for
      // it); `tooMany` is how the reader says so, so the caller can show
      // the unreadable-storage banner instead of booting it silently gone.
      if (personsExceedCap(tab.persons)) tooMany = true;
      // Only a plain-object baseline counts; anything else (`"junk"`, `null`,
      // an array) is absent, and the tab falls back to its own fields
      // (FINAL-FIX-STORAGE 2).
      const saved: Partial<ChartState & { title: string }> = isPlainRecord(tab.baseline)
        ? (tab.baseline as Partial<ChartState & { title: string }>)
        : {};
      // The baseline cap is content too (see `normalizeStoredTab`); report it
      // through `tooMany` so the banner covers it like an over-cap cast.
      if (personsExceedCap(saved.persons)) tooMany = true;
      // Containment (FINAL-FIX-STORAGE 2): a hand-edited/corrupt tab must
      // never throw out of `readTabs` and take every neighbour with it.
      // One tab whose normalization blows up (a normalizer meeting a shape
      // it did not expect) is dropped here, its neighbours still load.
      let normalized: ReturnType<typeof normalizeStoredTab>;
      try {
        normalized = normalizeStoredTab(tab, saved);
      } catch {
        dropped = true;
        continue;
      }
      if (!normalized) {
        dropped = true;
        continue;
      }
      const { state, title, baseline } = normalized;
      seen.add(tab.id);
      tabs.push({
        ...state,
        id: tab.id,
        workbenchId:
          typeof tab.workbenchId === 'string' && tab.workbenchId
            ? tab.workbenchId
            : restoredWorkbenchId(tab.id),
        // Stored markers are untrusted: normalize them like the family
        // reader does, or a malformed entry reaches collectDeclaredEvidence
        // and throws on `request.markerId`, discarding all evidence.
        declaredMarkers: normalizeDeclaredMarkers(tab.declaredMarkers),
        weighByQuality: Boolean(tab.weighByQuality),
        familyId: typeof tab.familyId === 'string' ? tab.familyId : null,
        familyDeleted: tab.familyDeleted === true,
        title,
        presetId: typeof tab.presetId === 'string' ? tab.presetId : null,
        sheet:
          tab.sheet &&
          typeof tab.sheet === 'object' &&
          Number.isFinite(tab.sheet.x) &&
          Number.isFinite(tab.sheet.y) &&
          Number.isFinite(tab.sheet.width) &&
          Number.isFinite(tab.sheet.height) &&
          // `PedigreeCanvas` divides by these (`openingFactorFor`,
          // `renderScale`) and builds the viewBox from them: a zero or
          // negative size is a blank chart, not a sheet. Fit instead.
          tab.sheet.width > 0 &&
          tab.sheet.height > 0
            ? { x: tab.sheet.x, y: tab.sheet.y, width: tab.sheet.width, height: tab.sheet.height }
            : null,
        baseline,
      });
    }
    return { status: 'ok', tabs, tooMany, dropped };
  } catch {
    return { status: 'unreadable' };
  }
}


/**
 * Read the tabs from Storage without writing anything.
 *
 * A refused read is `unreadable`, not `absent`: the tabs may be there and a
 * later write must not replace what this window could not see.
 */
export function readTabsFrom(storage: Storage | null = defaultStorage()): TabsRead {
  if (!storage) return { status: 'absent' };
  try {
    return readTabs(storage.getItem(TABS_STORE_KEY));
  } catch {
    return { status: 'unreadable' };
  }
}

/**
 * The tabs to start the app with, and whether storage must be left alone.
 *
 * An unreadable store boots one fresh chart but keeps the flag: the app then
 * does not save over the stored tabs until the user explicitly resets them.
 */
export function bootTabs(read: TabsRead): {
  tabs: FamilyTab[];
  unreadable: boolean;
  tooMany: boolean;
} {
  const fresh = () => [makeTab(emptyChartState(), { title: 'Untitled chart' })];
  if (read.status === 'ok') {
    return {
      tabs: read.tabs.length ? read.tabs : fresh(),
      unreadable: false,
      // `dropped` protects exactly like `tooMany`: the dropped entry is still
      // in storage, so boot must start with the banner up and no save over it.
      tooMany: read.tooMany || read.dropped,
    };
  }
  return { tabs: fresh(), unreadable: read.status === 'unreadable', tooMany: false };
}

/**
 * Keep the open tabs across a reload.
 *
 * Returns false when there was nowhere to write or the write failed (quota,
 * blocked storage). Editing must not break for that, but the caller needs to
 * know the work is no longer being saved.
 */
export function persistTabs(
  tabs: FamilyTab[],
  storage: Storage | null = defaultStorage(),
): boolean {
  return persistTabsRaw(tabs, storage) !== null;
}

/**
 * Write the tabs and return the exact raw value stored, or null on failure.
 *
 * The caller needs the string it wrote to recognise "storage still holds what
 * this window last wrote" on the next flush, without parsing it again.
 */
export function persistTabsRaw(
  tabs: FamilyTab[],
  storage: Storage | null = defaultStorage(),
): string | null {
  if (!storage) return null;
  try {
    const raw = JSON.stringify(tabs);
    storage.setItem(TABS_STORE_KEY, raw);
    return raw;
  } catch {
    return null;
  }
}

/** A read of the tabs key, kept beside the exact raw value it came from. */
export interface TabsReadCache {
  raw: string;
  read: TabsRead;
}

/**
 * Read the tabs key, reusing a cached read when storage still holds the same
 * raw value.
 *
 * Every flush re-reads the whole strip just to merge, notes included, which is
 * megabytes of JSON on a busy chart. A match against the exact string this
 * window last wrote (or last read) proves the value is unchanged, so the parse
 * and normalisation can be skipped and the cached strip merged against. A
 * mismatch falls back to a real `readTabs`, so the unreadable/over-cap guard
 * still runs whenever storage moved; a cached read is only ever stored when it
 * was `ok` and unprotected, so it can never hide a protected value.
 */
export function readTabsCached(
  raw: string | null,
  cache: TabsReadCache | null,
): { read: TabsRead; cache: TabsReadCache | null } {
  if (cache && raw !== null && cache.raw === raw) return { read: cache.read, cache };
  const read = readTabs(raw);
  // Only a fully readable, complete strip is safe to reuse: a cached
  // protected read would let a later flush skip the refusal that protects it.
  if (read.status !== 'ok' || read.tooMany || read.dropped) {
    return { read, cache: null };
  }
  return { read, cache: { raw: raw as string, read } };
}

export const ACTIVE_TAB_STORE_KEY = 'genped.tabs.active.v1';

/**
 * Which tab was in front, kept in its own key.
 *
 * The tabs value stays the plain array older builds wrote, so a build that
 * knows nothing about this key still restores every tab; a missing or
 * unreadable value simply means "no preference".
 */
export function loadActiveTabId(storage: Storage | null = defaultStorage()): string | null {
  if (!storage) return null;
  try {
    const value = storage.getItem(ACTIVE_TAB_STORE_KEY);
    return value && value.trim() ? value : null;
  } catch {
    return null;
  }
}

export function persistActiveTabId(
  tabId: string | null,
  storage: Storage | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    if (tabId) storage.setItem(ACTIVE_TAB_STORE_KEY, tabId);
    else storage.removeItem(ACTIVE_TAB_STORE_KEY);
  } catch {
    // A full or blocked localStorage must not break editing.
  }
}

/** The stored tab when it is still open, otherwise the first tab. */
export function resolveActiveTabId(tabs: FamilyTab[], stored: string | null): string | null {
  if (stored && tabs.some((tab) => tab.id === stored)) return stored;
  return tabs[0]?.id ?? null;
}

/** What a cross-window storage event means for the open tabs. */
export type TabsStorageEventAction = 'ignore' | 'clear' | 'merge';

/**
 * Decide what one `storage` event does to the tab strip.
 *
 * Mirrors `familyStorageEventAction`: the event fires for every Storage of
 * the origin, sessionStorage included, and reacting to a sessionStorage
 * clear as if the tabs were wiped elsewhere would write an empty strip back
 * over good tabs. Only localStorage events count; a null key is `clear()` on
 * that storage; the tabs key is a new strip value. A tabs event with a null
 * `newValue` is `removeItem(TABS_STORE_KEY)` - the same "there is no value"
 * state as a clear, NOT an empty strip - so it takes the clear path: local
 * tabs stay, nothing is merged and no write-back suppression is armed (a
 * `null` base could never suppress anything).
 */
export function tabsStorageEventAction(
  event: { key: string | null; newValue?: string | null; storageArea: Storage | null },
  localStorage: Storage | null,
): TabsStorageEventAction {
  if (event.storageArea !== null && event.storageArea !== localStorage) return 'ignore';
  if (event.key === null) return 'clear';
  if (event.key === TABS_STORE_KEY) return event.newValue === null ? 'clear' : 'merge';
  return 'ignore';
}

/**
 * Whether two tabs hold the same content, ignoring object identity.
 *
 * Compared through the same signature `isTabDirty` already trusts, plus the
 * title and the tab's identity fields: a tab whose content, title and saved
 * binding all match its incoming twin has not been changed by the other
 * window in any way this window must react to. The identity fields matter
 * because content alone cannot see them — a clean local draft and the other
 * window's copy saved to the library hold the same chart, and treating them
 * as the same tab would keep the local unbound copy and lose the binding
 * (a duplicate save, or a lost saved chart). Selection, focused mode and the
 * sheet are deliberately excluded: they are presentation, not edits, and two
 * windows legitimately disagree about them. The sheet in particular is
 * auto-fitted locally; comparing it here made a clean tab adopt the stored
 * copy wholesale, whose fit then refired, looping adopt/refit/persist.
 */
function sameStoredTab(a: FamilyTab, b: FamilyTab): boolean {
  if (a.title !== b.title || chartSignature(a) !== chartSignature(b)) return false;
  if (a.familyId !== b.familyId) return false;
  if (Boolean(a.familyDeleted) !== Boolean(b.familyDeleted)) return false;
  if (a.presetId !== b.presetId) return false;
  if (a.workbenchId !== b.workbenchId) return false;
  return true;
}

function sameSheet(a: Rect | null, b: Rect | null): boolean {
  if (a === null || b === null) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * Adopt another window's tab for its content and identity, keeping this
 * window's presentation.
 *
 * The sheet is presentation, not saved content: the local fit (or a
 * deliberate grow) survives an adopted rename or edit, so the sheet-fit
 * effect does not refit and persist in a loop. Selection and focused mode are
 * explicitly not edits either; a selection naming a person the incoming cast
 * still has is kept, while one that names nobody is dropped.
 */
function adoptRemoteTab(local: FamilyTab, remote: FamilyTab): FamilyTab {
  const sheet =
    local.sheet !== null && !sameSheet(local.sheet, remote.sheet) ? local.sheet : remote.sheet;
  const selectedId =
    local.selectedId && remote.persons.some((person) => person.id === local.selectedId)
      ? local.selectedId
      : remote.selectedId;
  const focusedMode = local.focusedMode;
  // Nothing local to preserve: return the incoming object itself, so a merge
  // that changed nothing keeps its identity (and its callers' no-op checks).
  if (sheet === remote.sheet && selectedId === remote.selectedId && focusedMode === remote.focusedMode) {
    return remote;
  }
  return { ...remote, selectedId, focusedMode, sheet };
}

/**
 * Merge this window's open tabs with the ones another window just stored.
 *
 * Tabs are one whole array in storage, so without this merge window B's next
 * persist silently erases window A's unsaved draft tab. There is no per-tab
 * timestamp to order by (a tab's baseline is its saved state, not a clock),
 * so the rule is content-based and deliberately conservative:
 *
 * - A tab present only in `incoming` is adopted as-is: the other window
 *   opened or saved it, and this window has nothing of its own to lose.
 * - A tab present in both keeps the LOCAL copy when it is dirty
 *   (`isTabDirty`): unsaved edits in this window are never overwritten by a
 *   storage event. When the local tab is clean, the incoming copy wins, so
 *   a rename or edit made elsewhere is adopted rather than fought.
 * - A tab present only locally was closed elsewhere. It is dropped when it
 *   is clean AND the last write knew it (`syncedIds`) - the other window's
 *   close is honoured - but a dirty local tab, or a clean one opened here
 *   since that write, survives. A dirty local tab is a draft: closing this
 *   window must not destroy the only copy of work the other window never saw.
 * - A tab only storage lists is adopted, unless this window closed it:
 *   `syncedIds` is the last write's ids and `closedIds` remembers local closes
 *   until storage agrees, so a stale strip cannot resurrect either.
 * - Order follows `incoming` (the window that last wrote the strip owns its
 *   layout); local-only tabs keep their relative order after it.
 *
 * Returns `local` itself when nothing changed, so a caller can compare by
 * identity before updating state, mirroring `mergeFamilyStores`.
 */
export function mergeTabsFromStorage(
  local: FamilyTab[],
  incoming: FamilyTab[],
  syncedIds?: ReadonlySet<string>,
  closedIds?: ReadonlySet<string>,
): FamilyTab[] {
  const localById = new Map(local.map((tab) => [tab.id, tab]));
  const incomingIds = new Set(incoming.map((tab) => tab.id));
  const merged: FamilyTab[] = [];
  for (const remote of incoming) {
    const mine = localById.get(remote.id);
    if (!mine) {
      // Synced and no longer local: this window closed it, so a stale strip
      // must not resurrect it. `closedIds` outlives the one-shot sync snapshot:
      // a second stale write from another window still lists the tab after the
      // first merge consumed the history. Without either, the old keep-all
      // rule stands.
      if (syncedIds?.has(remote.id) || closedIds?.has(remote.id)) continue;
      merged.push(remote);
    } else if (isTabDirty(mine)) {
      merged.push(mine);
    } else {
      merged.push(sameStoredTab(mine, remote) ? mine : adoptRemoteTab(mine, remote));
    }
  }
  for (const mine of local) {
    if (incomingIds.has(mine.id)) continue;
    // A clean tab opened here since the last write was never in storage, so
    // its absence is not a remote close; only a synced tab can be one.
    if (isTabDirty(mine) || (syncedIds && !syncedIds.has(mine.id))) merged.push(mine);
  }
  const unchanged =
    merged.length === local.length && merged.every((tab, index) => tab === local[index]);
  return unchanged ? local : merged;
}

/**
 * Whether this window's order of the tabs it knew at the last sync has
 * changed.
 *
 * The synced set's iteration order is the strip order that was synced: a Set
 * preserves insertion order, so it doubles as the last-known layout at no
 * extra bookkeeping. Tabs closed here and tabs opened since the sync are left
 * out of both sides, so only a real reorder counts.
 */
function localOrderChanged(local: FamilyTab[], syncedIds: ReadonlySet<string>): boolean {
  const localIds = new Set(local.map((tab) => tab.id));
  const current = local.map((tab) => tab.id).filter((id) => syncedIds.has(id));
  const synced = [...syncedIds].filter((id) => localIds.has(id));
  return current.join('\u0000') !== synced.join('\u0000');
}

/**
 * The merged strip minus the tabs this window must keep in memory but not
 * write back.
 *
 * A dirty tab that was in the last-synced set but is now absent from storage
 * was closed in another window. Its edits are still this window's unsaved
 * work, so it stays in the tab strip; writing it back would resurrect the
 * closed tab, so it is held back from storage entirely. The tradeoff is
 * deliberate and simple: the draft lives only in this window's memory and
 * will not survive a reload, because storage is the only copy that crosses
 * windows. Keeping it on screen is the lesser loss.
 */
export function tabsToWrite(
  merged: FamilyTab[],
  persisted: FamilyTab[],
  syncedIds?: ReadonlySet<string>,
): FamilyTab[] {
  if (!syncedIds) return merged;
  const persistedIds = new Set(persisted.map((tab) => tab.id));
  const writeable = merged.filter(
    (tab) =>
      !(syncedIds.has(tab.id) && !persistedIds.has(tab.id) && isTabDirty(tab)),
  );
  return writeable.length === merged.length ? merged : writeable;
}

/**
 * Merge this window's tabs with the strip freshly re-read from storage, on
 * the write path (`persistTabsNow`).
 *
 * This is deliberately not `mergeTabsFromStorage`: that merge reads a tab
 * present only locally as closed elsewhere, which is right for a storage
 * event but fatal here — a tab created in this window since the last write
 * (a preset opened, a chart imported) is clean and local-only until this
 * very persist, and dropping it would lose the tab before it was ever
 * stored. The write-path rules are the family store's instead:
 *
 * - A tab present in both keeps the local copy when it is dirty, and the
 *   stored copy when the local one is clean and differs (`sameStoredTab`,
 *   identity fields included) — so another window's save or edit lands even
 *   when its storage event has not been processed yet. Adopting the stored
 *   copy keeps this window's sheet, selection and focused mode.
 * - A tab present only here and not yet synced is published: it was opened
 *   in this window since the last write. A CLEAN tab that was synced but is
 *   gone from storage was closed elsewhere and is dropped. A DIRTY one was
 *   also closed elsewhere; it stays in memory as a local draft but
 *   `tabsToWrite` holds it back from storage (see the tradeoff there).
 * - A tab present only in storage is adopted, unless it was synced and is
 *   gone from `local`: that means this window closed it, and re-adopting it
 *   would undo the close before the persist that records it.
 * - Order follows `local` when it changed since the last sync (a reorder is
 *   this window's to publish), otherwise it follows storage, so a stale
 *   window does not overwrite another window's deliberate reorder. Tabs only
 *   one side knows are inserted in that side's order.
 *
 * The optional `syncedIds` is the last-synced tab ids, in strip order. Without
 * it the old keep-all/local-order behaviour is kept, for callers and tests
 * that have no sync history.
 *
 * Returns `local` itself when nothing changed, mirroring the other merges.
 */
export function mergeTabsForPersist(
  local: FamilyTab[],
  persisted: FamilyTab[],
  syncedIds?: ReadonlySet<string>,
  closedIds?: ReadonlySet<string>,
): FamilyTab[] {
  const persistedById = new Map(persisted.map((tab) => [tab.id, tab]));
  const localById = new Map(local.map((tab) => [tab.id, tab]));
  const merged: FamilyTab[] = [];
  const mergedIds = new Set<string>();

  const mergeOne = (mine: FamilyTab, remote: FamilyTab) =>
    isTabDirty(mine) ? mine : sameStoredTab(mine, remote) ? mine : adoptRemoteTab(mine, remote);
  const push = (tab: FamilyTab) => {
    if (mergedIds.has(tab.id)) return;
    mergedIds.add(tab.id);
    merged.push(tab);
  };
  const takeLocal = (mine: FamilyTab) => {
    if (mergedIds.has(mine.id)) return;
    const remote = persistedById.get(mine.id);
    if (remote) {
      push(mergeOne(mine, remote));
      return;
    }
    // Dirty local-only: a draft. It rides in memory; `tabsToWrite` decides
    // whether it may be published.
    if (isTabDirty(mine)) {
      push(mine);
      return;
    }
    // Clean and never synced: opened or imported here since the last write.
    if (!syncedIds || !syncedIds.has(mine.id)) push(mine);
    // Clean and synced but absent from storage: closed elsewhere, so drop it.
  };
  const takeRemote = (remote: FamilyTab) => {
    if (mergedIds.has(remote.id)) return;
    const mine = localById.get(remote.id);
    if (mine) {
      push(mergeOne(mine, remote));
      return;
    }
    // Was synced (or explicitly closed here), no longer local: this window
    // closed it. Do not resurrect it from a stale strip.
    if (syncedIds?.has(remote.id) || closedIds?.has(remote.id)) return;
    push(remote);
  };

  const publishLocalOrder = !syncedIds || localOrderChanged(local, syncedIds);
  if (publishLocalOrder) {
    for (const mine of local) takeLocal(mine);
    for (const remote of persisted) takeRemote(remote);
  } else {
    for (const remote of persisted) takeRemote(remote);
    for (const mine of local) takeLocal(mine);
  }
  const unchanged =
    merged.length === local.length && merged.every((tab, index) => tab === local[index]);
  return unchanged ? local : merged;
}

/**
 * The write path's merge, only when storage actually moved.
 *
 * `mergeTabsForPersist` lets the stored copy win over a clean local tab that
 * differs. That is right for a remote edit, but when the freshly read raw is
 * exactly the value this window last read or wrote, the "remote" copy is an
 * older local one: a preset loaded in place or a chart just saved is clean and
 * not yet published, and merging reverts it to the stored content (the tab
 * title snaps back and the saved chart reads dirty again). Only a raw this
 * window has not seen can carry a remote change; with an unchanged one the
 * local strip stands, and `tabsToWrite` still holds back a draft whose tab was
 * closed elsewhere.
 */
export function mergeTabsForPersistIfChanged(
  local: FamilyTab[],
  persisted: FamilyTab[],
  storageChanged: boolean,
  syncedIds?: ReadonlySet<string>,
  closedIds?: ReadonlySet<string>,
): FamilyTab[] {
  return storageChanged
    ? mergeTabsForPersist(local, persisted, syncedIds, closedIds)
    : local;
}
