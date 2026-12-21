import { lazy, startTransition, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { PedigreeCanvas, PedigreeKey } from './components/PedigreeCanvas';
import { at } from './utils/at';
import { Inspector } from './components/Inspector';
import { LibraryRail } from './components/LibraryRail';
import { PresetPicker } from './components/PresetPicker';
import { QuickAdd } from './components/QuickAdd';
import { CommandPalette, type PaletteCommand } from './components/CommandPalette';
import { ShortcutsDialog } from './components/ShortcutsDialog';
import { TabStrip } from './components/TabStrip';
import { ThemeMenu } from './components/ThemeMenu';
import { WorkspaceNav, type Workspace } from './components/WorkspaceNav';
import { WorkspaceInfo } from './components/WorkspaceInfo';
import { GenomicPanel } from './components/GenomicPanel';
import { GenomicLegend } from './components/GenomicControls';
import { useGenomics } from './genomics/useGenomics';
import { openGenomicStore } from './genomics/store';
import {
  collectDeclaredEvidence,
  EMPTY_EVIDENCE,
  type DeclaredEvidence,
  type DeclaredMarker,
} from './genomics/declaredEvidence';
import type { DosageTable } from './genomics/markerEvidence';
import { buildSnapshot, methodsText, type Redaction } from './repro/export';
import {
  IconAlert,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconDownload,
  IconLink,
  IconPencil,
  IconPlus,
  IconReset,
  IconSearch,
  IconX,
  Logo,
} from './components/icons';
import { analyzePedigree, clampConfig } from './engine/genetics';
import {
  ancestorsOf,
  computeGenerations,
  fitSheet,
  growSheet,
  layoutPedigree,
  rectContains,
  roman,
  unionRect,
  type Point,
  type Rect,
  type SheetDirection,
} from './engine/layout';
import { DEFAULT_PRESET, PRESETS, type Preset } from './engine/presets';
import {
  ambiguousPersonIds,
  canBePartners,
  conflictingPartner,
  coupleFromKey,
  coupleKey,
  partnerIds,
  partnerSexConflict,
} from './engine/relationships';
import { MODES, type AnalysisReport, type PedigreeInput, type Person, type SolverConfig, type TwinZygosity } from './types/genetics';
import {
  downloadText,
  slug,
  exportPed,
  exportPng,
  exportSvg,
  parsePedigreeFile,
  pedRoundTripLosses,
  pedigreeExportBlockers,
  toPedigreeFile,
} from './utils/export';
import { parsePed } from './utils/ped';
import { importTooLarge } from './utils/importSize';
import { type QuickAddResult } from './utils/quickAdd';
import { bootFamilyStore, emptyFamilyStore, FAMILY_STORE_KEY, MAX_STORED_PERSONS, personCapRefusal, mergeFamilyStores, mergeSavedFamily, persistFamilyStore, createHolderCache, deleteFamilyFromStore, familyStorageEventAction, pruneDeleted, readFamilyHolders, readFamilyStore, readFamilyStoreFrom, restoredFamilyId, type FamilyStore, type SavedFamily } from './utils/families';
import { useMenuKeyboard } from './utils/menuKeys';
import { applyTheme, readThemePreference, type ThemePreference } from './utils/themePreference';
import { defaultStorage } from './utils/storage';
import { syncThemeColor } from './theme';
import { noticeLifetime } from './utils/notice';
import { afterSaveAttempt, saveRefusalMessage, type SaveRefusal } from './utils/savePrompt';
import {
  anyPersistFailed,
  notebookStorageError,
  NO_PERSIST_FAILURES,
  recordPersist,
} from './utils/persist';
import {
  clearSolveFailure,
  isReportStale,
  markSolveFailed,
  NO_SOLVE_FAILURE,
} from './utils/solveDisplay';
import { sanitiseNoteHtml } from './utils/noteHtml';
import { familySelector } from './utils/selector';
import { lockBodyScroll, pickRestoreTarget } from './utils/dialogFocus';
import { chartTitlesByWorkbench, closeTabWorkbenches, createReleaseRetryQueue, droppedWorkbenches, dropWorkbenchLease, heldWorkbenches, historyHeldWorkbenches, leasedByOther, leasesNeedRenewal, nextLeaseHeld, persistedFamilyHolders, planRelease, pruneWorkbenchLeases, readWorkbenchLeases, renewWorkbenchLeases, WORKBENCH_LEASE_RENEW_MS, WORKBENCH_RELEASE_RETRY_MS, writeWorkbenchLeases } from './utils/workbench';
import {
  bootTabs,
  chartSignature,
  emptyChartState,
  isTabDirty,
  loadActiveTabId,
  makeTab,
  mergeTabsForPersistIfChanged,
  mergeTabsFromStorage,
  newTabId,
  persistActiveTabId,
  persistTabsRaw,
  readTabsCached,
  readTabsFrom,
  reconcileTabsWithFamilies,
  resolveActiveTabId,
  tabsStorageEventAction,
  tabsToWrite,
  TABS_STORE_KEY,
  type ChartState,
  type FamilyTab,
  type TabsRead,
  type TabsReadCache,
} from './utils/tabs';
import { evaluatePedigree, evaluatePedigreeAsync, evaluatePedigreeLean, loadSolver, solverBackend, SolverDeadlineError, SolverSupersededError, WORKER_THRESHOLD, type LeanUpdate, type SolverBackend } from './wasm/engine';
import { modeStatusOf } from './utils/modeStatus';

const GenomeWorkspace = lazy(() =>
  import('./components/GenomeWorkspace').then((module) => ({ default: module.GenomeWorkspace })),
);
const InheritanceWorkspace = lazy(() =>
  import('./components/InheritanceWorkspace').then((module) => ({
    default: module.InheritanceWorkspace,
  })),
);
const GenomicImport = lazy(() =>
  import('./components/GenomicImport').then((module) => ({ default: module.GenomicImport })),
);
const Notebook = lazy(() =>
  import('./components/Notebook').then((module) => ({ default: module.Notebook })),
);

/** A complete restorable view of a chart, including what the user was looking at. */
interface Snapshot extends ChartState {
  title: string;
  /** Paper size, so growing the chart is undoable like any other edit. */
  sheet: Rect | null;
  /** Which preset the tab came from, so undo restores that identity too. */
  presetId: string | null;
  /**
   * Identity travels with the content. Loading a preset changes the chart and
   * its workbench together, so undo has to restore both or the calls of one
   * chart reappear under another.
   */
  familyId: string | null;
  workbenchId: string;
  /** The clean state that "unsaved changes" is measured against. */
  baseline: ChartState & { title: string };
}

interface History {
  past: Snapshot[];
  present: Snapshot;
  future: Snapshot[];
  /** Consecutive changes with the same key (a drag, a slider pull) coalesce. */
  lastKey?: string;
  lastAt?: number;
  /**
   * When the current gesture session began (a slider's first `input`, a
   * drag's first move). While it is set, the same key keeps coalescing
   * however long the pointer pauses: one gesture, one undo step. See
   * `coalesce`.
   */
  sessionAt?: number;
}

interface Notice {
  text: string;
  kind: 'ok' | 'error';
}

/** A question asked before something that would lose edits. */
interface PendingAction {
  label: string;
  /** The tab whose edits are at stake. */
  tabId: string;
  /**
   * The action to run. It receives the family the prompt just saved, if any:
   * the library state it was created from has not rendered yet, so an action
   * that decides whether a workbench is still used must see the new family.
   */
  run: (justSaved?: SavedFamily | null) => void;
}

const clone = <T,>(items: T[]): T[] => items.map((item) => ({ ...item }));

/**
 * Stable empty fallbacks for the open chart's fields.
 *
 * `activeTab?.config ?? emptyChartState().config` allocated a new object on
 * every render while no chart was open, so every effect listing it as a
 * dependency re-ran for nothing once the last tab was closed. One shared
 * identity keeps those effects quiet; none of these is ever mutated.
 */
const EMPTY_CONFIG: SolverConfig = emptyChartState().config;
const EMPTY_MARKERS: DeclaredMarker[] = [];
const EMPTY_OVERRIDES: Record<string, Point> = {};

/**
 * The sentence for a declared-marker read that failed.
 *
 * A failed read is unknown, not empty: the chart still lists its markers, so
 * the analysis silently running without them would present a phenotype-only
 * answer as if it had used the calls. The notice says which one is in effect.
 */
const DECLARED_EVIDENCE_READ_FAILED =
  'Declared marker calls could not be read, so this analysis uses phenotypes only. Edit the chart’s markers or reopen it to retry.';

/**
 * The most people one imported chart may hold.
 *
 * The 100 MB `MAX_IMPORT_BYTES` file cap is the only bound today, and it is
 * far past usability: ~1 MB of PED is several thousand people — several
 * thousand SVG nodes, each re-rendered on every drag frame, laid out over a
 * sheet no screen can show whole, and solved by peeling an elimination
 * graph whose scope grows with the cast. The solver only switches to the
 * worker at 30 people (`WORKER_THRESHOLD`), so a chart far past that is
 * already expected to be expensive; 1,000 is over thirty times that
 * threshold —
 * far beyond any pedigree drawn or solved interactively here (the largest
 * teaching case is a few dozen people) — while still refusing the hostile
 * pick before it can freeze the tab. The single home of the bound is
 * `MAX_STORED_PERSONS` (utils/families.ts), shared with the storage readers
 * so stored charts are held to the same cap as imported ones.
 */
export const MAX_IMPORTED_PERSONS = MAX_STORED_PERSONS;

/**
 * The sentence refusing an import past `MAX_IMPORTED_PERSONS`, or null.
 *
 * Delegates to `personCapRefusal` (utils/families.ts), the one home of the
 * wording, so the file parsers can throw the same sentence early without
 * importing this module.
 */
export function importedPersonRefusal(name: string, count: number): string | null {
  return personCapRefusal(name, count);
}

/**
 * The sentence refusing a quick-add paste that would take the open chart
 * past `MAX_IMPORTED_PERSONS`, or null (FINAL-FIX-IMPORT 1).
 *
 * The commit gate — the single refusal site for quick add. `parseQuickAdd`
 * deliberately stays a pure, uncapped reader (its warnings are for typos,
 * not limits, and the dialog previews whatever it returns), so the cap is
 * enforced here, before any of the pasted people are committed: past the
 * cap the stored-chart readers would drop the whole chart on reload, so
 * the batch is refused whole rather than trimmed. The count named is the
 * would-be chart size, which is the number the cap guards.
 */
export function quickAddPersonRefusal(existingCount: number, addedCount: number): string | null {
  return personCapRefusal('Quick add', existingCount + addedCount);
}

/**
 * The tab ids storage knows after a merge or a write, in strip order.
 *
 * `syncedIds` is "the last write's ids" for the two merge rules: a clean tab
 * that was synced but is gone from storage was closed elsewhere, and a dirty
 * one is held back from the next write instead of resurrecting that close.
 * Refreshing it from the merged strip marked clean tabs opened since the last
 * write as synced although storage never held them: the next merge read them
 * as closed elsewhere and dropped them (pruning their undo history), and a
 * dirty never-persisted draft was held back from storage forever.
 *
 * `persistedIds` is what storage actually holds (or what this write actually
 * wrote). A tab outside it stays synced only when it was synced before and is
 * still dirty here: that is the deliberate held-back draft, kept in memory but
 * never written back over the close it survived.
 */
export function nextSyncedTabIds(
  merged: FamilyTab[],
  persistedIds: ReadonlySet<string>,
  previousSynced: ReadonlySet<string>,
): Set<string> {
  return new Set(
    merged
      .filter((tab) => persistedIds.has(tab.id) || (previousSynced.has(tab.id) && isTabDirty(tab)))
      .map((tab) => tab.id),
  );
}

// The selector-string escape lives in `utils/selector` so components can
// use it without importing the App; re-exported here for its existing tests.
export { attrSelector, familySelector } from './utils/selector';

/**
 * Fingerprint what an import would put on screen: every person field and the
 * couple links, in an order-independent shape.
 *
 * F8: dedup used to match an open tab by title alone, so a *different* file
 * that happened to share a name was silently discarded. The fingerprint
 * covers the content the import creates — ids and labels included, since a
 * relabelled chart is a different chart to the genomic workbench and to the
 * solver — and the state built from the import never differs from the
 * fingerprint by anything the fingerprint omits: overrides start empty and
 * the config is clamped from the file, so neither is compared.
 */
export function importedChartFingerprint(persons: Person[], couples: string[]): string {
  const rows = persons.map((person) => [
    person.id,
    person.label,
    person.sex,
    person.affected,
    person.obligate_carrier,
    person.deceased,
    person.mother_id ?? null,
    person.father_id ?? null,
    person.generation ?? null,
    person.twin?.id ?? null,
    person.twin?.zygosity ?? null,
  ]);
  rows.sort((a, b) => {
    const first = JSON.stringify(a);
    const second = JSON.stringify(b);
    return first < second ? -1 : first > second ? 1 : 0;
  });
  // Couple keys are directional in storage (`a|b`); either order names the
  // same link, so canonicalise through `coupleKey` before comparing.
  const links = couples.map((key) => {
    const [a, b] = key.split('|');
    return a && b ? coupleKey(a, b) : key;
  });
  links.sort();
  return JSON.stringify({ persons: rows, couples: links });
}

/** Whether two casts are the same imported content (see the fingerprint). */
export function sameImportedContent(
  leftPersons: Person[],
  leftCouples: string[],
  rightPersons: Person[],
  rightCouples: string[],
): boolean {
  return (
    importedChartFingerprint(leftPersons, leftCouples) ===
    importedChartFingerprint(rightPersons, rightCouples)
  );
}

/**
 * The coalescing key for a config change: one key per control, named by the
 * fields the patch touches.
 *
 * All sliders used to share the key `'config'`, so pulling penetrance and
 * then phenocopy within 700 ms merged into one undo step that reverted
 * together. A pull of a single slider keeps one key (sorted field names),
 * so its own continuous change still coalesces — now together with the
 * gesture-session rule below.
 */
export function configHistoryKey(patch: Partial<SolverConfig>): string {
  const fields = Object.keys(patch).sort();
  return fields.length ? `config:${fields.join(',')}` : 'config';
}

/**
 * Whether a history push should replace the present entry instead of
 * recording a new undo step.
 *
 * Coalescing is by gesture, not by wall clock: while a session is in force
 * (`sessionAt` is set — a slider's first `input`, a drag's first move), moves
 * under the same key keep merging however long the pointer pauses, so one
 * drag is one undo step however slowly it is drawn. Outside a session the
 * old `<700ms` sliding window still applies, which is the fallback for the
 * changes that have no begin/end of their own. `sessionAt` is the session's
 * start stamp (0 is stored as `undefined` by callers: a stamp of exactly 0
 * is before any epoch a session could begin in).
 */
export function coalesce(
  lastKey: string | undefined,
  lastAt: number | undefined,
  key: string | undefined,
  now: number,
  sessionAt?: number,
): boolean {
  if (!key || lastKey !== key) return false;
  if (sessionAt !== undefined && sessionAt <= (lastAt ?? 0)) return true;
  return lastAt !== undefined && now - lastAt < 700;
}

/** One live gesture session for `pushHistory`: which key it is merging under, and when it began. */
export type HistorySession = { key: string; at: number };

/**
 * End every `move:` session (a canvas drag is over): a pointerup anywhere
 * means the drag that opened the session has released, so the next drag of
 * the same person opens its own session and its own undo step (FIX-C 1).
 * Without this, `coalesce` kept merging every later move of that person for
 * the tab's lifetime. Returns a copy so the caller's map is never mutated.
 */
export function endMoveSessions(
  sessions: ReadonlyMap<string, HistorySession>,
): Map<string, HistorySession> {
  const kept = new Map<string, HistorySession>();
  for (const [tabId, session] of sessions) {
    if (!session.key.startsWith('move:')) kept.set(tabId, session);
  }
  return kept;
}

/**
 * End the sessions held under one key (a text field blurred): typing under
 * `title`/`notes` coalesces by window while the field has focus, and the
 * blur is what ends that gesture — a session keyed session survives a blur
 * of a different control untouched (FIX-C 1). Returns the same map when no
 * session held the key, so callers can skip a state write.
 */
export function endHistorySessionKey(
  sessions: ReadonlyMap<string, HistorySession>,
  key: string,
): Map<string, HistorySession> {
  let held = false;
  for (const session of sessions.values()) {
    if (session.key === key) {
      held = true;
      break;
    }
  }
  if (!held) return sessions as Map<string, HistorySession>;
  const kept = new Map<string, HistorySession>();
  for (const [tabId, session] of sessions) {
    if (session.key !== key) kept.set(tabId, session);
  }
  return kept;
}

/**
 * Forget the coalescing window of every tab whose gesture session just ended.
 *
 * Ending a session drops it from the session map, but the tab's History still
 * remembers `lastKey`/`lastAt`: two drags (or Shift+Arrow nudges) of the same
 * person less than 700 ms apart then merged into one undo step, contradicting
 * "the next gesture opens its own step" (FIX-C 1). Tabs still in a session keep
 * their window. Returns the same map when no session ended.
 */
export function clearEndedSessionWindows<
  T extends { lastKey?: string; lastAt?: number; sessionAt?: number },
>(
  histories: Map<string, T>,
  before: ReadonlyMap<string, HistorySession>,
  after: ReadonlyMap<string, HistorySession>,
): Map<string, T> {
  let next = histories;
  for (const tabId of before.keys()) {
    if (after.has(tabId)) continue;
    const history = next.get(tabId);
    if (!history) continue;
    if (next === histories) next = new Map(histories);
    next.set(tabId, {
      ...history,
      lastKey: undefined,
      lastAt: undefined,
      sessionAt: undefined,
    });
  }
  return next;
}

/**
 * Whether the tab-strip persist must skip this write because the only change
 * since the last write came from adopting another window's strip (FIX-C 2).
 *
 * Window B holds tab T dirty; window A closes T clean. B's storage merge
 * keeps T (the dirty-survivor rule), and persisting the merged strip would
 * write T back over A's deliberate close — silently resurrecting it
 * everywhere. So after a merge the write-back is suppressed while storage
 * still holds exactly the raw value the merge was based on AND nothing local
 * intervened (`localEdit`, set by `commitChart`/`updateActiveTabId`; a
 * `setTabsNow` write ends it only when `tabsWriteEndsSuppression` calls it
 * a genuine edit — ephemeral sheet/selection patches and reconcile
 * adoptions never do, S3-1 — and a newer write from A also ends it: then
 * writing B's strip cannot resurrect T, because A's newer strip is what B
 * would merge against on the next storage event, and B's own tabs are
 * local-only drafts A never had). `null` storage (unreadable now) is not
 * suppression: the persist path's own unreadable/re-read guard governs
 * that case (S3-2). Pure, so the invariant is tested in `appHistory.test.ts`.
 */
export function tabsMergeWriteBackSuppressed(
  mergeBaseRaw: string | null,
  currentRaw: string | null,
  origin: string | null,
  localEdit?: boolean,
): boolean {
  if (localEdit) return false;
  if (origin !== 'merge') return false;
  return mergeBaseRaw !== null && currentRaw !== null && mergeBaseRaw === currentRaw;
}

/**
 * Whether a storage event must arm merge write-back suppression before any
 * identity early-return (FINAL-FIX-STORAGE 1).
 *
 * Arming compares the incoming raw tab value against the local serialized
 * signature — what `persistTabsNow` would write back for this window's
 * strip. They differ exactly when persisting would overwrite the other
 * window's value, and the merge where that matters most is the identity
 * one: the local dirty survivor alone differs, `mergeTabsFromStorage`
 * returns `local` itself, and the handler used to return before arming —
 * so the next persist (debounce/pagehide, even after an ephemeral
 * selectedId patch) wrote the survivor back over the deliberate close,
 * resurrecting the tab. A null incoming value arms nothing: there is no
 * raw base to suppress against (the persist path's own guards govern).
 * Pure, tested in `appHistory.test.ts`.
 */
export function shouldArmMergeSuppression(
  incomingRaw: string | null,
  localRaw: string | null,
): boolean {
  if (incomingRaw === null) return false;
  return incomingRaw !== localRaw;
}

/**
 * Whether a `focusout` ends the `notes` history session
 * (FINAL-FIX-STORAGE 3).
 *
 * The notebook editor lives in `.notebook`, outside the `.chart-head` /
 * `.inspector-column` scope the text-blur branch used — so the `notes`
 * session never ended and every note edit for the tab's lifetime coalesced
 * into ONE undo step. A focusout from anywhere inside `.notebook` is the
 * gesture's end: two separated note edits (leave the notebook, come back)
 * are two undo steps. Pure over the target's `closest`, tested in
 * `appHistory.test.ts`.
 */
export function notebookFocusOutEndsNotesSession(
  target: { closest: (selector: string) => unknown } | null | undefined,
): boolean {
  return Boolean(target && typeof target.closest === 'function' && target.closest('.notebook'));
}

/**
 * Whether a store read must be treated as unreadable, so no write path may
 * merge against it or persist over it (cycle-2 fix 1).
 *
 * `tooMany` is the readers' way of saying a stored chart past the person cap
 * was DROPPED from an otherwise readable store. That dropped entry still
 * exists in storage, so merging this window's store with the readable one
 * and persisting would silently overwrite the protected over-cap chart -
 * exactly what the `unreadable` refusal exists to prevent. The tabs reader's
 * `dropped` says the same about any other entry it refused (a non-array
 * cast, a tab whose normalisation threw): its neighbours boot, but nothing
 * may be written over the store that still holds it. Every write path that
 * re-reads storage therefore treats both identically to `unreadable`: set
 * the unreadable flag and refuse the write. Pure over the readers' result
 * shapes, so the rule is tested in `appHistory.test.ts`.
 */
export function storeReadProtected(
  read: { status: string; tooMany?: boolean; dropped?: boolean },
): boolean {
  return (
    read.status === 'unreadable' ||
    (read.status === 'ok' && (read.tooMany === true || read.dropped === true))
  );
}

/**
 * Whether Ctrl+K may toggle the command palette.
 *
 * The palette is itself a modal, so it may close itself, but it must never
 * open on top of another dialog (two aria-modal dialogs, two focus traps, one
 * Escape closing both). A workspace dialog is read from the DOM, not shell
 * state. Pure, tested in `appHistory.test.ts`.
 */
export function mayTogglePalette(
  modalOpen: boolean,
  paletteOpen: boolean,
  workspaceDialogOpen: boolean,
): boolean {
  return (!modalOpen || paletteOpen) && !workspaceDialogOpen;
}

/**
 * Whether a person patch would change anything.
 *
 * An `undefined` field is absence, not a value: it must not count as a change,
 * or a caller building a patch object with optional keys would push history for
 * nothing. Pure, tested in `appHistory.test.ts`.
 */
export function personPatchChanges(person: Person, patch: Partial<Person>): boolean {
  return Object.entries(patch).some(
    ([field, value]) => value !== undefined && person[field as keyof Person] !== value,
  );
}

/**
 * A tab whose saved chart was deleted: it stays open as a draft.
 *
 * Clearing `familyId` alone left it reading clean, so its next close dropped
 * the only copy without a prompt. `familyDeleted` marks it dirty until it is
 * saved again. Pure, tested in `appHistory.test.ts`.
 */
export function detachedAfterFamilyDelete(tab: FamilyTab, familyId: string): FamilyTab {
  return tab.familyId === familyId ? { ...tab, familyId: null, familyDeleted: true } : tab;
}

/**
 * The undo histories that still belong to an open tab.
 *
 * A tab closed by another window is dropped from the strip by a merge, but
 * its history entry used to stay: every entry counts as a workbench holder,
 * so the lease renewed forever and the map grew for the window's lifetime.
 * Returns the input map itself when nothing was closed.
 */
export function openTabHistories<T>(
  histories: Map<string, T>,
  openTabs: { id: string }[],
): Map<string, T> {
  const open = new Set(openTabs.map((tab) => tab.id));
  if ([...histories.keys()].every((tabId) => open.has(tabId))) return histories;
  const kept = new Map<string, T>();
  for (const [tabId, history] of histories) {
    if (open.has(tabId)) kept.set(tabId, history);
  }
  return kept;
}

/**
 * The active tab after adopting another window's tab strip (cycle-2 fix 2):
 * the fallback for an active tab the merge dropped (closed elsewhere),
 * or the active tab itself when it survived.
 *
 * Pure, so the adoption rule is tested in `appHistory.test.ts`. Adopting
 * the fallback is NOT a local edit - it is part of the merge - so the
 * merge handler sets it through `setActiveTabAfterMerge`, which leaves
 * `origin`/`localEdit` untouched. Routing it through `updateActiveTabId`
 * would mark a local edit and end the write-back suppression, letting the
 * next persist write the merged strip back over the deliberate close and
 * resurrect the closed tab.
 */
export function activeTabAfterMerge(
  activeTabId: string | null,
  tabs: { id: string }[],
): string | null {
  if (!activeTabId) return null;
  return tabs.some((tab) => tab.id === activeTabId) ? activeTabId : (tabs[0]?.id ?? null);
}

/**
 * Whether an arrow key's `keyup` ends a keyboard nudge's history session
 * (cycle-2 fix 4): a Shift+Arrow nudge pushes under `move:<id>`, but the
 * session only ever ended at pointerup, so it lived for the tab's lifetime.
 * While the key is held, keydown repeats keep arriving under the live
 * session and coalesce; the keyup at release ends it, so a later separate
 * nudge - or a pointer drag of the same person - opens its own step.
 * Any other key's keyup ends nothing. Pure, tested in `appHistory.test.ts`.
 *
 * An arrow released over a text field (`inTextField` — the same typing
 * guard the global keydown uses) ends nothing (S3-3): the user is typing,
 * and releasing an arrow there must not split the step of a pointer drag
 * still in progress in the canvas. The one-argument form keeps the
 * cycle-2 behavior for keyups outside any field.
 */
export function keyupEndsMoveSession(key: string, inTextField?: boolean): boolean {
  if (inTextField) return false;
  return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown';
}

/**
 * Whether a tab-strip write is this window's own edit, strong enough to end
 * a merge write-back suppression (S3-1).
 *
 * The suppression armed by the cross-window merge (`tabsMergeWriteBackSuppressed`)
 * skips writing the merged strip back over the close that caused it. Only
 * genuine local edits may disarm it: chart content (`chartSignature` plus
 * title), the tab's saved identity (`familyId`, `familyDeleted`,
 * `baseline`), and strip membership (open/close). The sheet never votes:
 * its sheet-only writer is the silent auto-fit below, which must not
 * disarm a suppression, and a deliberate paper-size grow arrives through
 * `commitChart`, which flips the origin itself. Ephemeral patches —
 * selection and focused mode — which `chartSignature` deliberately
 * excludes because two windows
 * legitimately disagree about them — and no-op writes (same content, a
 * fresh array) must NOT flip the origin: after a merge they are exactly the
 * sheet auto-fit / selection traffic that used to resurrect a tab closed
 * elsewhere.
 *
 * A write that only ADOPTS storage state (the family-reconcile path: a
 * rename mirrored into a clean tab's title+baseline, or a deleted family
 * detached) is declared with `adopted` and never ends the suppression,
 * whatever its shape: judging by content alone cannot tell an adopted
 * rename from a locally typed one. When unsure, preserve suppression — a
 * missed persist self-heals on the next genuine edit, a wrongful persist
 * resurrects a closed tab. Pure, tested in `appHistory.test.ts`.
 */
export function tabsWriteEndsSuppression(
  before: FamilyTab[],
  after: FamilyTab[],
  adopted = false,
): boolean {
  if (adopted) return false;
  if (before === after) return false;
  if (before.length !== after.length) return true;
  const beforeById = new Map(before.map((tab) => [tab.id, tab]));
  for (const tab of after) {
    const previous = beforeById.get(tab.id);
    if (!previous) return true;
    if (
      previous.title !== tab.title ||
      previous.familyId !== tab.familyId ||
      previous.familyDeleted !== tab.familyDeleted ||
      previous.baseline !== tab.baseline ||
      chartSignature(previous) !== chartSignature(tab)
    ) {
      return true;
    }
  }
  return false;
}

/** The report shown before the first solve, and after a tab switch. */
const EMPTY_REPORT: AnalysisReport = {
  schemaVersion: 1,
  modes: [],
  warnings: [],
  individuals: [],
  modelPosterior: [],
  targetModelPosterior: [],
};

/**
 * A fresh person id.
 *
 * An id must never be handed out twice, even after its person is deleted:
 * genomic calls, summaries and declared dosages are stored under it, so a
 * reused id would inherit the dead person's data. The numeric prefix keeps ids
 * readable; the random suffix is what makes them unique.
 */
function uniqueId(persons: Person[]): string {
  const used = new Set(persons.map((p) => p.id));
  let index = 1;
  // Ids are `n<index>-<suffix>`, so the prefix is what has to be free: an exact
  // match alone would hand out `n1-…` forever, and a deleted person's prefix
  // would come back even though their stored calls are still under it.
  while (persons.some((p) => p.id === `n${index}` || p.id.startsWith(`n${index}-`))) index += 1;
  const cryptoApi = globalThis.crypto;
  for (;;) {
    const suffix =
      cryptoApi && typeof cryptoApi.randomUUID === 'function'
        ? cryptoApi.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
    const id = `n${index}-${suffix}`;
    if (!used.has(id)) return id;
  }
}

function nextLabel(persons: Person[], generation: number): string {
  const prefix = `${roman(generation + 1)}-`;
  let max = 0;
  for (const p of persons) {
    if (!p.label.startsWith(prefix)) continue;
    const n = Number.parseInt(p.label.slice(prefix.length), 10);
    if (Number.isFinite(n)) max = Math.max(max, n);
  }
  return `${prefix}${max + 1}`;
}

/** True on a touch device, where focusing a field pops the keyboard. */
function isCoarsePointer(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(pointer: coarse)').matches;
}

/**
 * Whether a key event comes from text entry.
 *
 * A focused range (or checkbox/radio/button) input is not a text field: it has
 * no caret and no native undo to protect, and treating it as typing swallowed
 * Ctrl+Z right after a slider pull. Everything else in the old guard is text.
 */
export function isTextEntryTarget(target: HTMLElement | null): boolean {
  if (!target || typeof target.closest !== 'function') return false;
  if (target.closest('textarea, select, [contenteditable="true"]')) return true;
  const input = target.closest('input') as HTMLInputElement | null;
  if (!input) return false;
  return !['range', 'checkbox', 'radio', 'button'].includes(input.type);
}

/**
 * Keep auto-generated roman labels in step with a person's generation.
 *
 * The suffix is not carried over blindly: a parent-link edit can move this
 * person into a generation where their old number is already taken, which used
 * to leave two nodes reading "II-1". The lowest free suffix wins instead.
 */
function relabelToGeneration(persons: Person[], id: string): Person[] {
  const person = persons.find((p) => p.id === id);
  if (!person) return persons;
  const match = /^([IVX]+)-(\d+)$/.exec(person.label);
  if (!match) return persons;
  const generation = computeGenerations(persons).get(id) ?? 0;
  const prefix = `${roman(generation + 1)}-`;
  const used = new Set(persons.filter((p) => p.id !== id).map((p) => p.label));
  let suffix = Number.parseInt(at(match, 2), 10);
  if (!Number.isFinite(suffix) || suffix < 1) suffix = 1;
  while (used.has(`${prefix}${suffix}`)) suffix += 1;
  const label = `${prefix}${suffix}`;
  if (label === person.label) return persons;
  return persons.map((p) => (p.id === id ? { ...p, label } : p));
}

function chartStateOf(tab: FamilyTab): ChartState {
  return {
    persons: tab.persons,
    couples: tab.couples,
    config: tab.config,
    focusedMode: tab.focusedMode,
    overrides: tab.overrides,
    selectedId: tab.selectedId,
    notes: tab.notes,
    declaredMarkers: tab.declaredMarkers,
    weighByQuality: tab.weighByQuality,
  };
}

/** A deep-enough copy for a history entry. */
function snapshotOf(tab: FamilyTab): Snapshot {
  return {
    persons: clone(tab.persons),
    couples: [...tab.couples],
    config: { ...tab.config },
    focusedMode: tab.focusedMode,
    overrides: { ...tab.overrides },
    selectedId: tab.selectedId,
    notes: tab.notes,
    declaredMarkers: clone(tab.declaredMarkers),
    weighByQuality: tab.weighByQuality,
    title: tab.title,
    sheet: tab.sheet,
    presetId: tab.presetId,
    familyId: tab.familyId,
    workbenchId: tab.workbenchId,
    baseline: {
      ...tab.baseline,
      persons: clone(tab.baseline.persons),
      couples: [...tab.baseline.couples],
      config: { ...tab.baseline.config },
      overrides: { ...tab.baseline.overrides },
      declaredMarkers: clone(tab.baseline.declaredMarkers ?? []),
    },
  };
}

export default function App() {
  // --- Open tabs ------------------------------------------------------------
  // Storage is read once at boot. An unreadable value starts a fresh chart but
  // is never written over: the flag below keeps the autosave away from it
  // until the user explicitly resets it.
  const [tabsBoot] = useState(() => {
    const storage = defaultStorage();
    let raw: string | null = null;
    try {
      raw = storage?.getItem(TABS_STORE_KEY) ?? null;
    } catch {
      // The read below reports the unreadable store; there is no raw to keep.
      raw = null;
    }
    const read = readTabsFrom(storage);
    return {
      ...bootTabs(read),
      // The ids storage actually held at boot, in strip order. A fresh chart
      // started over an absent (or unreadable) store was never synced, so the
      // write path knows it may publish it.
      syncedIds: new Set(
        read.status === 'ok' ? read.tabs.map((tab) => tab.id) : [],
      ) as ReadonlySet<string>,
      // The exact value those ids came from: the first persist can then tell
      // "nothing changed in storage" from "another window wrote since boot".
      raw,
    };
  });
  const [tabs, setTabs] = useState<FamilyTab[]>(tabsBoot.tabs);
  /** Stored tabs exist that this build could not read: do not save over them. */
  const [tabsUnreadable, setTabsUnreadable] = useState(tabsBoot.unreadable || tabsBoot.tooMany);
  /**
   * The tab ids that were in this window's strip at the last sync, in strip
   * order (a Set iterates in insertion order). The write path uses it to tell
   * "closed elsewhere" from "opened here since the last write", and a reorder
   * from a stale layout. Updated after a successful persist, after adopting a
   * storage event, and at boot.
   */
  const syncedTabIds = useRef<ReadonlySet<string>>(tabsBoot.syncedIds);
  /** Locally closed ids, kept until storage no longer lists them. */
  const closedTabIds = useRef<ReadonlySet<string>>(new Set());
  /**
   * The last tabs value this window read or wrote, with its parsed strip.
   * `persistTabsNow` re-reads the whole store on every flush just to merge;
   * when storage still holds exactly this string, the parse is skipped.
   */
  const tabsReadCache = useRef<TabsReadCache | null>(null);
  /**
   * The exact tabs raw value storage held when this window last read or wrote
   * it. A persist whose fresh read still matches has no remote change to
   * merge against: the stored strip is this window's own older value, and
   * letting it win over a clean local tab would revert a preset loaded in
   * place or a chart just saved. Updated after a successful write and when the
   * storage listener adopts a remote value; never when a write is refused.
   */
  const lastStorageRaw = useRef<string | null>(tabsBoot.raw);
  const [activeTabId, setActiveTabId] = useState<string | null>(() =>
    resolveActiveTabId(tabs, loadActiveTabId()),
  );

  // --- The saved-chart library ---------------------------------------------
  /**
   * The library as this window knows it, plus the tombstones of deletions.
   *
   * It is not written to storage directly: every write merges with the
   * persisted store first, because another window may have added, renamed or
   * deleted a family since this window read it. Whole-array
   * last-writer-wins would erase that other window's work.
   */
  const [familyBoot] = useState(() => bootFamilyStore(readFamilyStoreFrom(defaultStorage())));
  const [familyStore, setFamilyStore] = useState<FamilyStore>(familyBoot.store);
  /**
   * Stored library data exists that this build could not read (damaged JSON,
   * or a store a newer build wrote). The app keeps it untouched: no write-back,
   * no tab reconciliation, and saves are refused until the user resets it.
   */
  const [familyUnreadable, setFamilyUnreadable] = useState(familyBoot.unreadable || familyBoot.tooMany);
  const families = familyStore.families;
  /** What the unreadable-storage banner says, or null when there is nothing to say. */
  const unreadableStoreText = familyUnreadable
    ? tabsUnreadable
      ? 'Saved charts and open tabs in this browser could not be read (they may be damaged or from a newer version). Nothing has been overwritten. Resetting starts a fresh library; charts on screen stay open as unsaved copies.'
      : 'Saved charts in this browser could not be read (they may be damaged or from a newer version). Nothing has been overwritten, and saving is paused. Resetting starts a fresh library; open charts stay open as unsaved copies.'
    : tabsUnreadable
      ? 'Open tabs in this browser could not be read (they may be damaged or from a newer version). Nothing has been overwritten, and tabs are not being saved. Resetting starts from the chart on screen.'
      : null;
  /**
   * The latest library list, for callbacks that outlive their render.
   *
   * A release re-checks its holders after `await store.ready()`, by which time
   * a save or a cross-window merge may have changed the library. Planning with
   * the families of the render that started the release would detach a
   * workbench that a newly saved family now uses.
   */
  const familiesRef = useRef(families);
  // Written after commit, never during render: a render can be discarded, and
  // the ref must not keep a library that was never shown.
  useLayoutEffect(() => {
    familiesRef.current = families;
  }, [families]);
  /**
   * A refused localStorage write. One notice, kept until dismissed: every
   * keystroke would fail while storage is full, and a toast per edit would be
   * noise rather than a warning.
   */
  const [storageNotice, setStorageNotice] = useState<'hidden' | 'shown' | 'dismissed'>('hidden');
  /**
   * Whether the automatic writes are currently failing, kept apart from the
   * banner above. The banner can be dismissed; this cannot, until a write
   * actually succeeds again. The notebook reads this, not the banner.
   */
  const [persistFailures, setPersistFailures] = useState(NO_PERSIST_FAILURES);
  const storageFailed = anyPersistFailed(persistFailures);
  /**
   * The persisted library's workbench holders, for lease renewal.
   *
   * Renewal runs on every tab change (each pointer move of a drag), and
   * `readFamilyStore` normalises every family, notes included. The cache is
   * invalidated when this window's library changes or another window writes,
   * so a drag re-reads nothing.
   */
  const familyHolders = useMemo(
    () => createHolderCache(() => readFamilyHolders(defaultStorage())),
    [],
  );
  useEffect(() => {
    familyHolders.invalidate();
  }, [familyStore, familyHolders]);
  /**
   * Sync the library with other windows.
   *
   * A `storage` event fires only in the windows that did not write, which is
   * exactly the stale ones. Merging by id/updatedAt (and honouring tombstones)
   * pulls in their additions, renames and deletions without dropping this
   * window's unsaved-in-memory changes.
   */
  useEffect(() => {
    const storage = defaultStorage();
    const onStorage = (event: StorageEvent) => {
      // `storage` fires for sessionStorage too. A sessionStorage.clear() from
      // another context would otherwise wipe the saved library and write an
      // empty store back.
      const action = familyStorageEventAction(event, storage);
      if (action === 'ignore') return;
      familyHolders.invalidate();
      if (action === 'clear') {
        // The whole origin's localStorage was cleared elsewhere.
        setFamilyStore(emptyFamilyStore());
        // Nothing unreadable is left to protect.
        setFamilyUnreadable(false);
        return;
      }
      const read = readFamilyStore(event.newValue);
      // A value this build cannot read (a newer version, damaged data), or one
      // holding an over-cap chart it dropped (`tooMany`), is not an empty
      // library: keep what this window has and leave storage alone.
      if (storeReadProtected(read)) {
        setFamilyUnreadable(true);
        return;
      }
      setFamilyUnreadable(false);
      setFamilyStore((current) =>
        mergeFamilyStores(current, read.status === 'ok' ? read.store : emptyFamilyStore()),
      );
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  // The store always mirrors the state above. Writing it from each action
  // instead let a fast second action persist the previous array, which is how
  // a pin could vanish from storage while the rail still showed it. The write
  // is a merge with storage, never this window's array alone: a stale window
  // must not erase another window's family or resurrect a deleted one.
  useEffect(() => {
    // Storage holds a library this build cannot read: writing the in-memory
    // one back would destroy it. Only the explicit reset clears this flag.
    if (familyUnreadable) return;
    const storage = defaultStorage();
    // Re-read here, not just at boot: another window may have written an
    // unreadable store since. Discovering it now stops this write too.
    const read = readFamilyStoreFrom(storage);
    // `tooMany` protects too: the readable store has the over-cap entry
    // dropped, and merging + persisting over it would erase that chart.
    if (storeReadProtected(read)) {
      setFamilyUnreadable(true);
      return;
    }
    const persisted = read.status === 'ok' ? read.store : emptyFamilyStore();
    const merged = mergeFamilyStores(familyStore, persisted);
    const activeId =
      activeTab?.familyId && merged.families.some((family) => family.id === activeTab.familyId)
        ? activeTab.familyId
        : merged.activeId;
    // Tombstones are pruned only here, on the write path: the merge keeps every
    // one it is given, but a deletion no window can still remember does not
    // need to be re-serialised forever. See TOMBSTONE_TTL_MS for the tradeoff.
    const pruned = pruneDeleted(merged);
    const stored = persistFamilyStore({ ...pruned, activeId }, storage);
    setPersistFailures((current) => recordPersist(current, 'families', stored));
    if (!stored) {
      setStorageNotice((current) => (current === 'dismissed' ? current : 'shown'));
    }
    // Only adopt the pruned copy once it is what storage holds: after a refused
    // write the persisted tombstones are still there, and dropping them in
    // memory would merge them back on the next pass, forever.
    if (stored) {
      if (pruned !== familyStore) setFamilyStore(pruned);
    } else if (merged !== familyStore) {
      setFamilyStore(merged);
    }
    // `activeTab` is read for its familyId only, to keep that family active in
    // the merged store. Depending on it would re-run this whole read-merge-write
    // on every tab switch and selection change; the stored active id is a
    // convenience pointer, and the next real library change writes it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [familyStore, familyUnreadable]);

  const [notice, setNotice] = useState<Notice | null>(null);
  /**
   * Stored charts whose person ids cannot form an unambiguous couple key.
   *
   * Import refuses such ids now, but a library written by an older build can
   * still hold them. The charts stay usable; their partner links may just be
   * wrong, which is what the one-time notice says.
   */
  const ambiguousStoredIds = useMemo(() => {
    const bad = new Set<string>();
    for (const family of families) {
      for (const id of ambiguousPersonIds(family.persons)) bad.add(id);
    }
    for (const tab of tabs) {
      for (const id of ambiguousPersonIds(tab.persons)) bad.add(id);
    }
    return [...bad].sort();
  }, [families, tabs]);
  const warnedStoredIds = useRef(new Set<string>());
  useEffect(() => {
    const fresh = ambiguousStoredIds.filter((id) => !warnedStoredIds.current.has(id));
    if (!fresh.length) return;
    for (const id of fresh) warnedStoredIds.current.add(id);
    setNotice({
      text: `Stored chart ids ${fresh
        .slice(0, 3)
        .map((id) => `“${id}”`)
        .join(', ')}${
        fresh.length > 3 ? ` and ${fresh.length - 3} more` : ''
      } contain “|”, whitespace or the id “0”, so partner links for them may be wrong. Re-import the chart with simple ids.`,
      kind: 'error',
    });
  }, [ambiguousStoredIds]);
  const [exportOpen, setExportOpen] = useState(false);
  const [theme, setTheme] = useState<ThemePreference>(() => readThemePreference());
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  /** Why the prompt could not save, shown inside it until it is retried. */
  const [savePromptError, setSavePromptError] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<SavedFamily | null>(null);
  const [renameName, setRenameName] = useState('');
  const [renameError, setRenameError] = useState('');
  const [zoomMode, setZoomMode] = useState(false);
  const [targetPartnerId, setTargetPartnerId] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** Command ids run from the palette, most recent first. */
  const [recentCommandIds, setRecentCommandIds] = useState<string[]>([]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [linkSource, setLinkSource] = useState<string | null>(null);
  const [linkTarget, setLinkTarget] = useState<{ a: string; b: string } | null>(null);
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [notebookOpen, setNotebookOpen] = useState(false);

  // Undo and redo belong to the chart, so each tab keeps its own history.
  const histories = useRef(new Map<string, History>());

  /**
   * Rewrite the title every undo entry of one tab restores.
   *
   * A rename outside `commitChart` (the library's Rename dialog, or a rename
   * adopted from another window) changes the tab and its baseline but leaves
   * the history snapshots carrying the old title. The next Ctrl+Z would then
   * spread an old Snapshot back over the tab, reverting the visible title
   * while `familyId` still names the renamed family, and a later save would
   * write the old name over the rename.
   */
  const retitleHistory = (tabId: string, title: string) => {
    const history = histories.current.get(tabId);
    if (!history) return;
    const withTitle = (entry: Snapshot): Snapshot => ({
      ...entry,
      title,
      baseline: { ...entry.baseline, title },
    });
    histories.current.set(tabId, {
      ...history,
      past: history.past.map(withTitle),
      present: withTitle(history.present),
      future: history.future.map(withTitle),
      lastKey: undefined,
      lastAt: undefined,
    });
  };

  /**
   * The next `persons` change came from undo/redo: the snapshot restores the
   * sheet too, so the auto-fit effect must not grow it straight back.
   */
  const suppressSheetFit = useRef(false);
  /** Tabs whose sheet the user deliberately enlarged, so auto-fit leaves it alone. */
  const manuallyGrown = useRef(new Set<string>());

  /** Forget undo history for tabs a merge closed; keep every open one. */
  const pruneClosedHistories = (openTabs: FamilyTab[]) => {
    histories.current = openTabHistories(histories.current, openTabs);
  };

  const svgRef = useRef<SVGSVGElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const chartNameRef = useRef<HTMLButtonElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const exportTriggerRef = useRef<HTMLButtonElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  /**
   * The last element focused outside a dialog.
   *
   * A dialog with an autofocused field steals focus before the modal effect
   * runs, so reading `document.activeElement` there would restore focus to the
   * dialog's own input (or to nothing). Listening for focus keeps the opener.
   */
  const lastOutsideFocus = useRef<HTMLElement | null>(null);
  /**
   * The saved-chart row a Rename was opened from, by family id.
   *
   * Opening Rename from the row's context menu puts focus on the portalled
   * menu item, so that item is what `lastOutsideFocus` holds — and it unmounts
   * the moment the dialog opens, leaving the restore nothing to focus (the
   * next Tab restarted at the top of the page). The row's `.family-open`
   * button is the element the user was actually on; it is resolved by id at
   * restore time (the same lookup the inline delete-confirm Escape uses),
   * because the button re-renders with the library while the dialog is open.
   * Set only for a Rename opened from a library row; a null id leaves the
   * tracked opener as the sole restore target.
   */
  const renameRestoreFamilyId = useRef<string | null>(null);
  const titleCancel = useRef(false);
  /** Enter, blur and Escape can overlap; only the first one should count. */
  const titleFinishing = useRef(false);
  /** Enter/Escape ended the inline rename: focus returns to the chart-name button. */
  const titleFocusReturn = useRef(false);

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  const persons = activeTab?.persons ?? [];
  const couples = activeTab?.couples ?? [];
  const [workspace, setWorkspace] = useState<Workspace>('Pedigree');
  const [canvasHintHidden, setCanvasHintHidden] = useState(false);
  useEffect(() => {
    // Switching workspaces starts at the top of the new one, not wherever the
    // previous workspace's scroller happened to be.
    document
      .querySelectorAll<HTMLElement>('.workspace')
      .forEach((element) => {
        element.scrollTop = 0;
      });
  }, [workspace]);
  /** Workspaces visited once stay mounted; their chunks load on first visit. */
  const [visitedWorkspaces, setVisitedWorkspaces] = useState<Set<Workspace>>(
    () => new Set<Workspace>(['Pedigree']),
  );
  useEffect(() => {
    setVisitedWorkspaces((current) => {
      if (current.has(workspace)) return current;
      const next = new Set(current);
      next.add(workspace);
      return next;
    });
  }, [workspace]);
  const [importOpen, setImportOpen] = useState(false);
  // Genomics and Inheritance belong to the chart, not to the browser: person ids
  // are local to a chart, so a marker declared for one family must not appear as
  // evidence for the next one. The workbench id rides with the tab and is saved
  // with the chart.
  const genomics = useGenomics(activeTab?.workbenchId ?? 'no-chart', persons);
  // A marker becomes evidence only once the user says which allele is the
  // disease allele. The app never infers that from frequency or annotation.
  /** Markers declared as evidence for this chart, in the order they were added. */
  const declaredMarkers = activeTab?.declaredMarkers ?? EMPTY_MARKERS;
  const setDeclaredMarkers = (next: DeclaredMarker[]) => {
    // Declaring evidence changes the report, so it goes through history: it
    // must make the chart dirty and be undoable like any other edit.
    commitChart({ declaredMarkers: next });
  };
  /** Weigh every call by the quality it was reported with, not one batch rate. */
  const weighByQuality = activeTab?.weighByQuality ?? false;
  const setWeighByQuality = (next: boolean) => {
    commitChart({ weighByQuality: next });
  };
  /**
   * Declared evidence, kept with the question it answers.
   *
   * Reading the calls is asynchronous, so a result can outlive the chart that
   * asked for it. Storing the key it was read for lets the app ignore a result
   * that no longer matches the active chart, instead of applying one family's
   * calls to another's people.
   */
  const [declaredEvidence, setDeclaredEvidence] = useState<{
    key: string;
    evidence: DeclaredEvidence;
  }>({ key: '', evidence: EMPTY_EVIDENCE });
  const declaredEvidenceKey = useMemo(
    () =>
      JSON.stringify({
        scope: genomics.scope,
        markers: declaredMarkers,
        weighByQuality,
      }),
    [genomics.scope, declaredMarkers, weighByQuality],
  );
  /** The collected evidence only while it still describes this chart. */
  const evidence = declaredEvidence.key === declaredEvidenceKey
    ? declaredEvidence.evidence
    : EMPTY_EVIDENCE;
  /**
   * Dosage tables keyed by marker id.
   *
   * The declared list and the tables are read at different times, so position
   * is not an identity: a marker must only ever show the table read for it.
   */
  const dosageByMarker = useMemo(() => {
    const byMarker = new Map<string, DosageTable>();
    evidence.requests.forEach((request, at) => {
      const table = evidence.tables[at];
      if (table) byMarker.set(request.markerId, table);
    });
    return byMarker;
  }, [evidence]);
  const config = activeTab?.config ?? EMPTY_CONFIG;
  const focusedMode = activeTab?.focusedMode ?? 'AutosomalDominant';
  const overrides = activeTab?.overrides ?? EMPTY_OVERRIDES;
  const sheet = activeTab?.sheet ?? null;
  const selectedId = activeTab?.selectedId ?? null;
  const dirty = activeTab ? isTabDirty(activeTab) : false;
  const history = activeTabId ? histories.current.get(activeTabId) : undefined;

  const [backend, setBackend] = useState<SolverBackend>(solverBackend());
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      if (cancelled) return;
      void loadSolver().then((resolved) => {
        if (!cancelled) setBackend(resolved);
      });
    };
    // Fetch and compile the Wasm solver once the browser is idle, instead of
    // competing with fonts and the first chart paint on mount.
    const idle = (window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    }).requestIdleCallback;
    if (typeof idle === 'function') {
      const handle = idle(load, { timeout: 2000 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback?.(handle);
      };
    }
    const timer = window.setTimeout(load, 1200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  // Dosages for every declared marker. Kept separate from the solver effect so a
  // slow store read cannot block the pedigree from painting.
  useEffect(() => {
    const key = declaredEvidenceKey;
    // The same result under the same key is not a change: without this, an
    // empty chart (whose marker list is a fresh [] each render) would store a
    // new object every time and the effect would re-run forever.
    const keep = (next: DeclaredEvidence) =>
      setDeclaredEvidence((current) =>
        current.key === key && current.evidence === next ? current : { key, evidence: next },
      );
    if (declaredMarkers.length === 0) {
      keep(EMPTY_EVIDENCE);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const collected = await collectDeclaredEvidence(genomics.store, declaredMarkers, {
          weighByQuality,
          // The chart knows each person's sex; without it a homozygous female
          // X call in a haplotype group is read as a hemizygous male's.
          sexOf: (personId) => persons.find((person) => person.id === personId)?.sex,
        });
        if (!cancelled) {
          keep(collected);
          // A transient failure followed by a good read must not leave its
          // error notice up: clear only the sentence this effect posted.
          setNotice((current) =>
            current?.text === DECLARED_EVIDENCE_READ_FAILED ? null : current,
          );
        }
      } catch (error) {
        if (cancelled) return;
        console.warn('A declared marker could not be read as evidence.', error);
        // Keep the previous entry instead of storing EMPTY_EVIDENCE under this
        // key: empty is a solved answer ("no marker evidence"), the failed read
        // is unknown. The old entry stays gated by its own key, so it cannot
        // leak into this chart; the notice says the calls were not used.
        setNotice({ text: DECLARED_EVIDENCE_READ_FAILED, kind: 'error' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [declaredEvidenceKey, declaredMarkers, weighByQuality, genomics.store, genomics.dataset, persons]);

  // The report follows the active tab. What the chart shows about each model
  // (verdict, likelihood, posteriors, conflicts) does not depend on which
  // person is selected, so that solve is cached per chart and the selection
  // only recomputes the target and couple sections. The chart solve goes to a
  // worker on large pedigrees; the selection-only solve is a fraction of it.
  const baseReportRef = useRef<{ hash: string; report: AnalysisReport; engine: SolverBackend } | null>(null);
  const targetReportRef = useRef<{ hash: string; report: AnalysisReport; engine: SolverBackend } | null>(null);
  /** The selection hash currently on screen, so a cached report is not re-applied. */
  const shownRef = useRef<string | null>(null);
  /**
   * The shape of the last solve this effect acted on, split from the config.
   *
   * A change that keeps the structure and only moves a config value is a
   * slider pull: it gets lean updates while it keeps moving, then one full
   * solve when it settles. Everything else keeps the full path.
   */
  const lastSolveKeyRef = useRef<{
    structure: string;
    config: string;
    /** Everything but the cast: selection, couples, evidence, tab. */
    context: string;
  } | null>(null);
  /** Solver-relevant fields of the last render, to spot a label-only keystroke. */
  const personGeneticsRef = useRef<string | null>(null);
  /** Bumped for every lean request and every committed full report; older lean replies are dropped. */
  const leanSeqRef = useRef(0);
  // The report belongs to the tab that produced it: after a tab switch the old
  // one describes another family, whose person ids may collide.
  const [reportState, setReportState] = useState<{
    tabId: string | null;
    report: AnalysisReport;
    /** The selection this report was solved for, so it cannot be shown under another. */
    selectedId: string | null;
    targetPartnerId: string | null;
    /** Which engine produced this report (a worker can answer differently from the main thread). */
    engine: SolverBackend;
  }>({
    tabId: null,
    report: EMPTY_REPORT,
    selectedId: null,
    targetPartnerId: null,
    engine: solverBackend(),
  });
  /**
   * The tab whose last solve failed.
   *
   * Kept apart from the report: the first solve can fail before any report
   * exists, and a report solved for another chart must not be relabelled.
   */
  const [solveFailure, setSolveFailure] = useState(NO_SOLVE_FAILURE);
  /** The last failure was the worker's deadline, not a generic solve error. */
  const [solveDeadline, setSolveDeadline] = useState(false);
  /** Bumped by Retry to re-run the solve effect after a failure. */
  const [solveAttempt, setSolveAttempt] = useState(0);
  const report = reportState.tabId === activeTabId ? reportState.report : EMPTY_REPORT;
  /** The report on screen is for this tab, and a later solve failed. */
  const reportIsStale = isReportStale(solveFailure, activeTabId);
  /**
   * The engine behind what is on screen.
   *
   * A worker solve can use the TypeScript engine while the main thread's Wasm
   * module loaded fine, so the footer must read the report's engine, not the
   * main thread's backend. Before the first report for this tab, the backend
   * is all there is to name.
   */
  const displayedEngine: SolverBackend =
    reportState.tabId === activeTabId && reportState.report.modes.length > 0
      ? reportState.engine
      : backend;
  /** True only while the report on screen belongs to the current selection. */
  const reportMatchesSelection =
    reportState.tabId === activeTabId &&
    reportState.selectedId === selectedId &&
    reportState.targetPartnerId === targetPartnerId;
  const [isComputing, setIsComputing] = useState(false);
  /**
   * A solve the user cancelled.
   *
   * The effect's cleanup already drops a late worker reply; this flag makes the
   * re-run that the cancel button triggers a no-op instead of starting the same
   * solve again. It resets on that re-run, so the next edit solves normally.
   */
  const solveCancelled = useRef(false);

  useEffect(() => {
    if (!activeTabId) return;
    if (solveCancelled.current) {
      solveCancelled.current = false;
      setIsComputing(false);
      return;
    }
    // Everything that changes the per-mode evidence, without the selection.
    const baseHash = JSON.stringify({
      // The report belongs to one tab: two tabs with identical content must
      // still not reuse each other's report, because a switch to the second
      // one would leave the UI with no report for it.
      tab: activeTabId,
      // Which engine answered is part of the result: a late Wasm load must
      // re-solve, and a retired module must not keep the old label.
      backend,
      p: persons,
      c: couples,
      cf: config,
      e: evidence.records,
    });
    // The target and couple sections are the only selection-dependent part.
    const selectionHash = JSON.stringify({ baseHash, t: selectedId, tp: targetPartnerId });

    // A pull that only moves a config value is not a new chart: while it keeps
    // moving it gets lean updates, and the full solve waits for it to settle.
    // Everything else (structure, selection, tab, evidence, a backend change)
    // keeps the full path.
    const structureKey = JSON.stringify({
      tab: activeTabId,
      p: persons,
      c: couples,
      e: evidence.records,
      t: selectedId,
      tp: targetPartnerId,
    });
    const configKey = JSON.stringify(config);
    // Only genetic fields change the answer; a label keystroke should not run a
    // full solve on every character, so it waits briefly for typing to settle
    // while the chart still repaints immediately.
    const geneticsKey = JSON.stringify(
      persons.map((person) => [
        person.id,
        person.sex,
        person.affected,
        person.obligate_carrier,
        person.mother_id,
        person.father_id,
        person.twin?.id ?? null,
        person.twin?.zygosity ?? null,
      ]),
    );
    const previousGenetics = personGeneticsRef.current;
    personGeneticsRef.current = geneticsKey;
    const previous = lastSolveKeyRef.current;
    // What a label keystroke may change and nothing else: the cast is excluded
    // (any persons change moves structureKey), so a selection, couple, evidence
    // or tab change is never mistaken for typing and delayed by the text wait.
    const contextKey = JSON.stringify({
      tab: activeTabId,
      c: couples,
      e: evidence.records,
      t: selectedId,
      tp: targetPartnerId,
    });
    lastSolveKeyRef.current = { structure: structureKey, config: configKey, context: contextKey };
    const textOnly =
      previous !== null &&
      previous.context === contextKey &&
      previous.structure !== structureKey &&
      previous.config === configKey &&
      previousGenetics === geneticsKey;
    const configOnly =
      previous !== null && previous.structure === structureKey && previous.config !== configKey;
    const leanEligible =
      configOnly && persons.length >= WORKER_THRESHOLD && typeof Worker !== 'undefined';

    if (shownRef.current === selectionHash) {
      // A solve for another tab may still have the spinner on; this tab needs
      // no work, so it must not keep showing one.
      setIsComputing(false);
      // The shown report is exactly this selection's, so a failure left by
      // another selection is no longer true.
      setSolveFailure((current) => clearSolveFailure(current, activeTabId));
      return;
    }

    let cancelled = false;
    let frame = 0;
    let fallback = 0;
    let settle = 0;
    // Only lean replies from this run may paint; a committed full report or a
    // newer pull bumps the sequence and makes older replies stale.
    const seq = (leanSeqRef.current += 1);
    /**
     * A solve failed: keep the last report on screen, but mark it stale so no
     * surface presents it as the answer for the chart as it is now.
     */
    const markStale = (deadline = false) => {
      if (cancelled) return;
      setIsComputing(false);
      // Every failure re-decides the deadline: a later generic failure must
      // not keep a previous run's "ran past its deadline" banner.
      setSolveDeadline(deadline);
      setSolveFailure((current) => markSolveFailed(current, activeTabId));
    };
    // A lean pull keeps the last report on screen; a spinner would flicker on
    // every tick. The full solve after the pull settles stays silent for the
    // same reason, so only the full path announces that it is computing.
    if (!leanEligible) setIsComputing(persons.length >= 7);

    // Coalesce the result onto an animation frame, so a burst of edits never
    // paints more often than the display can show.
    const apply = (next: AnalysisReport, engine: SolverBackend) => {
      if (cancelled) return;
      // A report is often a composite: the base solve may come from the worker
      // while the target sections are finished on the main thread. Name the
      // weaker engine, so a TypeScript contribution is never hidden behind a
      // Wasm label (the two agree numerically, but the footer must not lie).
      const main = solverBackend();
      const named: SolverBackend =
        engine === 'typescript' || main === 'typescript'
          ? 'typescript'
          : engine === 'wasm' || main === 'wasm'
            ? 'wasm'
            : 'loading';
      let done = false;
      const commit = () => {
        // Both the frame and the timer below call this; the first one wins and
        // cancels the other, so the report is applied (and rendered) once.
        if (cancelled || done) return;
        done = true;
        if (frame) {
          window.cancelAnimationFrame(frame);
          frame = 0;
        }
        window.clearTimeout(fallback);
        // This full report is newer than any lean reply still in flight.
        leanSeqRef.current += 1;
        shownRef.current = selectionHash;
        // A full report can take hundreds of milliseconds to render on a
        // large pedigree: a transition keeps typing and clicking responsive
        // while React applies it.
        startTransition(() => {
          setReportState({ tabId: activeTabId, report: next, selectedId, targetPartnerId, engine: named });
        });
        setSolveFailure((current) => clearSolveFailure(current, activeTabId));
        setSolveDeadline(false);
        setIsComputing(false);
      };
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        // A hidden tab gets no animation frames at all, which used to leave the
        // verdict strip at 0/0/0 and the model list empty until the tab was
        // looked at. The report is data, not paint: apply it now.
        commit();
        return;
      }
      frame = window.requestAnimationFrame(commit);
      // Frames can also be starved by a throttled background timer, so the
      // result lands regardless. Whichever fires first wins.
      fallback = window.setTimeout(commit, 250);
    };

    const baseInput: PedigreeInput = {
      schema_version: 1,
      persons,
      config,
      couples: couples.flatMap((key) => {
        const pair = coupleFromKey(key);
        return pair ? [pair] : [];
      }),
      // Absent when no marker is declared, which reproduces the phenotype-only
      // answer exactly.
      ...(evidence.records.length > 0 ? { marker_evidence: evidence.records } : {}),
    };

    /**
     * Paint a lean summary onto the report on screen.
     *
     * Only the fields the summary carries move: each mode's verdict and
     * likelihood, and the focused person's carrier risk. The rest of the
     * report (individuals, target, couple, warnings) stays that of the last
     * full solve, so the chart never blanks or reshapes mid-drag.
     */
    const applyLean = (update: LeanUpdate) => {
      if (cancelled || seq !== leanSeqRef.current) return;
      setReportState((current) => {
        if (current.tabId !== activeTabId) return current;
        const modes = current.report.modes.map((mode) => {
          const summary = update.modes.find((entry) => entry.mode === mode.mode);
          if (!summary) return mode;
          const nextMode = {
            ...mode,
            status: summary.status,
            logLikelihood: summary.logLikelihood,
          };
          const risk = summary.carrierRisk;
          if (risk == null || update.targetId == null) return nextMode;
          if (nextMode.target?.id === update.targetId) {
            nextMode.target = { ...nextMode.target, carrierRisk: risk };
          }
          nextMode.individuals = nextMode.individuals.map((person) =>
            person.id === update.targetId ? { ...person, carrierRisk: risk } : person,
          );
          return nextMode;
        });
        return { ...current, report: { ...current.report, modes } };
      });
    };

    /** Complete the chart's report with the sections the selection changes. */
    const finish = (base: AnalysisReport, engine: SolverBackend) => {
      if (cancelled) return;
      if (!selectedId) {
        targetReportRef.current = { hash: selectionHash, report: base, engine };
        apply(base, engine);
        return;
      }
      if (targetReportRef.current?.hash === selectionHash) {
        const cached = targetReportRef.current;
        apply(cached.report, cached.engine);
        return;
      }
      // The Inspector's per-person sections are solved from the cached
      // report: one accumulate/joint peel and one leave-one-out peel per
      // model, instead of re-running the chart and its conflict search.
      try {
        const next = analyzePedigree(
          {
            ...baseInput,
            target_individual_id: selectedId,
            ...(selectedId && targetPartnerId ? { target_partner_id: targetPartnerId } : {}),
          },
          { targetOnlyOf: base },
        );
        targetReportRef.current = { hash: selectionHash, report: next, engine };
        apply(next, engine);
      } catch (error) {
        console.warn('The selection solve failed; keeping the last report.', error);
        markStale();
      }
    };

    const solveBase = () => {
      if (cancelled) return;
      const cached = baseReportRef.current;
      if (cached?.hash === baseHash) {
        finish(cached.report, cached.engine);
        return;
      }
      const store = (next: AnalysisReport, engine: SolverBackend) => {
        if (cancelled) return;
        baseReportRef.current = { hash: baseHash, report: next, engine };
        finish(next, engine);
      };
      // Yield to the browser so the loading text paints before the solve
      // starts. Large pedigrees go to a worker; small ones stay on the fast
      // synchronous path (a worker round-trip would cost more than the solve).
      if (persons.length >= WORKER_THRESHOLD) {
        void evaluatePedigreeAsync(baseInput)
          .then((solved) => {
            setBackend(solverBackend());
            store(solved.report, solved.engine);
          })
          .catch((error) => {
            if (cancelled || error instanceof SolverSupersededError) return;
            console.warn('The background solver failed; keeping the last report.', error);
            markStale(error instanceof SolverDeadlineError);
          });
      } else {
        try {
          const next = evaluatePedigree(baseInput);
          setBackend(solverBackend());
          store(next, solverBackend());
        } catch (error) {
          console.warn('The solver failed; keeping the last report.', error);
          markStale();
        }
      }
    };

    if (leanEligible) {
      // The worker coalesces these and only the newest reply paints; a stale
      // one is dropped by the sequence guard in `applyLean`. The lean path is
      // an optimisation: its failure must not throw out of this effect (the
      // full solve below is still coming).
      try {
        evaluatePedigreeLean(
          {
            ...baseInput,
            ...(selectedId ? { target_individual_id: selectedId } : {}),
          },
          applyLean,
        );
      } catch (error) {
        console.warn('The lean solver failed; waiting for the full solve.', error);
      }
      // The pull has settled when no new value has arrived for a moment; then
      // the full report catches up with everything the summary does not carry.
      settle = window.setTimeout(solveBase, textOnly ? 300 : 250);
    } else {
      settle = window.setTimeout(solveBase, textOnly ? 250 : 0);
    }

    return () => {
      cancelled = true;
      window.clearTimeout(settle);
      window.clearTimeout(fallback);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [persons, config, couples, activeTabId, evidence, selectedId, targetPartnerId, backend, solveAttempt]);

  /**
   * Drop every cached solve and run the chart again.
   *
   * The stale banner offers this instead of a dead end: the report on screen
   * may be from another selection, another config, or another engine, so the
   * only safe retry forgets all of it.
   */
  const retrySolve = () => {
    baseReportRef.current = null;
    targetReportRef.current = null;
    shownRef.current = null;
    lastSolveKeyRef.current = null;
    setSolveAttempt((attempt) => attempt + 1);
  };

  /** Stop the solve in flight: its reply is dropped by the effect cleanup. */
  const cancelSolve = () => {
    solveCancelled.current = true;
    setIsComputing(false);
    setSolveAttempt((attempt) => attempt + 1);
  };

  // The last chart can be closed while a solve is still running. Its result is
  // dropped with the tab, so the spinner must not outlive it; keyed on the tab
  // alone, this cannot re-run itself.
  useEffect(() => {
    if (!activeTabId) setIsComputing(false);
  }, [activeTabId]);

  const selected = persons.find((p) => p.id === selectedId) ?? null;

  const extraCouples = useMemo(
    () =>
      couples.flatMap((key) => {
        const pair = coupleFromKey(key);
        return pair ? [pair] : [];
      }),
    [couples],
  );
  const autoLayout = useMemo(() => layoutPedigree(persons, extraCouples), [persons, extraCouples]);
  const positions = useMemo(() => {
    // Null prototype, like the layout's own map: a person id is external data
    // and may be "__proto__".
    const merged: Record<string, Point> = Object.assign(Object.create(null), autoLayout.positions);
    for (const [id, point] of Object.entries(overrides)) {
      if (Object.hasOwn(merged, id)) merged[id] = point;
    }
    return merged;
  }, [autoLayout, overrides]);

  const focusedReport = report.modes.find((m) => m.mode === focusedMode);
  const conflictIds = focusedReport?.conflicts ?? [];
  const compatible = report.modes.filter((m) => modeStatusOf(m) === 'Compatible').length;
  const ruledOut = report.modes.filter((m) => modeStatusOf(m) === 'RuledOut').length;
  const conditional = report.modes.filter(
    (m) => modeStatusOf(m) === 'PossibleWithIncompletePenetranceOrDeNovo',
  ).length;
  const tooComplex = report.modes.filter((m) => modeStatusOf(m) === 'TooComplex').length;
  /** The count that leads the screen gets the ink; a zero stays grey. */
  const leadCount = Math.max(compatible, ruledOut, conditional);

  // --- Tab persistence ------------------------------------------------------
  // Open charts are kept in this browser automatically, so a reload brings
  // back the tabs that were open. Saving to the library is a separate,
  // deliberate act.
  //
  // `pagehide` can run before React renders the note a pending notebook commit
  // is about to write, so the unload flush reads a ref, not the render's
  // closure. `commitChart` updates the ref synchronously with the state.
  const tabsRef = useRef(tabs);
  const activeTabIdRef = useRef(activeTabId);
  /**
   * Whether the last tabs change came from adopting another window's strip
   * (FIX-C 2), and the raw storage value that merge was based on.
   *
   * While `origin` is `'merge'` and storage still holds `baseRaw`, the
   * persist path skips writing the merged strip back — the write is what
   * would resurrect a tab the other window closed (this window keeps it as
   * a dirty survivor). A genuine local edit (see `tabsWriteEndsSuppression`)
   * moves `origin` to `'local'`, and a newer storage value ends the
   * suppression in `persistTabsNow` itself. Adopting the active-tab fallback for a tab
   * the merge dropped is part of the merge, NOT a local edit: it goes
   * through `setActiveTabAfterMerge`, which leaves `origin`/`localEdit`
   * untouched, so the suppression survives it (cycle-2 fix 2).
   */
  const mergeWriteBack = useRef<{
    baseRaw: string | null;
    origin: 'merge' | 'local' | null;
    localEdit: boolean;
  }>({ baseRaw: null, origin: null, localEdit: false });
  /**
   * The one way the active tab changes.
   *
   * The unload flush reads `activeTabIdRef`, not this render's closure, and a
   * tab switch schedules the flush before React's passive effects run: an
   * effect that copied the state into the ref would be too late. Every write
   * goes through here so the ref is never a render behind. `tabsRef` needs no
   * such effect: every tab write is ref-backed (`setTabsNow`, `commitChart`).
   */
  const updateActiveTabId = (
    next: string | null | ((current: string | null) => string | null),
  ) => {
    const value = typeof next === 'function' ? next(activeTabIdRef.current) : next;
    activeTabIdRef.current = value;
    setActiveTabId(value);
    // Switching tabs locally is an intervention too (FIX-C 2): the active-id
    // write belongs to this window, so the persist may write again.
    mergeWriteBack.current = { ...mergeWriteBack.current, origin: 'local', localEdit: true };
  };
  /**
   * Adopt the active-tab fallback for a tab closed in another window.
   *
   * Same ref/state writes as `updateActiveTabId`, but deliberately NOT a
   * local edit (cycle-2 fix 2): the fallback is part of the storage merge,
   * so it must not end the merge write-back suppression the handler just
   * armed - writing the merged strip back would resurrect the tab the
   * other window closed (the dirty survivor rides along). Genuine local
   * switches (`selectTab`, `closeTab`, ...) still go through
   * `updateActiveTabId` and do end the suppression.
   */
  const setActiveTabAfterMerge = (next: string | null) => {
    const fallback = activeTabAfterMerge(activeTabIdRef.current, tabsRef.current);
    const value = next ?? fallback;
    if (value === activeTabIdRef.current) return;
    activeTabIdRef.current = value;
    setActiveTabId(value);
    // The displayed chart changed without `selectTab`, so its chart-local
    // state must be dropped exactly as a tab switch drops it: an id kept from
    // the closed chart could link an unrelated person sharing the id.
    setTargetPartnerId(null);
    setLinking(false);
    setLinkSource(null);
    setLinkTarget(null);
  };
  /**
   * The one way tabs change.
   *
   * The unload flush and the debounced note commit read `tabsRef`, not this
   * render's closure, so the ref must move with the state in the same call.
   * Setting state directly left the ref one render behind: a closed tab could
   * be written back by the flush, or an undo lost.
   *
   * INVARIANT (S3-1): `origin`/`localEdit` flip ONLY on a genuine local edit.
   * This used to flip on every call, so any non-handler traffic after a
   * cross-window merge — the sheet auto-fit effect, a selection patch, the
   * family reconcile adopting a rename — disarmed the merge write-back
   * suppression, and the next persist wrote the merged strip back,
   * resurrecting a tab deliberately closed in another window (the dirty
   * survivor rode along). `tabsWriteEndsSuppression` classifies the write
   * by content: chart content, saved identity and strip membership end the
   * suppression; ephemeral patches (selection, focused mode, the sheet
   * auto-fit — the sheet never votes here, and a deliberate grow arrives
   * through `commitChart` instead) and no-op writes never do. Callers
   * that only adopt storage state pass `{ adopted: true }` and never end
   * it, whatever the shape. Genuine chart edits still go through
   * `commitChart`, which sets `localEdit` directly; explicit tab ops
   * (open/close/select/save, undo/redo) end it by content or through
   * `updateActiveTabId`. When unsure, preserve suppression: a missed
   * persist self-heals on the next genuine edit, a wrongful persist
   * resurrects closed tabs.
   */
  const setTabsNow = (
    next: FamilyTab[] | ((current: FamilyTab[]) => FamilyTab[]),
    options: { adopted?: boolean } = {},
  ) => {
    const before = tabsRef.current;
    const value = typeof next === 'function' ? next(before) : next;
    tabsRef.current = value;
    setTabs(value);
    if (tabsWriteEndsSuppression(before, value, options.adopted === true)) {
      mergeWriteBack.current = { ...mergeWriteBack.current, origin: 'local', localEdit: true };
    }
  };
  /**
   * Write the open tabs now. Every flush path goes through here — the
   * debounced effect, `pagehide`, `visibilitychange`, and the notebook's
   * unload flush — so every guard runs on every path.
   *
   * Returns whether the strip (and the active-tab id) landed. A refusal is
   * not a storage failure: discovering protected storage or a live merge
   * suppression is this window correctly leaving storage alone.
   */
  const persistTabsNow = (): boolean => {
    // Unreadable stored tabs are left exactly as they are until the user
    // resets them: saving this window's tabs would destroy the only copy.
    if (tabsUnreadable) return false;
    // S3-2: re-read storage synchronously before writing, exactly like the
    // families persist effect. `tabsUnreadable` is state the storage
    // listener updates asynchronously; a debounce or `pagehide` flush can
    // fire before that listener runs, after another window wrote an
    // unreadable (or over-cap — `tooMany`, or lossy — `dropped`) value over
    // ours. Writing now would overwrite the protected entry, so the fresh
    // read refuses first — before the merge-suppression check below, because
    // a protected storage must never be written regardless of suppression.
    //
    // The read is cached against the exact raw string this window last read
    // or wrote: when storage still holds it, the value cannot have become
    // protected meanwhile, so the parse can be skipped. A different (or
    // unreadable) raw always takes the full `readTabs` path, so the guard is
    // never bypassed; a cached read is only ever stored when it was complete
    // and unprotected.
    const storage = defaultStorage();
    let raw: string | null = null;
    let read: TabsRead;
    try {
      raw = storage?.getItem(TABS_STORE_KEY) ?? null;
      const cached = readTabsCached(raw, tabsReadCache.current);
      read = cached.read;
      tabsReadCache.current = cached.cache;
    } catch {
      read = { status: 'unreadable' };
      tabsReadCache.current = null;
    }
    if (storeReadProtected(read)) {
      setTabsUnreadable(true);
      return false;
    }
    // FIX-C 2: while the only change since the last write is a storage merge
    // this window adopted, writing the merged strip back would resurrect a
    // tab the other window deliberately closed (the dirty survivor rides
    // along). Skip until a local edit intervenes or storage moves on. The
    // comparison uses the raw value read above — the same instant, so it is
    // the value the read just vetted.
    const merge = mergeWriteBack.current;
    if (merge.origin === 'merge') {
      if (tabsMergeWriteBackSuppressed(merge.baseRaw, raw, merge.origin, merge.localEdit)) {
        return false;
      }
      mergeWriteBack.current = { baseRaw: null, origin: null, localEdit: false };
    }
    // Merge the strip just re-read, never write this window's array alone:
    // another window may have written between our last persist and this
    // flush (debounce, `pagehide`) before its storage event reached us, and
    // writing `tabsRef.current` over it would erase that write. The merge
    // is the write path's own rule (`mergeTabsForPersist`): dirty local
    // tabs survive, clean ones follow the stored strip, tabs written only
    // elsewhere are adopted, and tabs only here (not yet published) stand.
    // The last-synced ids let it tell a tab opened here (publish) from one
    // closed elsewhere (drop), and a stale order from a real reorder.
    // An absent store is not an empty strip — nothing was written elsewhere
    // to merge against, so the local strip stands (a cleared store is
    // written back whole).
    // A raw unchanged since this window's last read or write is not a remote
    // strip at all: merging would let this window's own older value win over
    // a clean local tab that simply is not published yet (a preset loaded in
    // place, a chart just saved). Only a value we have not seen can carry a
    // remote change, and a genuine remote close still goes through the merge.
    const localTabs = tabsRef.current;
    const synced = syncedTabIds.current;
    const storageChanged = raw !== lastStorageRaw.current;
    const mergedTabs =
      read.status === 'ok'
        ? mergeTabsForPersistIfChanged(
            localTabs,
            read.tabs,
            storageChanged,
            synced,
            closedTabIds.current,
          )
        : localTabs;
    // A dirty draft whose tab was closed elsewhere stays on screen but is held
    // back from storage (see `tabsToWrite`): writing it would resurrect the
    // close. Everything else in the merge is published.
    const writeableTabs =
      read.status === 'ok' ? tabsToWrite(mergedTabs, read.tabs, synced) : mergedTabs;
    const writtenRaw = persistTabsRaw(writeableTabs, storage);
    const stored = writtenRaw !== null;
    setPersistFailures((current) => recordPersist(current, 'tabs', stored));
    if (writtenRaw === null) {
      setStorageNotice((current) => (current === 'dismissed' ? current : 'shown'));
      return false;
    }
    // What storage now holds is the new sync point: its order is the next
    // flush's reference, and a held-back draft stays "known" so it is not
    // mistaken for a tab opened since the last write or published back over
    // the close it survived. Derived from the tabs actually written, not the
    // merged strip: a tab the merge kept in memory but `tabsToWrite` held
    // back was never persisted.
    syncedTabIds.current = nextSyncedTabIds(
      mergedTabs,
      new Set(writeableTabs.map((tab) => tab.id)),
      synced,
    );
    lastStorageRaw.current = writtenRaw;
    tabsReadCache.current = {
      raw: writtenRaw,
      read: { status: 'ok', tabs: writeableTabs, tooMany: false, dropped: false },
    };
    if (mergedTabs !== localTabs) {
      // Adopt what was written, as storage state (never a local edit, so a
      // merge suppression is not disarmed by our own write-back), and fall
      // back if the merge dropped the active tab — the listener's rule.
      setTabsNow(mergedTabs, { adopted: true });
      // A tab closed by another window is gone from the strip; its undo
      // history must go too, or it keeps renewing a workbench lease.
      pruneClosedHistories(mergedTabs);
      const active = activeTabIdRef.current;
      if (active && !mergedTabs.some((tab) => tab.id === active)) {
        setActiveTabAfterMerge(mergedTabs[0]?.id ?? null);
      }
    }
    persistActiveTabId(activeTabIdRef.current);
    return true;
  };
  /**
   * Explicitly discard a stored library or tab list this build cannot read.
   *
   * Nothing is overwritten before this click: the unreadable value may be the
   * only copy of the user's charts. Removing the key lets the normal persist
   * effects write the current in-memory state instead.
   */
  const resetUnreadableStores = () => {
    const storage = defaultStorage();
    let refused = false;
    // No storage is a refusal, not a success: `storage?.removeItem` would
    // remove nothing, throw nothing, and the guards below would then be
    // cleared (and open tabs detached) although the unreadable value is
    // still there.
    const remove = (key: string): boolean => {
      if (!storage) {
        refused = true;
        return false;
      }
      try {
        storage.removeItem(key);
        return true;
      } catch {
        refused = true;
        return false;
      }
    };
    if (familyUnreadable && remove(FAMILY_STORE_KEY)) {
      // The library is being discarded: open charts keep their content but
      // stop claiming a saved entry, and stay "dirty" so closing asks first.
      // The explicit discard is a local edit: `setTabsNow` ends any merge
      // suppression by content (`familyId`/`familyDeleted` change).
      setTabsNow((current) =>
        current.map((tab) =>
          tab.familyId ? { ...tab, familyId: null, familyDeleted: true } : tab,
        ),
      );
      setFamilyUnreadable(false);
    }
    if (tabsUnreadable && remove(TABS_STORE_KEY)) {
      lastStorageRaw.current = null;
      setTabsUnreadable(false);
    }
    if (refused) {
      setNotice({
        text: 'This browser refused to clear the stored data. Allow site data, then try again.',
        kind: 'error',
      });
    }
  };
  /**
   * Sync the open tabs with other windows (F10).
   *
   * Tabs persist as one whole array, so window B's next write would erase
   * window A's unsaved draft tab from storage. A `storage` event on the tabs
   * key merges by tab id (`mergeTabsFromStorage`): a dirty local tab is
   * never overwritten, a clean local tab adopts the other window's copy,
   * and a tab closed elsewhere is honoured only when it is clean here.
   * Mirrors the families listener above: sessionStorage events are ignored
   * (`tabsStorageEventAction`), and unreadable values are left alone.
   */
  useEffect(() => {
    const storage = defaultStorage();
    const onStorage = (event: StorageEvent) => {
      const action = tabsStorageEventAction(event, storage);
      if (action === 'ignore') return;
      if (action === 'clear') {
        // The whole origin's localStorage was cleared elsewhere, or the tabs
        // key was removed (both mean "no stored strip", not an empty one —
        // `tabsStorageEventAction` routes a null `newValue` here). The local
        // tabs stay open in memory and nothing is merged or suppressed; the
        // next persist writes them back. There is no unreadable value left.
        tabsReadCache.current = null;
        lastStorageRaw.current = null;
        setTabsUnreadable(false);
        return;
      }
      // A value this build cannot read is not an empty strip: keep what this
      // window has and leave storage alone (the unreadable banner covers it).
      // An over-cap tab dropped from the read (`tooMany`), or any other entry
      // the reader refused (`dropped`), is protected the same way: adopting
      // the strip without it and persisting would erase the protected chart
      // (cycle-2 fix 1).
      const cached = readTabsCached(event.newValue, tabsReadCache.current);
      const read = cached.read;
      tabsReadCache.current = cached.cache;
      if (storeReadProtected(read)) {
        setTabsUnreadable(true);
        return;
      }
      setTabsUnreadable(false);
      // This event's value is what storage now holds: the next persist must
      // not merge against it again as if it were an unseen remote change.
      // Set only after the protected check above - an unreadable value must
      // keep looking remote so the persist path's own refusal still runs.
      lastStorageRaw.current = event.newValue ?? null;
      const before = tabsRef.current;
      const incoming = read.status === 'ok' ? read.tabs : [];
      const syncedBefore = syncedTabIds.current;
      // Arm suppression whenever the incoming raw differs from what this
      // window would write back (FINAL-FIX-STORAGE 1), BEFORE the identity
      // early-return below: the identity merge is exactly the dirty-survivor
      // case — `mergeTabsFromStorage` returns `local` itself, nothing would
      // arm suppression, and the next persist would write the survivor back
      // over the deliberate close that caused this event, resurrecting it.
      if (shouldArmMergeSuppression(event.newValue, JSON.stringify(before))) {
        // A local edit made inside the persist debounce is still pending: keep
        // its flag, or suppression would skip the very write that carries it
        // (and a reload would lose the edit).
        mergeWriteBack.current = {
          baseRaw: event.newValue,
          origin: 'merge',
          localEdit: mergeWriteBack.current.localEdit,
        };
      }
      const next = mergeTabsFromStorage(
        before,
        incoming,
        syncedBefore,
        closedTabIds.current,
      );
      // Once storage no longer lists a closed tab, the close is recorded
      // there and the guard has nothing left to protect.
      const incomingIds = new Set(incoming.map((tab) => tab.id));
      closedTabIds.current = new Set(
        [...closedTabIds.current].filter((id) => incomingIds.has(id)),
      );
      // Storage, not the merged strip, is the new sync point: a clean tab
      // opened here since the last write is absent from storage and must not
      // be marked synced, or the next merge reads it as closed elsewhere and
      // drops it. A dirty survivor that WAS synced stays "known" so the write
      // path still holds it back instead of resurrecting the remote close.
      syncedTabIds.current = nextSyncedTabIds(next, incomingIds, syncedBefore);
      if (next === before) return;
      // The adoption is storage state, not a local edit (S3-1): declared
      // `adopted` so `setTabsNow` leaves `origin`/`localEdit` untouched, and
      // the suppression below is armed directly against the raw value just
      // read — the persist path must not write the merged strip back over
      // the close (or open) that caused it (FIX-C 2).
      setTabsNow(next, { adopted: true });
      // Same rule as the write-back path: a remotely closed tab's history
      // must not keep its workbench leased for this window's lifetime.
      pruneClosedHistories(next);
      // Keep a pending local edit armed as one: the merge adoption itself is
      // not a local edit (S3-1), but it must not overwrite one either.
      mergeWriteBack.current = {
        baseRaw: event.newValue,
        origin: 'merge',
        localEdit: mergeWriteBack.current.localEdit,
      };
      // If the active tab was closed elsewhere and this window honoured it,
      // fall back to a remaining tab rather than pointing at a gone one.
      // The fallback is part of this merge, not a local switch: it goes
      // through `setActiveTabAfterMerge`, which does not touch `origin`/
      // `localEdit`, so the suppression armed above survives it (cycle-2
      // fix 2). `updateActiveTabId` here would mark a local edit and let
      // the next persist resurrect the closed tab.
      const active = activeTabIdRef.current;
      if (active && !next.some((tab) => tab.id === active)) {
        setActiveTabAfterMerge(next[0]?.id ?? null);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
    // setTabsNow / updateActiveTabId read only refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Both flush paths — this debounce (and the `pagehide`/`visibilitychange`
  // listeners below) and the notebook's unload flush — go through
  // `persistTabsNow`, so the S3-2 synchronous re-read and the FIX-C 2
  // suppression guard run on every one of them; neither can be bypassed by
  // racing the storage listener.
  useEffect(() => {
    const flush = () => persistTabsNow();
    const timer = window.setTimeout(flush, 280);
    // A reload or a hidden tab can arrive before the debounce fires; flush then.
    window.addEventListener('pagehide', flush);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // persistTabsNow reads only refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, activeTabId, tabsUnreadable]);

  // A rename in another window arrives through the merged family store. The
  // open tab still carries the old title, and its next save would write that
  // stale title back with a fresh updatedAt. Clean tabs adopt the library name.
  useEffect(() => {
    // A library that could not be read is not an empty one: detaching every
    // tab from it would drop their saved identity for a store that is
    // probably still there.
    if (familyUnreadable) return;
    const before = tabsRef.current;
    const next = reconcileTabsWithFamilies(before, families);
    if (next === before) return;
    // S3-1: this only mirrors storage state (a rename adopted into a clean
    // tab, or a deleted family detached) — it is not a local chart edit, so
    // it must not disarm a merge suppression armed by the tabs listener.
    // Declared `adopted`; the next genuine edit self-heals the persist.
    setTabsNow(next, { adopted: true });
    // The tab's undo entries carry the old title too: without this the next
    // Ctrl+Z restores it while the tab stays bound to the renamed family.
    for (const tab of next) {
      const previous = before.find((item) => item.id === tab.id);
      if (previous && previous.title !== tab.title) retitleHistory(tab.id, tab.title);
    }
    // The tab stays open as an unsaved copy; say so once, because its next
    // close now asks first instead of dropping the chart silently.
    const wasBound = new Map(before.map((tab) => [tab.id, tab.familyDeleted === true]));
    const detached = next.filter((tab) => tab.familyDeleted && !wasBound.get(tab.id));
    if (detached.length) {
      const names = detached.map((tab) => `“${tab.title}”`).join(', ');
      setNotice({
        text: `${names} ${detached.length === 1 ? 'was' : 'were'} deleted in another window. ${
          detached.length === 1 ? 'It is' : 'They are'
        } still open as unsaved ${detached.length === 1 ? 'copy' : 'copies'}; save again to keep ${
          detached.length === 1 ? 'it' : 'them'
        }.`,
        kind: 'ok',
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [familyStore, familyUnreadable]);

  // Adding people can land outside the paper, because a new generation is a new
  // row. When that happens the sheet widens to hold them — never while a node is
  // being dragged, which is what used to make the chart stretch without limit.
  // The first time people appear the sheet gets its initial size too. The
  // dependency is `persons`, not the set of ids: a new parent link moves people
  // without changing the cast, and a drag only changes `overrides`.
  useEffect(() => {
    // An undo/redo restored the sheet with the people: the user asked for
    // that sheet, so growing it back would make Ctrl+Z look like a no-op.
    if (suppressSheetFit.current) {
      suppressSheetFit.current = false;
      return;
    }
    if (!activeTabId || !persons.length) return;
    const fit = fitSheet(
      persons.map((p) => positions[p.id]).filter((point): point is Point => Boolean(point)),
    );
    if (!sheet) {
      // First people: freeze the sheet at the fitted size without creating an
      // undo entry — this is layout, not a user action, and (S3-1) it does
      // not end a merge suppression either.
      patchTab(activeTabId, { sheet: fit });
      return;
    }
    // A sheet the user deliberately grew keeps its extra room; an auto-fitted
    // sheet follows the pedigree both ways, so it can shrink again after a
    // removed generation or a label that no longer parses as a row.
    const grown = manuallyGrown.current.has(activeTabId);
    const next = grown ? unionRect(sheet, fit) : fit;
    if (rectContains(sheet, next) && rectContains(next, sheet)) return;
    // Enlarge or shrink silently, outside history, so editing a person does
    // not double the number of undo steps. And outside the merge-suppression
    // vote (S3-1): the sheet never ends a suppression — this auto-fit must not
    // disarm one either, and a deliberate grow arrives through `commitChart`.
    patchTab(activeTabId, { sheet: next });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [persons]);

  // Switching charts closes an inline rename or the notebook, so neither can
  // be left behind on a chart it does not belong to.
  useEffect(() => {
    setTitleEditing(false);
    setNotebookOpen(false);
    // FINAL-FIX-STORAGE 3: closing the notebook (here, or by ×/Escape below)
    // ends the `notes` session, so two separated note edits are two undo
    // steps — the session must not coalesce every note edit for the tab's
    // lifetime. Belt-and-braces with the `.notebook` focusout branch.
    endSessions((sessions) => endHistorySessionKey(sessions, 'notes'));
  }, [activeTabId]);

  // Focus the inline rename field as soon as it appears.
  useEffect(() => {
    if (!titleEditing) return;
    const input = titleInputRef.current;
    input?.focus();
    input?.select();
  }, [titleEditing]);

  // Enter/Escape unmount the inline rename's input: hand focus back to the
  // chart-name button so the keyboard does not drop to <body> and the next
  // Tab restarts at the top of the page. A blur commit leaves the flag unset:
  // focus then belongs where the user clicked, not back on the button.
  useEffect(() => {
    if (titleEditing || !titleFocusReturn.current) return;
    titleFocusReturn.current = false;
    chartNameRef.current?.focus();
  }, [titleEditing]);

  // A long chart name is scrolled with the wheel rather than widened. The
  // layout stays exactly where the user left it.
  useEffect(() => {
    const name = chartNameRef.current;
    if (!name || titleEditing) return;
    const onWheel = (event: WheelEvent) => {
      if (name.scrollWidth <= name.clientWidth) return;
      const delta = Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (!delta) return;
      event.preventDefault();
      name.scrollLeft += delta;
    };
    name.addEventListener('wheel', onWheel, { passive: false });
    return () => name.removeEventListener('wheel', onWheel);
  }, [activeTabId, activeTab?.title, titleEditing]);

  // --- Tab helpers ----------------------------------------------------------
  /** Tab-level fields a patch may set: the chart, its name, and its workbench. */
  type TabPatch = Partial<ChartState> & {
    title?: string;
    sheet?: Rect | null;
    declaredMarkers?: DeclaredMarker[];
    weighByQuality?: boolean;
    familyId?: string | null;
  };

  const patchTab = (tabId: string, patch: TabPatch) => {
    setTabsNow((current) => current.map((tab) => (tab.id === tabId ? { ...tab, ...patch } : tab)));
  };

  const applySnapshot = (tabId: string, snapshot: Snapshot) => {
    // The snapshot is a whole view, sheet included: undoing a deliberate
    // grow keeps the smaller paper, so the auto-fit skips this render.
    suppressSheetFit.current = true;
    setTabsNow((current) =>
      current.map((tab) => {
        if (tab.id !== tabId) return tab;
        // Selection is not an edit, so it is not part of what undo restores:
        // keep the current person when they still exist in the restored chart.
        const keep =
          tab.selectedId && snapshot.persons.some((person) => person.id === tab.selectedId)
            ? tab.selectedId
            : snapshot.selectedId;
        // The family may have been deleted while this entry waited in the
        // undo stack: a dead id would make the tab claim it is saved.
        return {
          ...tab,
          ...snapshot,
          familyId: restoredFamilyId(snapshot.familyId, families),
          selectedId: keep,
        };
      }),
    );
  };

  /**
   * Record one undoable change.
   *
   * Every chart mutation goes through this: people, partner links, child
   * creation, the sliders, model focus, node positions and the chart name.
   * Consecutive changes with the same key coalesce, so one drag or one slider
   * pull is a single undo step rather than a hundred.
   *
   * Returns the workbench ids the edit stopped holding: trimming the oldest
   * entries or discarding the redo future deletes snapshots that may have been
   * their only reference, and the caller releases them after the tab state is
   * current.
   */
  /**
   * Gesture sessions for history coalescing.
   *
   * A slider pull is one gesture: its first `input` opens a session under
   * the control's key, and the session ends when the control changes or
   * blurs (see the capture listeners below). While a session is in force,
   * further moves under the same key merge into the one undo step however
   * long the pointer pauses — the wall clock no longer splits a slow drag
   * or a thoughtful slider pull. Outside a session the `<700ms` window in
   * `coalesce` still rules, which covers the changes with no begin/end.
   *
   * The invariant is "session ends at gesture end", and every keyed gesture
   * has an end the shell can hear (FIX-C 1):
   * - sliders/numbers: `change`/`focusout` on the inspector control;
   * - canvas drags (`move:<id>`): a capture-phase `pointerup` anywhere (the
   *   canvas captures the pointer on the SVG, but a window listener still
   *   sees it; `pointercancel` ends an interrupted drag the same way);
   * - keyboard nudges (`move:<id>` from Shift+Arrow): the arrow key's
   *   capture-phase `keyup` - held-key repeats coalesce under the live
   *   session, and the release ends it, so a later nudge or drag of the
   *   same person opens its own step (cycle-2 fix 4). An arrow released
   *   over a text field ends nothing (S3-3, the global keydown's typing
   *   guard): typing must not split a pointer drag's step. And if the
   *   window blurs or hides while the key is still held, the keyup is
   *   lost off-window, so `blur`/`visibilitychange(hidden)` end the
   *   session as the fallback (S3-3);
   * - text fields (`title`, `notes`): their `focusout` (chart-name input
   *   included — it sits outside `.inspector-column`, so the listener scope
   *   covers the chart header too).
   * Without the drag end, a `move:` session lived for the tab's lifetime and
   * every later drag of that person merged into the first drag's undo step.
   */
  const historySessions = useRef(new Map<string, HistorySession>());

  /**
   * End gesture sessions and close the coalescing window they held open.
   *
   * The session map alone was not enough: `endMoveSessions` and
   * `endHistorySessionKey` drop the session, but the tab's History kept
   * `lastKey`/`lastAt`, so a second drag (or nudge) of the same person within
   * 700 ms still merged into the finished gesture's undo step. Ending a
   * session means the gesture is over: clear its window so the next one opens
   * its own step (FIX-C 1).
   */
  const endSessions = (
    end: (sessions: Map<string, HistorySession>) => Map<string, HistorySession>,
  ) => {
    const before = historySessions.current;
    const after = end(before);
    histories.current = clearEndedSessionWindows(histories.current, before, after);
    historySessions.current = after;
  };

  useEffect(() => {
    const end = (event: FocusEvent | PointerEvent) => {
      const target = event.target as HTMLElement | null;
      // A control change is a session boundary for every range/number input
      // in the inspector, whichever one the gesture touched.
      if (target?.closest('.inspector-column') && target.matches('input[type="range"], input[type="number"]')) {
        endSessions(() => new Map());
        return;
      }
      // A text blur ends that field's own keyed session (title/notes typing):
      // the chart-name input lives in the header, outside the inspector, so
      // its scope is the chart head — and a blur of any other field (search
      // boxes, dialogs) ends nothing.
      if (target?.closest('.chart-head, .inspector-column') && target.matches('input, textarea, [contenteditable="true"]')) {
        endSessions((sessions) => endHistorySessionKey(sessions, 'title'));
        endSessions((sessions) => endHistorySessionKey(sessions, 'notes'));
      }
      // FINAL-FIX-STORAGE 3: the notebook editor (`.notebook-editor` inside
      // `.notebook-scroll`) is outside both scopes above, so the `notes`
      // session never ended and every note edit for the tab's lifetime
      // coalesced into one undo step. A focusout from anywhere inside
      // `.notebook` ends it: two separated note edits are two undo steps.
      if (notebookFocusOutEndsNotesSession(target)) {
        endSessions((sessions) => endHistorySessionKey(sessions, 'notes'));
      }
    };
    const onPointerUp = () => {
      // A drag released: end the `move:` sessions (see `endMoveSessions`).
      endSessions(endMoveSessions);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      // Shift+Arrow nudges push `move:<id>` sessions (the canvas's onMove);
      // only keydown ever fires for them while the key is held, so without
      // this the session lived for the tab's lifetime and merged every
      // later nudge - and any later pointer drag of that person - into
      // step one. Held-key repeats still coalesce under the live session;
      // the keyup at release ends it (cycle-2 fix 4). Any other key ends
      // nothing: a pointer drag's session must survive unrelated keyups.
      // An arrow released over a text field ends nothing (S3-3): the same
      // typing guard as the global keydown (input/textarea/select/
      // contentEditable) — typing must not split a pointer drag's step.
      const target = event.target as HTMLElement | null;
      const typing = Boolean(
        target &&
          typeof target.closest === 'function' &&
          target.closest('input, textarea, select, [contenteditable="true"]'),
      );
      if (keyupEndsMoveSession(event.key, typing)) {
        endSessions(endMoveSessions);
      }
    };
    // S3-3: a key held through a window blur (Alt-Tab, a click away) loses
    // its keyup off-window, so the session would stay open and later
    // nudges/drags of that person would coalesce into the stale step
    // forever. Blur and hiding are the gesture's real end when the keyup
    // never arrives here.
    const onBlur = () => {
      endSessions(endMoveSessions);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') onBlur();
    };
    const onFocusOut = (event: FocusEvent) => end(event);
    const onChange = (event: Event) => end(event as unknown as PointerEvent);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('change', onChange, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerUp, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('change', onChange, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerUp, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const pushHistory = (tab: FamilyTab, next: Snapshot, key?: string): string[] => {
    const existing = histories.current.get(tab.id) ?? {
      past: [],
      present: snapshotOf(tab),
      future: [],
    };
    const before = [...histories.current.values()];
    const now = Date.now();
    const session = historySessions.current.get(tab.id);
    const sessionAt = session && session.key === key ? session.at : undefined;
    const merging = coalesce(existing.lastKey, existing.lastAt, key, now, sessionAt);
    // A fresh step under a session key starts its session now: the first
    // `input` of a pull is what opens the gesture, and the session then
    // carries this push and every later move of the pull. While a session
    // is in force for this key, its start is what lets the merge test see
    // the gesture is still running however long the pause.
    if (key && !merging && (sessionAt === undefined || sessionAt > now)) {
      historySessions.current.set(tab.id, { key, at: now });
    }
    if (merging) {
      histories.current.set(tab.id, {
        ...existing,
        present: next,
        lastAt: now,
        sessionAt: existing.sessionAt ?? sessionAt,
        future: [],
      });
    } else {
      histories.current.set(tab.id, {
        past: [...existing.past, existing.present].slice(-80),
        present: next,
        future: [],
        lastKey: key,
        lastAt: now,
        // Carried from the session while one is in force for this key, so
        // the merge test above knows the gesture is still running. A push
        // with no session in force leaves it unset and the window rules.
        sessionAt: sessionAt !== undefined ? sessionAt : key ? now : undefined,
      });
    }
    return droppedWorkbenches(before, histories.current.values());
  };

  /** Release the workbenches only a discarded history entry still named. */
  const releaseHistoryDrops = (dropped: string[], tabsNow: FamilyTab[]) => {
    for (const workbenchId of dropped) {
      releaseWorkbenchIfUnused(workbenchId, { tabs: tabsNow, families });
    }
  };

  const commitChart = (
    patch: TabPatch,
    options: { key?: string } = {},
  ) => {
    if (!activeTabId) return;
    // The base comes from the ref, not this render. A debounced note commit can
    // run 250 ms after an undo; rebuilding from the render closure would put
    // the pre-undo chart back and push a bogus history entry.
    const base = tabsRef.current.find((tab) => tab.id === activeTabId);
    if (!base) return;
    const nextTab: FamilyTab = { ...base, ...patch };
    const dropped = pushHistory(base, snapshotOf(nextTab), options.key);
    // The unload flush may run before React renders this update, and a state
    // updater would not have run yet: compute the next array now, keep the ref
    // current, and hand React the value.
    const nextTabs = tabsRef.current.map((tab) => (tab.id === activeTabId ? nextTab : tab));
    tabsRef.current = nextTabs;
    setTabs(nextTabs);
    // A commit is a local edit: it ends any merge write-back suppression
    // (FIX-C 2), so this window's strip persists again from here on.
    mergeWriteBack.current = { ...mergeWriteBack.current, origin: 'local', localEdit: true };
    releaseHistoryDrops(dropped, nextTabs);
  };

  /**
   * The grow controls under the chart: one press adds one row or column, in
   * any direction, and lands in the same undo history as every other edit.
   */
  const growChartSheet = (direction: SheetDirection) => {
    const current = sheet ?? fitSheet(Object.values(positions));
    if (activeTabId) manuallyGrown.current.add(activeTabId);
    commitChart({ sheet: growSheet(current, direction) });
  };

  const undo = () => {
    if (!activeTabId) return;
    const current = histories.current.get(activeTabId);
    if (!current?.past.length) return;
    const before = [...histories.current.values()];
    const previous = at(current.past, current.past.length - 1);
    histories.current.set(activeTabId, {
      past: current.past.slice(0, -1),
      present: previous,
      future: [current.present, ...current.future].slice(0, 80),
      lastKey: undefined,
      lastAt: undefined,
    });
    applySnapshot(activeTabId, previous);
    releaseHistoryDrops(droppedWorkbenches(before, histories.current.values()), tabsRef.current);
  };

  const redo = () => {
    if (!activeTabId) return;
    const current = histories.current.get(activeTabId);
    if (!current?.future.length) return;
    const before = [...histories.current.values()];
    const next = at(current.future, 0);
    const rest = current.future.slice(1);
    histories.current.set(activeTabId, {
      past: [...current.past, current.present].slice(-80),
      present: next,
      future: rest,
      lastKey: undefined,
      lastAt: undefined,
    });
    applySnapshot(activeTabId, next);
    releaseHistoryDrops(droppedWorkbenches(before, histories.current.values()), tabsRef.current);
  };

  // --- Opening, closing and saving -----------------------------------------
  const newTab = (state: ChartState, title: string, presetId: string | null = null) => {
    const tab = makeTab(state, { title, presetId });
    setTabsNow((current) => [...current, tab]);
    updateActiveTabId(tab.id);
    setTargetPartnerId(null);
    setLinking(false);
    setLinkSource(null);
    setLinkTarget(null);
    return tab;
  };

  /**
   * Ask before losing edits.
   *
   * A chart with unsaved edits cannot be replaced, closed or overwritten
   * without the user saying what should happen to them.
   */
  const guardEdits = (label: string, run: (justSaved?: SavedFamily | null) => void) => {
    // Read the refs, not this render: an import reads its file first and asks
    // afterwards, so by call time the open chart may not be the one this
    // closure was created with.
    const tab = tabsRef.current.find((item) => item.id === activeTabIdRef.current) ?? null;
    if (!tab || !isTabDirty(tab)) {
      run();
      return;
    }
    setSavePromptError(null);
    setPendingAction({ label, tabId: tab.id, run });
  };

  /**
   * What a save click did.
   *
   * A refused save is not always the browser's refusal: the merge can drop the
   * family because another window deleted it. The caller shows a different
   * sentence for each, so the user is not told to free space for a deletion.
   */
  type SaveTabResult =
    | { kind: 'saved'; family: SavedFamily }
    | { kind: 'refused'; refusal: SaveRefusal };

  const saveTabAsFamily = (tab: FamilyTab): SaveTabResult => {
    // The stored library could not be read: a save would merge with an empty
    // store and overwrite it. Refuse until the user resets or repairs it.
    if (familyUnreadable) return { kind: 'refused', refusal: 'unreadable' };
    const now = Date.now();
    const existing = tab.familyId
      ? families.find((family) => family.id === tab.familyId)
      : undefined;
    const family: SavedFamily = {
      id:
        existing?.id ??
        `fam-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      // The chart's name is what the user sees, so a renamed chart saves
      // under its new name instead of the one it was created with.
      name: tab.title.trim() || existing?.name || 'Untitled chart',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      // The tag names the case's inheritance headline, so a chart started from
      // a teaching case keeps that case's tag; a chart drawn from scratch has
      // nothing to claim yet.
      // The chart's workbench travels with it: reopening this family has to
      // find the calls that were imported for it, not another family's.
      workbenchId: tab.workbenchId,
      declaredMarkers: tab.declaredMarkers,
      weighByQuality: tab.weighByQuality,
      tag: existing?.tag ?? PRESETS.find((preset) => preset.id === tab.presetId)?.tag ?? 'CUSTOM',
      blurb: existing?.blurb ?? 'A chart you saved in this browser.',
      expectation:
        existing?.expectation ??
        'Saved in this browser. Open it to keep working, or right-click it for Rename, Pin or Delete.',
      sourcePresetId: tab.presetId,
      persons: clone(tab.persons),
      couples: [...tab.couples],
      config: { ...tab.config },
      focusedMode: tab.focusedMode,
      selectedId: tab.selectedId,
      overrides: { ...tab.overrides },
      notes: tab.notes,
      pinned: existing?.pinned ?? false,
    };
    const next: FamilyStore = {
      version: 1,
      families: existing
        ? families.map((item) => (item.id === family.id ? family : item))
        : [...families, family],
      activeId: family.id,
      ...(familyStore.deleted ? { deleted: familyStore.deleted } : {}),
    };
    // Persist before claiming anything. The in-memory list is not a save: if
    // the browser refuses the write, the draft stays as it is (dirty, with its
    // edits) and the caller says it was not stored. Merge with the persisted
    // store first: another window may have saved or deleted a chart since this
    // window read it, and this save must not erase that.
    const storage = defaultStorage();
    // Re-read: another window may have written an unreadable store since boot.
    // An over-cap entry (`tooMany`) is protected the same way: the readable
    // store lacks it, and this save's merge + persist would erase it.
    const read = readFamilyStoreFrom(storage);
    if (storeReadProtected(read)) {
      setFamilyUnreadable(true);
      return { kind: 'refused', refusal: 'unreadable' };
    }
    // The merge is last-writer-wins and a tombstone wins a tie. This click is
    // a deliberate save, newer than any deletion, so it revives the family
    // rather than silently losing it. A save that still does not survive the
    // merge must not mark the tab saved.
    const { family: stored, merged } = mergeSavedFamily(
      next,
      read.status === 'ok' ? read.store : emptyFamilyStore(),
      family,
    );
    const persistMerged = (): boolean => {
      const persisted = persistFamilyStore(merged, storage);
      if (!persisted) {
        setPersistFailures((current) => recordPersist(current, 'families', false));
        setStorageNotice('shown');
      }
      return persisted;
    };
    if (!stored) {
      // The merge kept a tombstone for this chart: another window deleted it
      // after this one last read the library. Persist the merged view anyway -
      // it may carry that window's other changes - and report the deletion
      // instead of a storage failure the browser never raised.
      const persisted = persistMerged();
      setFamilyStore(merged);
      return { kind: 'refused', refusal: persisted ? 'deleted' : 'storage' };
    }
    if (!persistMerged()) {
      return { kind: 'refused', refusal: 'storage' };
    }
    setFamilyStore(merged);
    // The saved state becomes the tab's baseline, so the tab reads as clean.
    const baseline = { ...chartStateOf(tab), title: tab.title };
    // The history's present entry carries its own copy of the baseline;
    // leaving it stale would make an undo after a save report unsaved
    // changes (or hide real ones). Every entry carries the same baseline,
    // because an undo can land on any of them.
    const history = histories.current.get(tab.id);
    if (history) {
      const withBaseline = (entry: Snapshot): Snapshot => ({ ...entry, baseline });
      histories.current.set(tab.id, {
        ...history,
        past: history.past.map(withBaseline),
        present: withBaseline(history.present),
        future: history.future.map(withBaseline),
        lastKey: undefined,
        lastAt: undefined,
      });
    }
    setTabsNow((current) =>
      current.map((item) =>
        item.id === tab.id
          ? { ...item, familyId: stored.id, familyDeleted: false, baseline }
          : item,
      ),
    );
    return { kind: 'saved', family: stored };
  };

  const savingChartRef = useRef(false);
  const saveActiveTab = () => {
    if (!activeTab) return;
    // A same-task double activation (programmatic or AT) would save twice from
    // the same pre-render families closure; block until this task yields.
    if (savingChartRef.current) return;
    savingChartRef.current = true;
    queueMicrotask(() => {
      savingChartRef.current = false;
    });
    const result = saveTabAsFamily(activeTab);
    if (result.kind === 'refused') {
      setNotice({ text: saveRefusalMessage(result.refusal), kind: 'error' });
      return;
    }
    setNotice({ text: `Saved “${result.family.name}” to charts.`, kind: 'ok' });
  };

  /** Right-clicking the chart name turns it into an underlined text field. */
  const beginTitleEdit = () => {
    if (!activeTab) return;
    titleCancel.current = false;
    titleFinishing.current = false;
    titleFocusReturn.current = false;
    setTitleDraft(activeTab.title);
    setTitleEditing(true);
  };

  const commitTitleEdit = () => {
    if (titleFinishing.current) return;
    titleFinishing.current = true;
    if (titleCancel.current) {
      titleCancel.current = false;
      setTitleEditing(false);
      return;
    }
    if (activeTab) {
      const next = titleDraft.trim() || 'Untitled chart';
      if (next !== activeTab.title) commitChart({ title: next }, { key: 'title' });
    }
    // The blur commit runs after the focusout that ended the session (or
    // creates one itself), so end it here too: two renames far apart must not
    // merge into one undo step.
    endSessions((sessions) => endHistorySessionKey(sessions, 'title'));
    setTitleEditing(false);
  };

  const cancelTitleEdit = () => {
    if (titleFinishing.current) return;
    titleFinishing.current = true;
    titleCancel.current = true;
    setTitleEditing(false);
  };

  /**
   * A fresh id for this window, so its workbench leases can be told apart
   * from another window's. Not persisted: a reload is a new window owner.
   */
  const windowOwner = useRef(newTabId());
  /** When the leases were last scanned and written, for the throttle below. */
  const leaseRenewedAt = useRef(0);
  /** The workbench ids this window wrote into its lease last time. */
  const leaseHeld = useRef<ReadonlySet<string>>(new Set());

  /**
   * Workbenches an undo or redo entry can still restore.
   *
   * Loading a preset moves the tab to a new workbench and pushes the old chart
   * into history. Undo brings the old id back, so the old workbench has to stay
   * leased while any entry references it.
   */
  const historyWorkbenchHolders = () =>
    historyHeldWorkbenches(histories.current.values()).map((workbenchId) => ({ workbenchId }));

  /**
   * Renew this window's workbench leases.
   *
   * Every window holding a chart renews its lease while it is open; a detach
   * checks the leases first, so one window closing a chart cannot detach the
   * genomic rows another window is still reading. The lease lives in
   * localStorage because that is the only thing every window of the origin
   * shares. Each window writes only its own key, so two renewals cannot erase
   * each other.
   *
   * Holders come from the persisted library, never this window's in-memory
   * copy: another window may have deleted a chart this window still remembers,
   * and renewing its lease forever would block that workbench's release.
   * Dead owners' keys are pruned on the same pass.
   */
  useEffect(() => {
    const renew = () => {
      const now = Date.now();
      // Holders first: the held set decides whether the throttle may be
      // bypassed. The family-holder cache makes this cheap on a drag, and the
      // storage scans below still run at most once per second.
      const holders = [
        ...persistedFamilyHolders(familyHolders.get()),
        ...historyWorkbenchHolders(),
      ];
      const held = heldWorkbenches(tabs, holders);
      // This effect re-runs on every tabs change (each pointer move of a
      // drag); the two storage scans and the write are not worth repeating
      // inside one second. The lease TTL is many minutes, so skipping is safe
      // - but a newly held workbench must be leased at once: until it is,
      // another window's release/gc can detach the rows this chart reads.
      if (!leasesNeedRenewal(leaseRenewedAt.current, now, held, leaseHeld.current)) return;
      leaseRenewedAt.current = now;
      const storage = defaultStorage();
      if (!storage) return;
      const leases = renewWorkbenchLeases(
        readWorkbenchLeases(storage),
        held,
        windowOwner.current,
        now,
      );
      const wrote = writeWorkbenchLeases(leases, windowOwner.current, storage, now);
      // A refused write is not a held lease: leave the old set so the next
      // renewal tries again instead of being throttled by a lie.
      leaseHeld.current = nextLeaseHeld(leaseHeld.current, held, wrote);
      pruneWorkbenchLeases(storage, now, windowOwner.current);
    };
    renew();
    const timer = window.setInterval(renew, WORKBENCH_LEASE_RENEW_MS);
    return () => window.clearInterval(timer);
  }, [tabs, familyStore]);

  /**
   * Releases waiting for another window's lease to expire.
   *
   * A release vetoed by a live lease is not retried by anything later: the
   * other window closes its chart, its lease expires, and the workbench would
   * stay attached forever. One timer per workbench re-runs the release after a
   * TTL; if the lease is renewed again the retry simply schedules another.
   */
  const releaseRetries = useMemo(
    () => createReleaseRetryQueue(WORKBENCH_RELEASE_RETRY_MS),
    [],
  );
  const releaseLatest = useRef<(workbenchId: string) => void>(() => {});
  const cancelReleaseRetry = (workbenchId: string) => releaseRetries.cancel(workbenchId);
  const scheduleReleaseRetry = (workbenchId: string) => {
    // The callback runs much later, from a render that may be long gone: go
    // through the latest release function, not this closure's state.
    releaseRetries.schedule(workbenchId, (id) => releaseLatest.current(id));
  };
  useEffect(() => () => releaseRetries.clear(), [releaseRetries]);

  /**
   * Detach a workbench's genomic rows once no open tab or saved family uses it.
   *
   * The library record itself stays: another chart may attach it later, and
   * collecting unused datasets is the explicit way to remove it. The legacy
   * empty id is never released: it is the shared bucket older charts adopt.
   *
   * Three things beyond this window's state can still hold the workbench: a
   * saved family in another window (read from the persisted library), an
   * undo/redo entry (which can restore the id), and another window's lease.
   * The lease is checked again after the store is ready, as late as possible
   * before the detach, because opening it yields and another window may have
   * opened the chart in the meantime. A lease that is still live schedules a
   * retry for when it must have expired.
   */
  const releaseWorkbenchIfUnused = (
    workbenchId: string,
    next: { tabs: FamilyTab[]; families: SavedFamily[] } = { tabs, families },
    justSaved: SavedFamily | null = null,
    ignoringFamilyId: string | null = null,
  ) => {
    if (!workbenchId) return;
    // The saved library could not be read: it may still hold this workbench,
    // so nothing may be detached until the user resets or repairs it.
    if (familyUnreadable) return;
    const storage = defaultStorage();
    const stillLeasedByOther = () =>
      leasedByOther(
        readWorkbenchLeases(storage),
        workbenchId,
        windowOwner.current,
        Date.now(),
      );
    // The holders are recomputed, never remembered: opening the store yields,
    // and in that time another window may have opened the chart, this window
    // may have saved the family, or an undo may have revived its workbench.
    // Only the lease used to be re-checked, so a revived family could lose its
    // attachment.
    const plan = (tabsNow: FamilyTab[], opened: boolean) =>
      planRelease({
        workbenchId,
        tabs: tabsNow,
        families: familiesRef.current,
        persistedFamilies: storage ? readFamilyHolders(storage) : [],
        history: [...histories.current.values()],
        justSaved,
        ignoringFamilyId,
        leased: stillLeasedByOther(),
        opened,
      });
    const before = plan(next.tabs, false);
    if (before === 'skip') {
      cancelReleaseRetry(workbenchId);
      return;
    }
    if (before === 'wait') {
      // Another window still holds it: closing this one is not the last word.
      scheduleReleaseRetry(workbenchId);
      return;
    }
    cancelReleaseRetry(workbenchId);
    void (async () => {
      const store = openGenomicStore(workbenchId);
      // Opening the store can yield; re-check right before detaching.
      await store.ready();
      if (plan(tabsRef.current, true) !== 'detach') {
        scheduleReleaseRetry(workbenchId);
        return;
      }
      await store.detachDataset();
      const dropped = storage
        ? writeWorkbenchLeases(
            dropWorkbenchLease(readWorkbenchLeases(storage), workbenchId, windowOwner.current),
            windowOwner.current,
            storage,
          )
        : true;
      // A written lease no longer names it: if it is held again (an undo), the
      // next renewal must re-acquire it instead of being throttled. A refused
      // write keeps the old belief, which still matches storage.
      if (dropped) {
        leaseHeld.current = new Set(
          [...leaseHeld.current].filter((id) => id !== workbenchId),
        );
      }
      await genomics.refresh();
    })().catch((error: unknown) => {
      console.warn('The unused genomic workbench could not be detached.', error);
      // A refused open or detach must not leave the workbench attached
      // forever: check again once the other windows' leases must have expired.
      scheduleReleaseRetry(workbenchId);
    });
  };
  // Retries fire outside any render; keep them pointed at the current state.
  useEffect(() => {
    releaseLatest.current = releaseWorkbenchIfUnused;
  });

  const closeTab = (tabId: string) => {
    const tab = tabs.find((item) => item.id === tabId);
    if (!tab) return;
    const drop = (justSaved: SavedFamily | null = null) => {
      const remainingTabs = tabsRef.current.filter((item) => item.id !== tabId);
      // A stale write from another window may still list this tab; remember
      // the close until storage agrees, or it comes back.
      closedTabIds.current = new Set([...closedTabIds.current, tabId]);
      // Every workbench the closing tab's undo history could restore is a
      // holder too: deleting the history below would leave it attached.
      const workbenches = closeTabWorkbenches(tab.workbenchId, histories.current.get(tabId));
      setTabsNow(remainingTabs);
      // The closed tab's history goes first: an undo entry that can never be
      // shown again must not keep its workbench from being released.
      histories.current.delete(tabId);
      for (const workbenchId of workbenches) {
        releaseWorkbenchIfUnused(
          workbenchId,
          { tabs: remainingTabs, families },
          justSaved,
        );
      }
      updateActiveTabId((currentId) => {
        if (currentId !== tabId) return currentId;
        return remainingTabs.length ? at(remainingTabs, remainingTabs.length - 1).id : null;
      });
      setTargetPartnerId(null);
      setLinking(false);
      setLinkSource(null);
      setLinkTarget(null);
    };
    if (isTabDirty(tab)) {
      setSavePromptError(null);
      setPendingAction({ label: `Close “${tab.title}”`, tabId, run: drop });
      return;
    }
    drop();
  };

  const selectTab = (tabId: string) => {
    updateActiveTabId(tabId);
    setTargetPartnerId(null);
    // A link source id is chart-local; carrying it across a tab switch could
    // silently connect an unrelated person who happens to share the id.
    setLinking(false);
    setLinkSource(null);
    setLinkTarget(null);
  };

  /**
   * Open a teaching preset.
   *
   * A preset is a template, so it never writes to the library. If the preset
   * is already open it is focused rather than opened twice, and an empty
   * chart takes the preset's model in place, which is the seamless case.
   */
  const openPreset = (preset: Preset) => {
    const alreadyOpen = tabs.find((tab) => tab.presetId === preset.id);
    if (alreadyOpen) {
      selectTab(alreadyOpen.id);
      setNotice({ text: `“${preset.name}” is already open.`, kind: 'ok' });
      return;
    }
    guardEdits(`Open “${preset.name}”`, (justSaved) => {
      const state: ChartState = {
        persons: clone(preset.persons),
        couples: [],
        config: { ...preset.config },
        focusedMode: preset.focusMode,
        overrides: {},
        selectedId: preset.probandId,
        notes: '',
        // Evidence declarations belong to the pedigree being replaced. The
        // preset's person ids are a different family, so keeping them would
        // apply the old markers to the new chart.
        declaredMarkers: [],
        weighByQuality: false,
      };
      // An unedited chart simply takes the preset's model: nothing is lost and
      // nothing is asked. Choosing a preset is not an edit, so the chart reads
      // clean afterwards and the next preset swaps in just as easily. This is
      // what lets the user skim the teaching cases without filling the screen
      // with tabs or the library with copies.
      if (activeTab) {
        const nextTab: FamilyTab = {
          ...activeTab,
          ...state,
          presetId: preset.id,
          title: preset.name,
          // A preset is a fresh template: the previous chart's paper size
          // would leave it drawn small in a corner of an oversized sheet. It
          // is fitted to the new cast by the layout effect.
          sheet: null,
          // A preset is not the saved family that tab was showing: keeping
          // its identity would make the next Save overwrite that family and
          // the genomic workbench would still point at its data. `familyDeleted`
          // is cleared with it: a tab detached by a deletion would otherwise
          // stay permanently "unsaved" (and warn on unload) after a preset swap.
          familyId: null,
          familyDeleted: false,
          workbenchId: newTabId(),
          baseline: { ...state, title: preset.name },
        };
        const dropped = pushHistory(activeTab, snapshotOf(nextTab), `preset:${preset.id}`);
        const nextTabs = tabsRef.current.map((tab) =>
          tab.id === activeTab.id ? nextTab : tab,
        );
        setTabsNow(nextTabs);
        releaseHistoryDrops(dropped, nextTabs);
        releaseWorkbenchIfUnused(activeTab.workbenchId, { tabs: nextTabs, families }, justSaved);
        // The chart was replaced under the same tab id, so `selectTab`'s reset
        // never runs: link source/target and the partner choice are local to
        // the old cast, and presets reuse ids like p1 - a stale link source
        // would connect an unrelated person on the next canvas click.
        setTargetPartnerId(null);
        setLinking(false);
        setLinkSource(null);
        setLinkTarget(null);
        setNotice({ text: `Loaded “${preset.name}”`, kind: 'ok' });
        return;
      }
      newTab(state, preset.name, preset.id);
      setNotice({ text: `Opened “${preset.name}” in a new tab.`, kind: 'ok' });
    });
  };

  const openSavedFamily = (family: SavedFamily) => {
    // A chart that is already open is focused, not opened again, so clicking
    // it repeatedly cannot fill the tab strip with copies of one chart.
    const alreadyOpen = tabs.find((tab) => tab.familyId === family.id);
    if (alreadyOpen) {
      selectTab(alreadyOpen.id);
      setNotice({ text: `“${family.name}” is already open.`, kind: 'ok' });
      return;
    }
    guardEdits(`Open “${family.name}”`, () => {
      const state: ChartState = {
        persons: clone(family.persons),
        couples: [...family.couples],
        config: { ...family.config },
        focusedMode: family.focusedMode,
        overrides: { ...family.overrides },
        selectedId: family.selectedId,
        notes: family.notes ?? '',
      };
      const tab = makeTab(state, {
        title: family.name,
        familyId: family.id,
        workbenchId: family.workbenchId || null,
        declaredMarkers: family.declaredMarkers,
        weighByQuality: family.weighByQuality,
      });
      setTabsNow((current) => [...current, tab]);
      updateActiveTabId(tab.id);
      setTargetPartnerId(null);
      setLinking(false);
      setLinkSource(null);
      setLinkTarget(null);
    });
  };

  /**
   * Persist one library change and only then adopt it.
   *
   * Rename, pin and delete used to update state and toast success at once;
   * the write landed later in the persist effect, so a quota refusal left a
   * lying “Deleted” beside the storage banner. Like `saveTabAsFamily`, the
   * change is merged with storage and written here, synchronously, and the
   * caller is told whether it landed: success toasts only on success, and a
   * refusal shows the failure sentence instead.
   */
  const commitLibraryChange = (
    next: FamilyStore,
    successText: string,
    failureText: string,
  ): boolean => {
    if (familyUnreadable) {
      setNotice({ text: failureText, kind: 'error' });
      return false;
    }
    const storage = defaultStorage();
    const read = readFamilyStoreFrom(storage);
    // An over-cap entry (`tooMany`) is protected identically: merging with
    // the readable store and persisting would erase it.
    if (storeReadProtected(read)) {
      setFamilyUnreadable(true);
      setNotice({ text: failureText, kind: 'error' });
      return false;
    }
    const merged = mergeFamilyStores(
      next,
      read.status === 'ok' ? read.store : emptyFamilyStore(),
    );
    const pruned = pruneDeleted(merged);
    const persisted = persistFamilyStore(pruned, storage);
    setPersistFailures((current) => recordPersist(current, 'families', persisted));
    if (!persisted) {
      setStorageNotice((current) => (current === 'dismissed' ? current : 'shown'));
      setNotice({ text: failureText, kind: 'error' });
      return false;
    }
    setNotice({ text: successText, kind: 'ok' });
    setFamilyStore(pruned);
    return true;
  };

  /**
   * Rename a saved chart.
   *
   * Returns whether the rename was stored. A refused write leaves both the
   * library and the open tab untouched, and the caller keeps the dialog open
   * so the typed name is not lost to a retry.
   */
  const renameFamily = (family: SavedFamily, name: string): boolean => {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const now = Date.now();
    const next: FamilyStore = {
      ...familyStore,
      families: families.map((item) =>
        // The timestamp is the merge order across windows: without it a
        // rename in one window ties with the stale copy in another and
        // could be lost.
        item.id === family.id ? { ...item, name: trimmed, updatedAt: now } : item,
      ),
    };
    if (
      !commitLibraryChange(
        next,
        `Renamed “${family.name}” to “${trimmed}”.`,
        `This browser refused the rename, so “${family.name}” keeps its old name. Free up space or allow site data, then try again.`,
      )
    ) {
      return false;
    }
    // The open tab takes the new name too, and counts it as saved: the
    // library entry it belongs to has already been renamed. Only on success —
    // a refused write leaves the tab's title and baseline as they were.
    // Its undo entries carry the old title as well, so rewrite them: the next
    // Ctrl+Z must not revert the rename on screen while familyId still points
    // at the renamed family (and the next save write the old name back).
    for (const tab of tabsRef.current) {
      if (tab.familyId === family.id) retitleHistory(tab.id, trimmed);
    }
    setTabsNow((current) =>
      current.map((tab) =>
        tab.familyId === family.id
          ? { ...tab, title: trimmed, baseline: { ...tab.baseline, title: trimmed } }
          : tab,
      ),
    );
    return true;
  };

  const deleteFamily = (family: SavedFamily): boolean => {
    // A tombstone, not just a removal: another window still holding the old
    // array would otherwise merge it back on its next write.
    const next = deleteFamilyFromStore(familyStore, family.id);
    if (
      !commitLibraryChange(
        next,
        `Deleted “${family.name}”. Any open tab of it is now unsaved.`,
        `This browser refused the deletion, so “${family.name}” is still in saved charts. Free up space or allow site data, then try again.`,
      )
    ) {
      return false;
    }
    // The workbench release runs only once the deletion is stored: a
    // refused write leaves the chart (and its lease) exactly as it was.
    releaseWorkbenchIfUnused(
      family.workbenchId,
      {
        tabs,
        families: families.filter((item) => item.id !== family.id),
      },
      null,
      // The persisted store still lists this family until the state change
      // above is written; it must not veto its own deletion.
      family.id,
    );
    // A tab bound to a deleted chart becomes a draft rather than vanishing.
    // `familyDeleted` keeps it dirty: without it the tab read clean and its
    // next close dropped the only copy without a prompt.
    setTabsNow((current) =>
      current.map((tab) => detachedAfterFamilyDelete(tab, family.id)),
    );
    return true;
  };

  const togglePin = (family: SavedFamily) => {
    const now = Date.now();
    const next: FamilyStore = {
      ...familyStore,
      families: families.map((item) =>
        item.id === family.id
          ? { ...item, pinned: !item.pinned, updatedAt: now }
          : item,
      ),
    };
    commitLibraryChange(
      next,
      family.pinned
        ? `Unpinned “${family.name}”.`
        : `Pinned “${family.name}” to the top.`,
      `This browser refused the change, so “${family.name}” ${family.pinned ? 'stays pinned' : 'is not pinned'}. Free up space or allow site data, then try again.`,
    );
  };

  // --- Editing --------------------------------------------------------------
  /**
   * Apply an edit, or refuse it and say why.
   *
   * The refusal is returned rather than toasted: the Inspector prints it under
   * the control that caused it, where it stays until the edit is corrected.
   */
  const updatePerson = (id: string, patch: Partial<Person>, key?: string): string | null => {
    // A patch that changes nothing is not an edit: re-clicking the active sex
    // or phenotype segment pushed an identical snapshot, so Ctrl+Z did
    // nothing. Checked before the validations, which could otherwise refuse
    // the state the person already has.
    // From the ref, not this render: a late commit must not judge against a
    // chart an earlier commit already changed (the rule commitChart follows).
    const current = tabsRef.current
      .find((tab) => tab.id === activeTabId)
      ?.persons.find((person) => person.id === id);
    if (current && !personPatchChanges(current, patch)) return null;
    const parentPatch = [patch.mother_id, patch.father_id].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    for (const parentId of parentPatch) {
      if (parentId === id) {
        return 'A person cannot be their own parent.';
      }
      if (ancestorsOf(persons, parentId).has(id)) {
        return 'That parent link would create a cycle. Choose someone outside this person’s descendants.';
      }
    }
    if (patch.sex) {
      const conflict = conflictingPartner(persons, couples, id, patch.sex);
      if (conflict) {
        const same = patch.sex === 'Male' ? 'two men' : 'two women';
        return `${conflict.label} is already a partner of this person, and ${same} cannot reproduce. Unlink them first, or choose a different sex.`;
      }
      const childrenOf = persons.filter((c) => c.mother_id === id || c.father_id === id);
      const asMother = childrenOf.some((c) => c.mother_id === id);
      const asFather = childrenOf.some((c) => c.father_id === id);
      if (patch.sex === 'Male' && asMother) {
        return `This person is the mother of ${childrenOf.length === 1 ? 'a child' : 'children'}, so they cannot be recorded as male. Change the parent role first.`;
      }
      if (patch.sex === 'Female' && asFather) {
        return `This person is the father of ${childrenOf.length === 1 ? 'a child' : 'children'}, so they cannot be recorded as female. Change the parent role first.`;
      }
    }
    const patched = persons.map((p) => (p.id === id ? { ...p, ...patch } : p));
    const nextPersons =
      'mother_id' in patch || 'father_id' in patch
        ? relabelToGeneration(patched, id)
        : patched;
    commitChart({ persons: nextPersons }, key ? { key } : {});
    return null;
  };

  const addPerson = () => {
    setLinking(false);
    setLinkSource(null);
    const id = uniqueId(persons);
    const label = nextLabel(persons, 0);
    const person: Person = {
      id,
      label,
      sex: 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
      generation: 0,
    };
    if (!activeTab) {
      // The last tab can be closed. Adding a person then has to open a fresh
      // chart instead of committing into nowhere.
      newTab({ ...emptyChartState(), persons: [person], selectedId: id }, 'Untitled chart');
    } else {
      commitChart({ persons: [...persons, person], selectedId: id });
    }
    setNotice({
      text: `${label} added. Set parents, or use “Link people” to connect an existing partner.`,
      kind: 'ok',
    });
  };

  const addPartner = () => {
    if (!selected) return;
    setLinking(false);
    setLinkSource(null);
    const generations = computeGenerations(persons);
    // The stored generation is written at creation and goes stale when a
    // parent link moves the person to another row; `computeGenerations`
    // already treats it as a floor, so its answer is the row layout uses.
    const generation = generations.get(selected.id) ?? selected.generation ?? 0;
    const id = uniqueId(persons);
    const partner: Person = {
      id,
      label: nextLabel(persons, generation),
      sex: selected.sex === 'Male' ? 'Female' : selected.sex === 'Female' ? 'Male' : 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
      generation,
    };
    const key = coupleKey(selected.id, id);
    commitChart({
      persons: [...persons, partner],
      couples: couples.includes(key) ? couples : [...couples, key],
      selectedId: id,
    });
  };

  const addChild = () => {
    if (!selected) return;
    const partnerId = partnerIds(persons, couples, selected.id)[0];
    const partner = partnerId ? persons.find((p) => p.id === partnerId) : undefined;
    const generations = computeGenerations(persons);
    const generation =
      Math.max(
        generations.get(selected.id) ?? selected.generation ?? 0,
        generations.get(partner?.id ?? '') ?? partner?.generation ?? 0,
      ) + 1;

    // Roles must be distinct even when a sex is unknown: a child cannot have
    // the same person as both parents.
    const knownMother =
      selected.sex === 'Female' ? selected : partner?.sex === 'Female' ? partner : null;
    const knownFather =
      selected.sex === 'Male' ? selected : partner?.sex === 'Male' ? partner : null;
    let motherId = knownMother?.id ?? null;
    let fatherId = knownFather?.id ?? null;
    if (motherId && !fatherId) {
      fatherId = partner ? (motherId === selected.id ? partner.id : selected.id) : null;
    } else if (!motherId && fatherId) {
      motherId = partner ? (fatherId === selected.id ? partner.id : selected.id) : null;
    } else if (!motherId && !fatherId) {
      motherId = selected.id;
      fatherId = partner?.id ?? null;
    }

    const child: Person = {
      id: uniqueId(persons),
      label: nextLabel(persons, generation),
      sex: 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: motherId,
      father_id: fatherId,
      generation,
    };
    commitChart({ persons: [...persons, child], selectedId: child.id });
    setNotice({
      text: partner
        ? `${child.label} added with ${partner.label} as the other parent.`
        : `${child.label} added with one known parent. Add a partner to complete the couple.`,
      kind: 'ok',
    });
  };

  const deletePerson = (id: string) => {
    setLinking(false);
    setLinkSource(null);
    const nextOverrides = { ...overrides };
    delete nextOverrides[id];
    const twinLeft = persons.some((p) => p.twin?.id === id);
    commitChart({
      persons: persons
        .filter((p) => p.id !== id)
        .map((p) => ({
          ...p,
          mother_id: p.mother_id === id ? null : p.mother_id,
          father_id: p.father_id === id ? null : p.father_id,
          // A twin pair is symmetric: removing one member clears the other's
          // half of the link instead of leaving a dangling id behind.
          ...(p.twin?.id === id ? { twin: undefined } : {}),
        })),
      couples: couples.filter((key) => {
        // An ambiguous key cannot be read back; keep it rather than delete a
        // link the user did not choose.
        const pair = coupleFromKey(key);
        return pair ? !pair.includes(id) : true;
      }),
      overrides: nextOverrides,
      selectedId: selectedId === id ? null : selectedId,
    });
    setNotice({
      text: twinLeft
        ? 'Person removed and the surviving twin link cleared. Undo with Ctrl+Z.'
        : 'Person removed. Undo with Ctrl+Z.',
      kind: 'ok',
    });
  };

  const linkPartner = (a: string, b: string) => {
    if (a === b) return;
    const personA = persons.find((p) => p.id === a);
    const personB = persons.find((p) => p.id === b);
    if (personA && personB) {
      const conflict = partnerSexConflict(personA, personB);
      if (conflict) {
        setNotice({ text: conflict, kind: 'error' });
        return;
      }
    }
    const key = coupleKey(a, b);
    if (!couples.includes(key)) commitChart({ couples: [...couples, key] });
    if (personA && personB) {
      setNotice({
        text: `${personA.label} and ${personB.label} linked as partners.`,
        kind: 'ok',
      });
    }
  };

  const unlinkPartner = (a: string, b: string) => {
    const key = coupleKey(a, b);
    commitChart({ couples: couples.filter((item) => item !== key) });
    setNotice({ text: 'Partner link removed.', kind: 'ok' });
  };

  /**
   * Record a twin link on both people in one edit.
   *
   * Both sides are written together because a one-sided link is not a twin
   * pair: the validator would ignore it. The same call updates the zygosity of
   * an existing pair, so the inspector has one path for link and change.
   */
  const linkTwin = (a: string, b: string, zygosity: TwinZygosity) => {
    if (a === b) return;
    commitChart({
      persons: persons.map((p) =>
        p.id === a || p.id === b
          ? { ...p, twin: { id: p.id === a ? b : a, zygosity } }
          : p,
      ),
    });
    const twinA = persons.find((p) => p.id === a);
    const twinB = persons.find((p) => p.id === b);
    setNotice({
      text: `${twinA?.label ?? a} and ${twinB?.label ?? b} linked as ${zygosity} twins.`,
      kind: 'ok',
    });
  };

  const unlinkTwin = (a: string, b: string) => {
    commitChart({
      persons: persons.map((p) =>
        p.id === a || p.id === b ? { ...p, twin: undefined } : p,
      ),
    });
    setNotice({ text: 'Twin link removed.', kind: 'ok' });
  };

  /** Add a child whose two parents are both already on the chart. */
  const addChildOfCouple = (a: string, b: string) => {
    const personA = persons.find((p) => p.id === a);
    const personB = persons.find((p) => p.id === b);
    if (!personA || !personB) return;
    const conflict = partnerSexConflict(personA, personB);
    if (conflict) {
      setNotice({ text: conflict, kind: 'error' });
      return;
    }
    const generations = computeGenerations(persons);
    const generation =
      Math.max(
        generations.get(a) ?? 0,
        generations.get(b) ?? 0,
      ) + 1;
    // Roles must be distinct even when a sex is unknown: a child cannot have
    // the same person as both parents.
    const knownMother =
      personA.sex === 'Female' ? personA : personB.sex === 'Female' ? personB : null;
    const knownFather =
      personA.sex === 'Male' ? personA : personB.sex === 'Male' ? personB : null;
    let motherId = knownMother?.id ?? null;
    let fatherId = knownFather?.id ?? null;
    if (motherId && !fatherId) {
      fatherId = motherId === a ? b : a;
    } else if (!motherId && fatherId) {
      motherId = fatherId === a ? b : a;
    } else if (!motherId && !fatherId) {
      motherId = a;
      fatherId = b;
    }
    const child: Person = {
      id: uniqueId(persons),
      label: nextLabel(persons, generation),
      sex: 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: motherId,
      father_id: fatherId,
      generation,
    };
    const key = coupleKey(a, b);
    commitChart({
      persons: [...persons, child],
      couples: couples.includes(key) ? couples : [...couples, key],
      selectedId: child.id,
    });
    setNotice({
      text: `${child.label} added as the child of ${personA.label} and ${personB.label}.`,
      kind: 'ok',
    });
  };

  /** Add a child of one person; the second parent is left unknown. */
  const addChildOfSingleParent = (parentId: string) => {
    const parent = persons.find((p) => p.id === parentId);
    if (!parent) return;
    const generations = computeGenerations(persons);
    const generation = (generations.get(parentId) ?? 0) + 1;
    const child: Person = {
      id: uniqueId(persons),
      label: nextLabel(persons, generation),
      sex: 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: parent.sex === 'Female' ? parent.id : null,
      father_id: parent.sex === 'Male' ? parent.id : null,
      generation,
    };
    // Unknown sex may take either role; label the child as having one known
    // parent either way.
    if (!child.mother_id && !child.father_id) child.mother_id = parent.id;
    commitChart({ persons: [...persons, child], selectedId: child.id });
    setNotice({
      text: `${child.label} added with ${parent.label} as the only known parent.`,
      kind: 'ok',
    });
  };

  // --- Linking mode ---------------------------------------------------------
  const cancelLink = () => {
    setLinking(false);
    setLinkSource(null);
    setLinkTarget(null);
  };

  const toggleLinkMode = () => {
    if (linking) {
      cancelLink();
      return;
    }
    setLinking(true);
    setLinkSource(null);
    setLinkTarget(null);
    setNotice({
      text: 'Link mode: click the first person, then the second, and choose how they are related.',
      kind: 'ok',
    });
  };

  const handleCanvasSelect = (id: string | null) => {
    if (!activeTabId) return;
    if (!id) {
      patchTab(activeTabId, { selectedId: null });
      return;
    }
    if (!linking) {
      patchTab(activeTabId, { selectedId: id });
      return;
    }
    if (!linkSource) {
      setLinkSource(id);
      patchTab(activeTabId, { selectedId: id });
      const person = persons.find((p) => p.id === id);
      setNotice({
        text: `${person?.label ?? 'Person'} selected. Click a second person, or add a child of one parent.`,
        kind: 'ok',
      });
      return;
    }
    if (linkSource === id) {
      setNotice({ text: 'Choose a different second person.', kind: 'error' });
      return;
    }
    const source = persons.find((p) => p.id === linkSource);
    const target = persons.find((p) => p.id === id);
    if (source && target) {
      const conflict = partnerSexConflict(source, target);
      if (conflict) {
        setNotice({ text: conflict, kind: 'error' });
        return;
      }
    }
    patchTab(activeTabId, { selectedId: id });
    setLinkTarget({ a: linkSource, b: id });
  };

  // --- Import and export ----------------------------------------------------
  const onImport = async (file: File | undefined) => {
    if (!file) return;
    // Read whole before parsing: refuse an oversized pick before file.text()
    // materialises it.
    const refused = importTooLarge(file.name, file.size);
    if (refused) {
      setNotice({ text: refused, kind: 'error' });
      return;
    }
    try {
      const text = await file.text();
      // A PED table carries no config or couples of its own; a JSON file does.
      const isPed = /\.(ped|txt)$/i.test(file.name);
      const parsed = isPed
        ? { ...parsePed(text), config: clampConfig(undefined) }
        : parsePedigreeFile(text);
      // The byte cap cannot bound the cast: a ~1 MB PED is thousands of
      // people. Refuse past the person cap before the chart is built.
      const tooMany = importedPersonRefusal(file.name, parsed.persons.length);
      if (tooMany) {
        setNotice({ text: tooMany, kind: 'error' });
        return;
      }
      const baseName = file.name
        .replace(/\.(json|ped|txt)$/i, '')
        .replace(/[_-]+/g, ' ')
        .trim();
      guardEdits(`Import “${file.name}”`, () => {
        const state: ChartState = {
          persons: parsed.persons,
          couples: parsed.couples.map(([a, b]) => coupleKey(a, b)),
          config: clampConfig(parsed.config),
          focusedMode: 'AutosomalDominant',
          overrides: {},
          selectedId:
            parsed.persons.find((p) => p.affected === true)?.id ?? parsed.persons[0]?.id ?? null,
          notes: '',
        };
        // Importing the same file twice focuses the first copy rather than
        // adding another tab for the same chart. "The same file" means the
        // same content, not merely the same name (F8): a different file
        // that shares the title is imported as its own tab.
        const title = baseName || 'Imported chart';
        // The ref, not this render: the file read above may have outlived the
        // tab strip this closure saw.
        const alreadyOpen = tabsRef.current.find(
          (tab) =>
            tab.title === title &&
            !tab.familyId &&
            sameImportedContent(tab.persons, tab.couples, state.persons, state.couples),
        );
        if (alreadyOpen) {
          selectTab(alreadyOpen.id);
          setNotice({ text: `“${title}” is already open.`, kind: 'ok' });
          return;
        }
        newTab(state, title);
        setNotice({
          text: `Imported ${parsed.persons.length} ${parsed.persons.length === 1 ? 'person' : 'people'}.`,
          kind: 'ok',
        });
      });
    } catch (error) {
      setNotice({
        text:
          error instanceof Error ? error.message : 'The pedigree file could not be read.',
        kind: 'error',
      });
    }
  };

  const exportJson = () => {
    const blockers = pedigreeExportBlockers(persons);
    if (blockers.length) {
      setNotice({ text: blockers.join(' '), kind: 'error' });
      setExportOpen(false);
      return;
    }
    const payload = toPedigreeFile(persons, config, couples);
    // The JSON writer leaves out an explicit couple that cannot reproduce (two
    // partners of the same sex), because the reader refuses such a pair. Say so
    // instead of dropping the link silently, the way the PED export reports its
    // losses: the file is still written, so this is a note, not an error.
    const byId = new Map(persons.map((person) => [person.id, person]));
    const written = new Set(payload.couples.map(([a, b]) => coupleKey(a, b)));
    const droppedCouples = new Set<string>();
    for (const key of couples) {
      const pair = coupleFromKey(key);
      if (!pair) continue;
      const [a, b] = pair;
      if (a === b) continue;
      const normalized = coupleKey(a, b);
      if (written.has(normalized) || droppedCouples.has(normalized)) continue;
      const first = byId.get(a);
      const second = byId.get(b);
      if (!first || !second || canBePartners(first.sex, second.sex)) continue;
      droppedCouples.add(normalized);
    }
    if (droppedCouples.size > 0) {
      setNotice({
        text: `JSON pedigree exported. ${
          droppedCouples.size === 1
            ? 'One partner link was'
            : `${droppedCouples.size} partner links were`
        } left out: a couple of the same sex cannot be read back as a biological pairing.`,
        kind: 'ok',
      });
    }
    downloadText(
      `${slug(activeTab?.title ?? 'pedigree')}.json`,
      `${JSON.stringify(payload, null, 2)}\n`,
      'application/json',
    );
    setExportOpen(false);
  };

  /**
   * Report-derived exports are refused unless the report on screen belongs to
   * this chart and selection: a methods paragraph or a reproducibility bundle
   * describing an earlier version of the chart - or the empty report of a tab
   * that has not solved yet - is worse than no export at all.
   */
  const refuseStaleExport = (): boolean => {
    if (!reportIsStale && reportMatchesSelection && report.modes.length > 0) return false;
    setNotice({
      text: reportIsStale
        ? 'The analysis is out of date. Retry it before exporting methods or a reproducibility bundle.'
        : 'The analysis for this chart has not finished yet. Wait for it before exporting methods or a reproducibility bundle.',
      kind: 'error',
    });
    return true;
  };

  // A record of what the screen showed, for someone who was not at the screen.
  const exportRepro = (redaction: Redaction) => {
    if (refuseStaleExport()) return;
    const title = activeTab?.title ?? 'pedigree';
    const snapshot = buildSnapshot({
      title,
      config,
      persons,
      report,
      dataset: genomics.dataset,
      evidence: evidence.requests,
      dosages: evidence.tables,
      records: evidence.recordsByRequest,
      redaction,
    });
    downloadText(
      `${slug(title)}${redaction.withholdGenotypes ? '-redacted' : ''}.repro.json`,
      `${JSON.stringify(snapshot, null, 2)}\n`,
      'application/json',
    );
    setExportOpen(false);
  };

  const exportMethods = () => {
    if (refuseStaleExport()) return;
    const title = activeTab?.title ?? 'pedigree';
    const snapshot = buildSnapshot({
      title,
      config,
      persons,
      report,
      dataset: genomics.dataset,
      evidence: evidence.requests,
      dosages: evidence.tables,
      records: evidence.recordsByRequest,
    });
    downloadText(`${slug(title)}.methods.txt`, `${methodsText(snapshot)}\n`, 'text/plain');
    setExportOpen(false);
  };

  const exportSvgFile = () => {
    if (!svgRef.current) return;
    exportSvg(svgRef.current, slug(activeTab?.title ?? 'pedigree'));
    setExportOpen(false);
  };

  const exportPngFile = async () => {
    if (!svgRef.current) return;
    try {
      // No setExportOpen here: runExport already closed the menu for this
      // click, and closing again after the async render would shut a menu the
      // user reopened in the meantime.
      await exportPng(svgRef.current, slug(activeTab?.title ?? 'pedigree'));
    } catch (error) {
      setNotice({
        text: error instanceof Error ? error.message : 'PNG export failed.',
        kind: 'error',
      });
    }
  };

  const exportPedFile = () => {
    const blockers = pedigreeExportBlockers(persons);
    if (blockers.length) {
      setNotice({ text: blockers.join(' '), kind: 'error' });
      setExportOpen(false);
      return;
    }
    const losses = pedRoundTripLosses(persons, config, couples);
    if (losses.length) {
      // The table is still written - it is the format the user asked for - so
      // this is not an error. An error notice would stay on screen beside a
      // successful download, presenting success and failure as one state.
      setNotice({
        text: `PED table exported. ${losses.join(' ')} The JSON export keeps everything.`,
        kind: 'ok',
      });
    }
    exportPed(persons, `FAM-${slug(activeTab?.title ?? 'pedigree').toUpperCase()}`);
    setExportOpen(false);
  };

  /** Run an export command and return focus to the trigger the menu unmounted. */
  const runExport = (action: () => void) => {
    try {
      action();
    } finally {
      // A refused export (stale report) leaves the menu open, and focus on the
      // trigger outside it would make Escape - handled by the menu - unable to
      // close it. Close first, then restore focus.
      setExportOpen(false);
      exportTriggerRef.current?.focus();
    }
  };

  // --- Modal behaviour ------------------------------------------------------
  // A dialog takes focus, keeps it, and stops the page scrolling behind it.
  /**
   * Which shell dialog is open, by identity, or null.
   *
   * The modal effect is keyed on this rather than on a boolean: a palette
   * command can close the palette and open another dialog in the same event,
   * and a boolean never changes across that commit - so the effect would not
   * re-run and the new dialog's first control would never take focus.
   */
  const openModal =
    pendingAction
      ? 'save-prompt'
      : renameTarget
        ? 'rename'
        : linkTarget
          ? 'link'
          : quickAddOpen
            ? 'quick-add'
            : paletteOpen
              ? 'palette'
              : shortcutsOpen
                ? 'shortcuts'
                : notebookOpen && activeTab
                  ? 'notebook'
                  : importOpen
                    ? 'import'
                    : null;
  const modalOpen = openModal !== null;
  useEffect(() => {
    const onFocus = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        !target.closest(
          '.modal-backdrop, .notebook, .family-modal, .gx-dialog, .info-panel',
        )
      ) {
        lastOutsideFocus.current = target;
      }
    };
    document.addEventListener('focusin', onFocus);
    return () => document.removeEventListener('focusin', onFocus);
  }, []);

  useEffect(() => {
    if (!modalOpen) return;
    const previous = lastOutsideFocus.current;
    // A Rename opened from a library row's context menu: the tracked opener is
    // the portalled menu item, which unmounted as this dialog opened, so the
    // restore falls back to that row's open button (see `renameRestoreFamilyId`).
    // Snapshotted here, at open, and cleared in this cleanup: the row is
    // resolved at restore time (when the button still in the document is the
    // one to focus), but a later unrelated dialog must not inherit this
    // Rename's row as its fallback.
    const renameFamilyId = renameRestoreFamilyId.current;
    const renameFallback = () =>
      renameFamilyId
        ? document.querySelector<HTMLElement>(
            `.family-row${familySelector(renameFamilyId)} .family-open`,
          )
        : null;
    // The shared refcounted lock: workspace dialogs (evidence wizard,
    // dataset-library delete) hold it too, and an inline lock here restored
    // `scrollY === 0` under them when it cleared its styles on close, so
    // their later release jumped the page to a stale position.
    const unlock = lockBodyScroll();

    // A dialog that did not autofocus anything still owns the keyboard: put
    // focus on its first control rather than leaving it on the page behind.
    // The notebook is excluded: it traps its own focus (useDialogFocus), and
    // two traps would move focus twice at the wrap-around. Workspace
    // `.gx-dialog`s likewise own their traps - the evidence wizard hand-rolls
    // one, the dataset-library delete, the notebook and the import wizard use
    // useDialogFocus - so the shell only traps its own family-modal dialogs.
    const shellDialog = () =>
      document.querySelector<HTMLElement>('.family-modal[role="dialog"]');
    const opened = shellDialog();
    if (opened && !opened.contains(document.activeElement)) {
      opened
        .querySelector<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        )
        ?.focus();
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      // Focus stays inside the open dialog. The notebook traps its own.
      const dialog = shellDialog();
      if (!dialog) return;
      const focusable = [
        ...dialog.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])',
        ),
      ].filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!focusable.length) return;
      const first = at(focusable, 0);
      const last = at(focusable, focusable.length - 1);
      // Focus can start outside the dialog (the element that opened it may
      // have unmounted). Pull it back in instead of letting Tab walk the page.
      if (!dialog.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);

    // A backdrop click closes the dialog, but the browser's mousedown default
    // would then move focus to <body> *after* the close handler already
    // restored the opener: the backdrop path ended on the body while the
    // Escape path returned to the opener. Cancelling the default on the
    // backdrop itself keeps focus where it was, so the same cleanup restore
    // is the last word for both paths. Clicks inside the dialog are untouched.
    const onBackdropMouseDown = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.matches('.modal-backdrop')) {
        event.preventDefault();
      }
    };
    document.addEventListener('mousedown', onBackdropMouseDown, true);

    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onBackdropMouseDown, true);
      // Releases the shared lock: styles clear and the position restores
      // only when the last holder lets go (rAF included, against the
      // post-close page clamp). A workspace dialog still holding its own
      // lock keeps the page frozen at ITS captured position, untouched.
      unlock();
      // A bad stored family id must not abort cleanup (the body scroll lock
      // above has already been released, but focus restore should still run
      // and the fallback ref must not survive into an unrelated dialog). The
      // selector escaper handles control characters now; clear the ref before
      // the query and keep the restore itself guarded as a belt-and-braces.
      if (renameFamilyId) renameRestoreFamilyId.current = null;
      // The opener may have been removed while the dialog was open (the
      // Rename case above, or an import that swapped the workspace): fall
      // back to the element the dialog was opened from instead of leaving
      // focus on the body, where the next Tab restarts at the page top.
      try {
        pickRestoreTarget(previous, renameFallback())?.focus();
      } catch {
        // A selector or focus failure must not abort the rest of cleanup.
      }
    };
  }, [openModal]);

  // --- Keyboard and timers --------------------------------------------------
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = isTextEntryTarget(target);
      const modifier = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();

      // These two work from a text field too: the palette is where you go to
      // stop typing, and Ctrl+S should never open the browser's save dialog.
      // A workspace dialog (evidence wizard / dataset delete) is not shell
      // state, so its presence is read from the DOM: opening the palette
      // over it stacked a second modal (and a second scroll-lock) on top.
      const workspaceDialogOpen = Boolean(
        document.querySelector('.gx-dialog:not(.gx-wizard)[role="dialog"]'),
      );
      if (modifier && key === 'k') {
        event.preventDefault();
        // `modalOpen` already covers Quick add, the notebook, the import
        // wizard and every shell dialog.
        if (mayTogglePalette(modalOpen, paletteOpen, workspaceDialogOpen)) {
          if (!paletteOpen) {
            const active = document.activeElement;
            lastOutsideFocus.current =
              active instanceof HTMLElement && active !== document.body
                ? active
                : document.querySelector<HTMLElement>('.palette-trigger');
          }
          setPaletteOpen((open) => !open);
        }
        return;
      }
      if (modifier && key === 's') {
        event.preventDefault();
        // A dialog owns the keyboard: saving behind it runs unseen and its
        // toast is invisible under the modal (Ctrl+Z is blocked the same way).
        if (!modalOpen && !workspaceDialogOpen) saveActiveTab();
        return;
      }
      // Escape closes the topmost dialog, whatever field the key came from:
      // the shortcuts sheet promises "Esc — close a dialog or menu", and a
      // dialog owned by the shell must honour it even while a field inside
      // it holds focus. (The command palette and the genomic import wizard
      // close on Escape themselves and stop propagation; if either is open
      // and this handler still sees the key, their close is the fallthrough
      // below. The notebook traps its own focus with Escape.)
      if (event.key === 'Escape') {
        if (pendingAction) {
          // Cancel means the pending action does not run, exactly as the
          // Cancel button and the backdrop click do.
          setPendingAction(null);
          setSavePromptError(null);
          return;
        }
        if (renameTarget) {
          setRenameTarget(null);
          setRenameError('');
          return;
        }
        if (linkTarget) {
          cancelLink();
          return;
        }
        if (quickAddOpen) {
          setQuickAddOpen(false);
          return;
        }
        if (paletteOpen) {
          setPaletteOpen(false);
          return;
        }
        if (shortcutsOpen) {
          setShortcutsOpen(false);
          return;
        }
        if (importOpen) {
          // The wizard owns Escape while it is mounted: its close guards a
          // busy import and confirms a discard, and its focus hook stops the
          // key before it reaches this handler. Only while the lazy chunk is
          // still loading (no dialog in the DOM yet) is there nothing else to
          // close it, so only then does the shell.
          if (!document.querySelector('.gx-dialog.gx-wizard[role="dialog"]')) {
            setImportOpen(false);
          }
          return;
        }
        if (!typing) {
          setLinking(false);
          setLinkSource(null);
          setZoomMode(false);
        }
        return;
      }
      if (typing) return;

      // A dialog owns the keyboard while it is open. (Escape is handled
      // above; the palette and the import wizard have their own keys.)
      if (
        pendingAction ||
        renameTarget ||
        linkTarget ||
        importOpen ||
        paletteOpen ||
        shortcutsOpen ||
        workspaceDialogOpen
      ) {
        return;
      }
      if (event.key === '?') {
        event.preventDefault();
        setShortcutsOpen(true);
        return;
      }
      if (event.altKey && ['1', '2', '3'].includes(event.key)) {
        event.preventDefault();
        setWorkspace(
          event.key === '1' ? 'Pedigree' : event.key === '2' ? 'Genomics' : 'Inheritance',
        );
        return;
      }
      if (!modifier) return;
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      } else if (key === 'y') {
        event.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  useEffect(() => {
    // An error is not transient: it waits for the user to dismiss it. Only a
    // confirmation times out.
    if (!notice) return;
    const lifetime = noticeLifetime(notice.kind);
    if (lifetime === null) return;
    const timer = window.setTimeout(() => setNotice(null), lifetime);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Warn before leaving with unsaved edits. The open tabs are kept in this
  // browser, but a tab that was never saved would be lost on a reload.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  useEffect(() => {
    setTargetPartnerId(null);
  }, [selectedId]);

  // Chart-local ids kept outside history can outlive the people they name:
  // undo, redo or a preset load replaces the cast without touching them. Drop
  // the ones that vanished, or a link dialog would lock the page with nothing
  // to show, and the partner select would hold a person who no longer exists.
  useEffect(() => {
    const ids = new Set(persons.map((p) => p.id));
    if (linkSource && !ids.has(linkSource)) setLinkSource(null);
    if (linkTarget && (!ids.has(linkTarget.a) || !ids.has(linkTarget.b))) setLinkTarget(null);
    if (
      targetPartnerId &&
      selectedId &&
      !partnerIds(persons, couples, selectedId).includes(targetPartnerId)
    ) {
      setTargetPartnerId(null);
    }
  }, [persons, couples, selectedId, linkSource, linkTarget, targetPartnerId]);

  // Arrow keys, Home/End, Escape and Tab come from the shared menu hook; this
  // effect only keeps the click-outside close.
  useMenuKeyboard({
    open: exportOpen,
    onClose: () => setExportOpen(false),
    menuRef: exportMenuRef,
    triggerRef: exportTriggerRef,
  });

  useEffect(() => {
    if (!exportOpen) return;
    const close = () => setExportOpen(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [exportOpen]);

  // The SVG is painted from JS, so it re-reads the tokens when the scheme
  // changes; the browser chrome's colour follows the paper in use.
  useEffect(() => {
    syncThemeColor();
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => syncThemeColor();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, [theme]);

  const changeTheme = (next: ThemePreference) => {
    applyTheme(next);
    setTheme(next);
    syncThemeColor();
  };

  const warnings = [...new Set(report.warnings)].filter(
    // Before a chart exists the engine's prompt only repeats the empty-state
    // copy in solver jargon; the engine still returns it, the banner stays
    // quiet. This also covers the moment a preset replaces an empty chart,
    // when the previous (empty) report is still the one in state.
    (warning) => !warning.startsWith('Add at least two'),
  );
  const activePreset = activeTab?.presetId
    ? PRESETS.find((p) => p.id === activeTab.presetId) ?? null
    : null;
  const linkPeople = linkTarget
    ? {
        a: persons.find((p) => p.id === linkTarget.a) ?? null,
        b: persons.find((p) => p.id === linkTarget.b) ?? null,
      }
    : null;
  const linkConflict =
    linkPeople?.a && linkPeople.b
      ? partnerSexConflict(linkPeople.a, linkPeople.b)
      : null;

  // Everything the app can do, for the palette. Rebuilt each render because
  // the labels reflect the current state ("Cancel link mode").
  const rememberCommand = (id: string) => {
    setRecentCommandIds((current) =>
      [id, ...current.filter((item) => item !== id)].slice(0, 6),
    );
  };
  const paletteCommandsBase: PaletteCommand[] = [
    { id: 'new-person', group: 'Chart', label: 'Add a person', run: addPerson },
    { id: 'quick-add', group: 'Chart', label: 'Quick add a family as text', run: () => setQuickAddOpen(true) },
    { id: 'new-chart', group: 'Chart', label: 'New chart', run: () => newTab(emptyChartState(), 'Untitled chart') },
    {
      id: 'open-file',
      group: 'Chart',
      label: 'Open a chart file (JSON or PED)…',
      run: () => fileRef.current?.click(),
    },
    { id: 'save', group: 'Chart', label: 'Save to charts', hint: 'Ctrl+S', run: saveActiveTab },
    { id: 'link', group: 'Chart', label: linking ? 'Cancel link mode' : 'Link people', run: toggleLinkMode },
    { id: 'layout', group: 'Chart', label: 'Reset to the automatic layout', run: () => commitChart({ overrides: {} }, { key: 'layout' }) },
    { id: 'undo', group: 'Chart', label: 'Undo', hint: 'Ctrl+Z', run: undo },
    { id: 'redo', group: 'Chart', label: 'Redo', hint: 'Ctrl+Y', run: redo },
    { id: 'ws-pedigree', group: 'View', label: 'Show the Pedigree workspace', hint: 'Alt+1', run: () => setWorkspace('Pedigree') },
    { id: 'ws-genomics', group: 'View', label: 'Show the Genomics workspace', hint: 'Alt+2', run: () => setWorkspace('Genomics') },
    { id: 'ws-inheritance', group: 'View', label: 'Show the Inheritance workspace', hint: 'Alt+3', run: () => setWorkspace('Inheritance') },
    { id: 'zoom-mode', group: 'View', label: zoomMode ? 'Leave zoom mode' : 'Zoom to a point', run: () => setZoomMode((value) => !value) },
    { id: 'shortcuts', group: 'View', label: 'Keys and gestures', hint: '?', run: () => setShortcutsOpen(true) },
    { id: 'export-svg', group: 'Export', label: 'SVG diagram', run: exportSvgFile },
    { id: 'export-png', group: 'Export', label: 'PNG image', run: () => void exportPngFile() },
    { id: 'export-json', group: 'Export', label: 'Pedigree JSON', run: exportJson },
    { id: 'export-methods', group: 'Export', label: 'Methods paragraph', run: exportMethods },
    { id: 'export-repro', group: 'Export', label: 'Reproducibility bundle', run: () => exportRepro({ pseudonymiseLabels: false, withholdGenotypes: false }) },
    { id: 'export-repro-redacted', group: 'Export', label: 'Redacted bundle', run: () => exportRepro({ pseudonymiseLabels: true, withholdGenotypes: true }) },
    { id: 'export-ped', group: 'Export', label: 'PED table', run: exportPedFile },
    ...PRESETS.map((preset) => ({
      id: `preset-${preset.id}`,
      group: 'Teaching case',
      label: preset.name,
      run: () => openPreset(preset),
    })),
    ...families.map((family) => ({
      id: `family-${family.id}`,
      group: 'Saved chart',
      label: family.name,
      run: () => openSavedFamily(family),
    })),
    ...persons.map((person) => ({
      id: `person-${person.id}`,
      group: 'Person',
      label: `Go to ${person.label}`,
      run: () => {
        setWorkspace('Pedigree');
        if (activeTabId) patchTab(activeTabId, { selectedId: person.id });
      },
    })),
  ];
  // Recently used commands lead, so the palette gets faster with use. Running
  // a command from the palette is what records it; a keyboard shortcut is not
  // a visit to the list.
  const recentCommands = recentCommandIds
    .map((id) => paletteCommandsBase.find((command) => command.id === id))
    .filter((command): command is PaletteCommand => Boolean(command));
  const paletteCommands: PaletteCommand[] = [
    ...recentCommands,
    ...paletteCommandsBase.filter((command) => !recentCommandIds.includes(command.id)),
  ].map((command) => ({
    ...command,
    run: () => {
      rememberCommand(command.id);
      command.run();
    },
  }));

  return (
    <div className="app">
      <a className="skip-link" href={`#ws-panel-${workspace}`}>
        Skip to chart
      </a>
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <Logo />
          </span>
          <span className="brand-text">
            {/* The app shell has no other document title, so this is the h1. */}
            <h1 className="brand-name">GenPed</h1>
            <span>Pedigree workbench</span>
          </span>
        </div>

        <div className="topbar-center">
          <PresetPicker
            activePresetId={activeTab?.presetId ?? null}
            onOpen={openPreset}
          />
        </div>

        <div className="topbar-actions">
          <button
            type="button"
            className="palette-trigger"
            onClick={() => setPaletteOpen(true)}
            title="Search commands and people (Ctrl+K)"
            aria-haspopup="dialog"
          >
            <IconSearch />
            <span>Commands</span>
          </button>
          <ThemeMenu preference={theme} onChange={changeTheme} />
          <div className="export-wrap">
            <button
              type="button"
              className="text-button with-icon"
              id="export-trigger"
              ref={exportTriggerRef}
              aria-expanded={exportOpen}
              aria-haspopup="menu"
              onClick={(event) => {
                event.stopPropagation();
                setExportOpen((open) => !open);
              }}
            >
              <IconDownload />
              Export
            </button>
            {exportOpen && (
              <div
                ref={exportMenuRef}
                className="export-menu"
                role="menu"
                aria-labelledby="export-trigger"
                onClick={(event) => event.stopPropagation()}
              >
                <button type="button" role="menuitem" onClick={() => runExport(exportSvgFile)}>
                  SVG diagram
                  <span>vector, publication-clean</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(() => void exportPngFile())}>
                  PNG image
                  <span>2× raster</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(exportJson)}>
                  Pedigree JSON
                  <span>schema v1, round-trips</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(exportMethods)}>
                  Methods paragraph
                  <span>the assumptions, in prose</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(() => exportRepro({ pseudonymiseLabels: false, withholdGenotypes: false }))}>
                  Reproducibility bundle
                  <span>config, models, evidence</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(() => exportRepro({ pseudonymiseLabels: true, withholdGenotypes: true }))}>
                  Redacted bundle
                  <span>no labels, no calls</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(exportPedFile)}>
                  PED table
                  <span>6-column · twins not carried</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() =>
                    runExport(() => {
                      setExportOpen(false);
                      window.print();
                    })
                  }
                >
                  Print / Save as PDF
                  <span>paper layout, analysis included</span>
                </button>
              </div>
            )}
          </div>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json,.ped,.txt"
            className="visually-hidden"
            aria-hidden
            tabIndex={-1}
            onChange={(event) => {
              void onImport(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
        </div>
      </header>

      <div className={`shell ${workspace === 'Pedigree' ? '' : 'is-wide'}`}>
        <LibraryRail
          families={families}
          activeFamilyId={activeTab?.familyId ?? null}
          unreadable={familyUnreadable}
          onOpen={openSavedFamily}
          onRename={(family) => {
            // Record the row this Rename belongs to before focus moves into
            // the dialog: the shell restore falls back to this row's open
            // button when the tracked opener (the context-menu item that
            // launched it) is already unmounted. See `renameRestoreFamilyId`.
            renameRestoreFamilyId.current = family.id;
            setRenameTarget(family);
            setRenameName(family.name);
            setRenameError('');
          }}
          onDelete={deleteFamily}
          onTogglePin={togglePin}
        />
        {/*
          The page's one main landmark. The workspaces below keep their
          tabpanel role, but as sections: an explicit role on <main> replaces
          the implicit landmark, which left the app with nested tabpanels and
          no main at all.
        */}
        <main className="main-column">
          <div className="main-column-banners">
          {unreadableStoreText && (
            <div className="banner storage-notice" role="alert">
              <IconAlert />
              <div>
                <p>{unreadableStoreText}</p>
              </div>
              <button
                type="button"
                className="text-button"
                onClick={resetUnreadableStores}
              >
                {familyUnreadable
                  ? tabsUnreadable
                    ? 'Reset library and tabs'
                    : 'Reset library'
                  : 'Reset tabs'}
              </button>
            </div>
          )}
          {storageNotice === 'shown' && (
            <div className="banner storage-notice" role="alert">
              <IconAlert />
              <div>
                <p>
                  Changes made now may not survive a reload: this browser could not
                  store them. Free up space or allow site data, then keep this tab open.
                </p>
              </div>
              <button
                type="button"
                className="text-button"
                onClick={() => setStorageNotice('dismissed')}
              >
                Dismiss
              </button>
            </div>
          )}
          </div>
          <WorkspaceNav
            active={workspace}
            onChange={setWorkspace}
            genomicsAvailable={genomics.dataset !== null}
          />
          <TabStrip
            tabs={tabs}
            activeTabId={activeTabId}
            onSelect={selectTab}
            onClose={closeTab}
            onNew={() => newTab(emptyChartState(), 'Untitled chart')}
            onMoveTab={(id, toIndex) => {
              const current = tabsRef.current;
              const from = current.findIndex((tab) => tab.id === id);
              if (from < 0) return;
              const nextTabs = [...current];
              const moved = at(nextTabs.splice(from, 1), 0);
              const target = Math.max(0, Math.min(nextTabs.length, toIndex));
              nextTabs.splice(target, 0, moved);
              tabsRef.current = nextTabs;
              setTabs(nextTabs);
            }}
          />

          <div
            className="workspace-host"
            {...(activeTabId
              ? {
                  id: `panel-${activeTabId}`,
                  role: 'tabpanel',
                  'aria-labelledby': `tab-${activeTabId}`,
                }
              : {})}
          >
          <section
            className="workspace"
            hidden={workspace !== 'Pedigree'}
            id="ws-panel-Pedigree"
            role="tabpanel"
            aria-labelledby="ws-tab-Pedigree"
            tabIndex={-1}
          >
          <div className="chart-head">
            <div className="chart-owner-row">
              <span className="chart-owner">{activePreset?.tag ?? 'CUSTOM'}</span>
              {/* The case's own sentence, on the owner line: the head stays two
                  rows tall and the drawing keeps the height. */}
              <span className="case-index">
                {activePreset ? 'Teaching case' : 'Your chart'}
              </span>
              <span
                className="case-blurb"
                title={
                  activePreset?.blurb ??
                  'Draw a family, mark phenotypes, and compare six Mendelian models side by side.'
                }
              >
                {activePreset?.blurb ??
                  'Draw a family, mark phenotypes, and compare six Mendelian models side by side.'}
              </span>
              <button
                type="button"
                className={`notes-chip ${activeTab?.notes ? 'has-notes' : ''}`}
                onClick={() => activeTab && setNotebookOpen(true)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  if (activeTab) setNotebookOpen(true);
                }}
                disabled={!activeTab}
                aria-haspopup="dialog"
                title={
                  activeTab?.notes
                    ? 'Open this chart’s notes (right-click also opens them)'
                    : 'Write notes for this chart'
                }
              >
                Notes
              </button>
              <span className={`autosave-note ${dirty || storageFailed ? 'is-dirty' : ''}`}>
                {storageFailed
                  ? 'Not stored: this browser refused the save'
                  : dirty || !activeTab?.familyId
                    ? 'Draft kept in this browser'
                    : familyUnreadable
                      ? 'Saved charts unreadable'
                      : 'Saved to charts'}
              </span>
              <WorkspaceInfo kind="pedigree" />
            </div>

            <div className="chart-name-row">
              {titleEditing ? (
                <span className="chart-name-edit">
                <input
                  ref={titleInputRef}
                  id="chart-name"
                  className="chart-name-input"
                  value={titleDraft}
                  placeholder="Untitled chart"
                  maxLength={120}
                  aria-label="Chart name"
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      titleFocusReturn.current = true;
                      commitTitleEdit();
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      titleFocusReturn.current = true;
                      cancelTitleEdit();
                    }
                  }}
                  onBlur={commitTitleEdit}
                />
                <button
                  type="button"
                  className="small-button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    titleFocusReturn.current = true;
                    commitTitleEdit();
                  }}
                >
                  Done
                </button>
                <button
                  type="button"
                  className="small-button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    titleFocusReturn.current = true;
                    cancelTitleEdit();
                  }}
                >
                  Cancel
                </button>
                </span>
              ) : (
                <button
                  ref={chartNameRef}
                  type="button"
                  className="chart-name-scroll"
                  title="Click to rename this chart"
                  aria-label={`Chart name: ${activeTab?.title || 'Untitled chart'}. Click to rename.`}
                  onClick={beginTitleEdit}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    beginTitleEdit();
                  }}
                  onDoubleClick={beginTitleEdit}
                  onKeyDown={(event) => {
                    if (event.key === 'F2') {
                      event.preventDefault();
                      beginTitleEdit();
                    }
                  }}
                >
                  <span className="chart-name-text">
                    {activeTab?.title || 'Untitled chart'}
                  </span>
                  <IconPencil className="chart-name-pencil" width={16} height={16} />
                </button>
              )}
              <div className="case-actions">
                <button type="button" className="small-button" onClick={addPerson}>
                  <IconPlus /> Person
                </button>
                <button
                  type="button"
                  className="small-button"
                  onClick={() => setQuickAddOpen(true)}
                  title="Type a whole family, one person per line"
                >
                  Quick add
                </button>
                <button
                  type="button"
                  className={`small-button ${linking ? 'is-active' : ''}`}
                  aria-pressed={linking}
                  onClick={toggleLinkMode}
                  title="Click two people to connect them as partners"
                >
                  <IconLink />{' '}
                  {linking ? 'Cancel link mode' : 'Link people'}
                </button>
                <button
                  type="button"
                  className="small-button"
                  onClick={() => {
                    // Nothing to reset: pushing an identical snapshot made
                    // Ctrl+Z look broken.
                    if (Object.keys(overrides).length === 0) return;
                    commitChart({ overrides: {} }, { key: 'layout' });
                  }}
                  title="Return every node to the computed layout"
                >
                  <IconReset /> Auto layout
                </button>
              </div>
              <button
                type="button"
                className={`small-button save-button ${dirty ? 'is-dirty' : ''}`}
                onClick={saveActiveTab}
                disabled={!activeTab || (!dirty && Boolean(activeTab.familyId))}
                title={
                  activeTab?.familyId
                    ? dirty
                      ? 'Save these changes to charts'
                      : 'Already saved to charts'
                    : 'Save this chart to charts'
                }
              >
                Save to charts
              </button>
            </div>
          </div>

          {/* One slot for everything that sits between the chart head and
              the canvas: the verdict strip, the stale and link banners, and
              the report's warnings — all in flow, so no banner ever covers
              another's text or buttons, and each wraps to the height it
              needs at any width. (They used to overlay absolutely; the
              warnings gate below is what keeps preset loads shift-free.) */}
          <div className="banner-slot">
          {reportIsStale && (
            <div className="stale-banner" role="alert">
              <IconAlert />
              <p>
                {solveDeadline
                  ? 'The background analysis ran past its 20 second deadline. Large pedigrees with consanguinity loops can be slow; the analysis is capped at 1,000 people. Retrying runs it again.'
                  : report.modes.length > 0
                    ? 'The last analysis could not be updated. These results are from an earlier version of this chart.'
                    : 'The analysis failed, so there is no result for this chart yet.'}
              </p>
              <button type="button" className="small-button" onClick={retrySolve}>
                {solveDeadline ? 'Retry analysis' : 'Retry'}
              </button>
            </div>
          )}

          {/* The verdict line's slot is reserved even on an empty chart, so
              loading a preset paints the same-height strip instead of moving
              the canvas below it. The placeholder is hidden and empty: it has
              no text for the empty-state assertions to mistake for a verdict. */}
          <div
            className={`verdict-strip ${persons.length < 2 ? 'is-placeholder' : ''}`}
            {...(persons.length >= 2
              ? {
                  role: 'status',
                  'aria-live': 'polite',
                  'aria-label': 'Mode summary',
                  'aria-busy': isComputing,
                }
              : { 'aria-hidden': true })}
          >
            {persons.length >= 2 && (
              <>
              {/* One line of plain counts, separated by dots: they read as
                  text, not as three buttons. A zero carries no meaning, so it
                  stays grey; only a count above zero earns its colour. */}
              <p className="verdict-counts">
                <span className={`summary-chip ${leadCount > 0 && compatible === leadCount ? 'is-lead' : ''}`}>
                  <span className="chip-count">{isComputing ? '…' : compatible}</span> compatible
                </span>
                <span className="verdict-sep" aria-hidden>
                  ·
                </span>
                <span className={`summary-chip ${ruledOut > 0 ? 'chip-bad' : ''}`}>
                  <span className="chip-count">{isComputing ? '…' : ruledOut}</span> ruled out
                </span>
                <span className="verdict-sep" aria-hidden>
                  ·
                </span>
                <span className={`summary-chip ${conditional > 0 ? 'chip-warn' : ''}`}>
                  <span className="chip-count">{isComputing ? '…' : conditional}</span> conditional
                </span>
                {tooComplex > 0 && (
                  <>
                    <span className="verdict-sep" aria-hidden>
                      ·
                    </span>
                    <span className="summary-chip chip-warn">
                      <span className="chip-count">{isComputing ? '…' : tooComplex}</span> too complex
                    </span>
                  </>
                )}
              </p>
              {reportIsStale && (
                <span
                  className="summary-chip chip-warn"
                  title="The last analysis could not be updated"
                >
                  stale
                </span>
              )}
              <span className="verdict-tail">
                <span className="verdict-mode">
                  {isComputing ? (
                    <>
                      Processing probability ·{' '}
                      <strong>{MODES.find((m) => m.id === focusedMode)?.name}</strong>…
                    </>
                  ) : (
                    <>
                      Showing <strong>{MODES.find((m) => m.id === focusedMode)?.name}</strong>
                    </>
                  )}
                </span>
                {isComputing && (
                  <button type="button" className="text-button verdict-cancel" onClick={cancelSolve}>
                    Cancel
                  </button>
                )}
              </span>
              </>
            )}
          </div>

          {linking && (
            <div className="link-banner" role="status">
              <IconLink />
              <p>
                {linkSource
                  ? `${persons.find((p) => p.id === linkSource)?.label ?? 'First person'} selected. Click a second person, or add a child of one parent.`
                  : 'Link mode: click the first person, then the second, and choose how they are related.'}
              </p>
              {linkSource && (
                <button
                  type="button"
                  className="small-button"
                  onClick={() => {
                    addChildOfSingleParent(linkSource);
                    cancelLink();
                  }}
                >
                  Child of {persons.find((p) => p.id === linkSource)?.label ?? 'this person'}
                </button>
              )}
              <button type="button" className="text-button" onClick={cancelLink}>
                Cancel link mode
              </button>
            </div>
          )}

          {/* A warning is only shown once a report for this chart exists: on a
              tab switch or a preset load the previous chart's warnings are not
              this chart's to show, and the stale sentence would flash for a
              frame before the new solve lands. */}
          {warnings.length > 0 && reportState.tabId === activeTabId && (
            <div className="banner" role="status">
              <IconAlert />
              <div>
                {warnings.map((warning) => (
                  <p key={warning}>{warning}</p>
                ))}
              </div>
            </div>
          )}

          {displayedEngine === 'typescript' && (
            <div className="banner banner-muted" role="status">
              <IconAlert />
              <div>
                <p>
                  The compiled solver could not be loaded, so the TypeScript reference engine is
                  answering instead. The results are identical — the two engines are checked
                  against each other on every build.
                </p>
              </div>
            </div>
          )}
          </div>

          <div className="canvas-frame">
            <PedigreeCanvas
              key={activeTabId ?? 'none'}
              persons={persons}
              positions={positions}
              selectedId={selectedId}
              evidenceRoles={(() => {
                // Null prototype: a person id like `__proto__` is data, not a key.
                const roles: Record<string, string> = Object.create(null);
                if (selected) roles[selected.id] = 'prediction target';
                if (selected?.mother_id) roles[selected.mother_id] = 'inheritance contributor';
                if (selected?.father_id) roles[selected.father_id] = 'inheritance contributor';
                for (const person of persons) {
                  if (person.mother_id === selected?.id || person.father_id === selected?.id) {
                    roles[person.id] =
                      person.affected === null
                        ? 'phenotype not recorded'
                        : person.affected
                          ? 'affected phenotype evidence'
                          : 'unaffected supporting evidence';
                  }
                }
                for (const id of conflictIds) if (roles[id]) roles[id] += ' · conflicting';
                return roles;
              })()}
              conflictIds={conflictIds}
              showConflicts={Boolean(
                focusedReport && modeStatusOf(focusedReport) !== 'Compatible',
              )}
              onSelect={handleCanvasSelect}
              onMove={(id, x, y) =>
                commitChart(
                  { overrides: { ...overrides, [id]: { x, y } } },
                  { key: `move:${id}` },
                )
              }
              sheet={sheet}
              extraCouples={extraCouples}
              svgRef={svgRef}
              zoomMode={zoomMode}
              onZoomModeChange={setZoomMode}
              markerOverlay={genomics.overlay}
            />
            {persons.length === 0 && (
              <div className="canvas-empty">
                <div className="empty-state canvas-empty-inner">
                  <h2>This chart is empty</h2>
                  <p>
                    Start from a teaching case, or build a family yourself. The chart stays in
                    this browser while it is open; Save to charts adds it to your saved charts.
                  </p>
                  <div className="canvas-empty-actions">
                    <button
                      type="button"
                      className="primary-button"
                      onClick={() => {
                        const starter = at(PRESETS, 0);
                        openPreset(starter);
                      }}
                    >
                      Load the starter trio
                    </button>
                    <button type="button" className="small-button" onClick={addPerson}>
                      <IconPlus /> Add the first person
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* One line. The rest of the gesture list lives in the chart's
                aria-label, where it does not compete with the drawing. */}
            {persons.length > 0 && !canvasHintHidden && (
              <div className="canvas-hint">
                Drag a node to reposition · scroll to zoom
                <button
                  type="button"
                  className="canvas-hint-dismiss"
                  aria-label="Dismiss chart hint"
                  title="Dismiss"
                  onClick={() => setCanvasHintHidden(true)}
                >
                  <IconX />
                </button>
              </div>
            )}
          </div>

          {genomics.overlay && (
            <div className="gx-overlay-bar">
              <span className="gx-overlay-title">
                Genotype overlay · <strong>{genomics.overlay.markerId}</strong>
              </span>
              <GenomicLegend>
                <span className="gx-legend-item gx-status-Absent">
                  <span className="gx-code" aria-hidden>
                    –
                  </span>
                  no record
                </span>
              </GenomicLegend>
              <button type="button" className="small-button" onClick={genomics.clearOverlay}>
                Clear overlay
              </button>
            </div>
          )}

          <div className="chart-footer">
            {/* The key is always in the DOM: on an empty chart it is an
                invisible placeholder, so loading a preset does not grow the
                footer and shrink the canvas under it. */}
            <PedigreeKey placeholder={persons.length === 0} />
            <div className="chart-zoom">
              <button
                type="button"
                className={`small-button ${zoomMode ? 'is-active' : ''}`}
                onClick={() => setZoomMode((v) => !v)}
                aria-pressed={zoomMode}
                title={zoomMode ? 'Exit zoom mode' : 'Enter zoom mode'}
              >
                <IconSearch />{' '}
                {zoomMode ? 'Exit zoom' : 'Zoom'}
              </button>
              {/* The sheet is finite, so more room is a deliberate act: each
                  press adds a whole row or column, and undo takes it back. */}
              <div className="grow-controls" role="group" aria-label="Chart size">
                <button
                  type="button"
                  className="grow-btn"
                  onClick={() => growChartSheet('left')}
                  aria-label="Add a column on the left"
                  title="Add a column on the left"
                >
                  <IconChevronLeft />
                </button>
                <button
                  type="button"
                  className="grow-btn"
                  onClick={() => growChartSheet('right')}
                  aria-label="Add a column on the right"
                  title="Add a column on the right"
                >
                  <IconChevronRight />
                </button>
                <button
                  type="button"
                  className="grow-btn"
                  onClick={() => growChartSheet('up')}
                  aria-label="Add a row above"
                  title="Add a row above"
                >
                  <IconChevronUp />
                </button>
                <button
                  type="button"
                  className="grow-btn"
                  onClick={() => growChartSheet('down')}
                  aria-label="Add a row below"
                  title="Add a row below"
                >
                  <IconChevronDown />
                </button>
              </div>
            </div>
          </div>

          </section>

          <section
            className="workspace gx-main"
            hidden={workspace !== 'Genomics'}
            id="ws-panel-Genomics"
            role="tabpanel"
            aria-labelledby="ws-tab-Genomics"
            tabIndex={-1}
          >
            {activeTab && visitedWorkspaces.has('Genomics') && (
              <Suspense fallback={null}>
                <GenomeWorkspace
                  api={genomics}
                  persons={persons}
                  onOpenImport={() => setImportOpen(true)}
                  chartTitles={chartTitlesByWorkbench(tabs, families)}
                  liveScopes={heldWorkbenches(tabs, families)}
                />
              </Suspense>
            )}
            {!activeTab && (
              <p className="panel-note">
                Open or create a chart to use the genomic workbench. A dataset belongs to a
                chart, so there is nothing to import or attach without one.
              </p>
            )}
          </section>

          <section
            className="workspace gx-main"
            hidden={workspace !== 'Inheritance'}
            id="ws-panel-Inheritance"
            role="tabpanel"
            aria-labelledby="ws-tab-Inheritance"
            tabIndex={-1}
          >
            {visitedWorkspaces.has('Inheritance') && (
              <Suspense fallback={null}>
                <InheritanceWorkspace
              api={genomics}
              persons={persons}
              report={report}
              focusedMode={focusedMode}
              selectedId={selectedId}
              onSelect={(id) => activeTabId && patchTab(activeTabId, { selectedId: id })}
              onOpenImport={() => setImportOpen(true)}
              evidence={evidence.requests}
              dosage={dosageByMarker}
              weighByQuality={weighByQuality}
              onWeighByQuality={setWeighByQuality}
              onEvidence={setDeclaredMarkers}
                onFocusMode={(mode) => activeTabId && patchTab(activeTabId, { focusedMode: mode })}
              />
            </Suspense>
            )}
          </section>
          </div>
        </main>

        <div className="inspector-column">
          <Inspector
            selected={selected}
            persons={persons}
            couples={couples}
            report={report}
            reportMatchesSelection={reportMatchesSelection}
            reportStale={reportIsStale}
            focusedMode={focusedMode}
            config={config}
            markerEvidence={evidence.records}
            targetPartnerId={targetPartnerId}
            onTargetPartnerChange={setTargetPartnerId}
            onFocusMode={(mode) => activeTabId && patchTab(activeTabId, { focusedMode: mode })}
            onConfigChange={(patch) =>
              commitChart(
                { config: { ...config, ...patch } },
                { key: configHistoryKey(patch) },
              )
            }
            onResetConfig={() => {
              const preset = activeTab?.presetId
                ? PRESETS.find((p) => p.id === activeTab.presetId)
                : undefined;
              commitChart({ config: { ...(preset?.config ?? DEFAULT_PRESET.config) } });
            }}
            onSelect={(id) => activeTabId && patchTab(activeTabId, { selectedId: id })}
            onUpdate={updatePerson}
            onDelete={deletePerson}
            onAddPartner={addPartner}
            onAddChild={addChild}
            onLinkPartner={linkPartner}
            onUnlinkPartner={unlinkPartner}
            onLinkTwin={linkTwin}
            onUnlinkTwin={unlinkTwin}
            genomicSlot={
              // The Inspector column is display:none in the wide genomic
              // workspaces; do not keep its hidden GenomicPanel mounted and
              // querying markers in the background there.
              workspace === 'Pedigree' && selected ? (
                <GenomicPanel
                  api={genomics}
                  person={selected}
                  onOpenImport={() => setImportOpen(true)}
                />
              ) : null
            }
          />
          {/* The case note sits at the foot of the analysis column instead of
              under the drawing: at 1440x900 it used to start below the fold,
              where nobody read it, and it was the last 47px the chart needed.
              It starts collapsed so it does not permanently take 120px of the
              340px rail; its summary carries the label and the footer counts,
              and opening it shows the expectation plus the full case blurb. */}
          <details className="case-note inspector-case-note">
            <summary className="case-note-summary">
              <span className="note-label">{activePreset ? 'Case note' : 'Chart note'}</span>
              <span className="note-meta">
                {persons.length === 0
                  ? 'empty chart · schema v1'
                  : `${persons.length} people · ${report.modes.length} models · schema v1`}
              </span>
            </summary>
            <p>
              {activePreset?.expectation ??
                'Your chart is kept in this browser while it is open. Choose Save to charts to keep it in the library.'}
            </p>
            {activePreset && <p className="case-note-blurb">{activePreset.blurb}</p>}
          </details>
        </div>
      </div>

      {importOpen && (
        // A visible fallback: the shell locks the page for this dialog while
        // the lazy chunk loads, so `null` would freeze the body behind
        // nothing, with no Escape path (the wizard is not mounted yet).
        <Suspense
          fallback={
            <div className="modal-backdrop" role="status">
              <p>Loading the import wizard…</p>
            </div>
          }
        >
          <GenomicImport api={genomics} open={importOpen} onClose={() => setImportOpen(false)} />
        </Suspense>
      )}

      <CommandPalette
        open={paletteOpen}
        commands={paletteCommands}
        onClose={() => setPaletteOpen(false)}
      />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      <QuickAdd
        open={quickAddOpen}
        persons={persons}
        onClose={() => setQuickAddOpen(false)}
        onAdd={(result: QuickAddResult) => {
          // FINAL-FIX-IMPORT 1: the quick-add cap, before committing anyone.
          // A pasted block past the cap would save a chart the storage
          // readers then refuse to load, so the whole batch is refused here
          // (the single gate; see `quickAddPersonRefusal`).
          const tooMany = quickAddPersonRefusal(persons.length, result.persons.length);
          if (tooMany) {
            setNotice({ text: tooMany, kind: 'error' });
            return;
          }
          const last = result.persons[result.persons.length - 1];
          if (!activeTab) {
            // The last tab can be closed. Adding a family then has to open a
            // fresh chart instead of committing into nowhere and still
            // reporting the people as added.
            newTab(
              { ...emptyChartState(), persons: result.persons, selectedId: last?.id ?? null },
              'Untitled chart',
            );
          } else {
            commitChart({
              persons: [...persons, ...result.persons],
              selectedId: last?.id ?? selectedId,
            });
          }
          setQuickAddOpen(false);
          const added = `${result.persons.length} ${result.persons.length === 1 ? 'person' : 'people'} added.`;
          setNotice({
            text: result.warnings.length
              ? `${added} ${result.warnings.length} warning${result.warnings.length === 1 ? '' : 's'}: ${result.warnings[0]}`
              : added,
            kind: result.warnings.length ? 'error' : 'ok',
          });
        }}
      />

      <footer className="app-footer">
        <p>
          <strong>Educational use only.</strong> GenPed models Mendelian and Bayesian inheritance
          under the assumptions you set. It is not a clinical device and must not guide diagnosis,
          treatment, or reproductive decisions.
        </p>
        {/* Which engine solved this run belongs next to the version, because it
            changes the numbers a reader is about to trust. */}
        <p className="footer-meta">
          v0.1.0 · no telemetry ·{' '}
          {displayedEngine === 'wasm'
            ? 'Wasm solver'
            : displayedEngine === 'typescript'
              ? 'TypeScript engine'
              : 'loading solver'}
        </p>
      </footer>

      {notebookOpen && Boolean(activeTab) && (
        // Visible while the lazy editor loads: the shell has already locked
        // the page for this dialog.
        <Suspense
          fallback={
            <div className="modal-backdrop" role="status">
              <p>Loading the notebook…</p>
            </div>
          }
        >
          <Notebook
            open={notebookOpen && Boolean(activeTab)}
            chartId={activeTab?.id ?? ''}
            chartTitle={activeTab?.title ?? ''}
            html={activeTab?.notes ?? ''}
            onChange={(html) => commitChart({ notes: sanitiseNoteHtml(html) }, { key: 'notes' })}
            onClose={() => {
              // FINAL-FIX-STORAGE 3: closing the notebook ends the `notes`
              // session (two separated note edits = two undo steps). The
              // `.notebook` focusout branch covers blur-out; this covers a
              // close with focus still in the editor (×/Escape).
              endSessions((sessions) => endHistorySessionKey(sessions, 'notes'));
              setNotebookOpen(false);
            }}
            // The pagehide flush commits the note, then persists the tabs
            // synchronously: the debounced tab write would lose it to a frozen tab.
            onFlush={persistTabsNow}
            storageError={notebookStorageError(persistFailures)}
            onUndo={undo}
            onRedo={redo}
            canUndo={Boolean(history?.past.length)}
            canRedo={Boolean(history?.future.length)}
          />
        </Suspense>
      )}

      {linkPeople?.a && linkPeople.b && linkTarget && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) cancelLink();
          }}
        >
          <div
            className="family-modal link-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="link-modal-title"
          >
            <h2 id="link-modal-title">How are these two related?</h2>
            <p>
              {linkPeople.a.label} and {linkPeople.b.label} are both on the chart. Choose how
              they are related, or add a child of one parent.
            </p>
            <div className="link-choices">
              <button
                type="button"
                className="link-choice"
                onClick={() => {
                  linkPartner(linkPeople.a!.id, linkPeople.b!.id);
                  cancelLink();
                }}
              >
                <strong>Partners</strong>
                <span>Draw a partner line between them.</span>
              </button>
              <button
                type="button"
                className="link-choice"
                disabled={Boolean(linkConflict)}
                title={linkConflict ?? undefined}
                onClick={() => {
                  addChildOfCouple(linkPeople.a!.id, linkPeople.b!.id);
                  cancelLink();
                }}
              >
                <strong>Their child</strong>
                <span>
                  {linkConflict ??
                    'Add a child whose two parents are both on the chart.'}
                </span>
              </button>
            </div>
            <div className="link-single">
              <span>Child of one parent — the other parent is unknown</span>
              <div className="link-single-actions">
                <button
                  type="button"
                  className="small-button"
                  onClick={() => {
                    addChildOfSingleParent(linkPeople.a!.id);
                    cancelLink();
                  }}
                >
                  Child of {linkPeople.a.label}
                </button>
                <button
                  type="button"
                  className="small-button"
                  onClick={() => {
                    addChildOfSingleParent(linkPeople.b!.id);
                    cancelLink();
                  }}
                >
                  Child of {linkPeople.b.label}
                </button>
              </div>
            </div>
            <div className="modal-actions">
              <button type="button" className="text-button" onClick={cancelLink}>
                Cancel link mode
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingAction && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setPendingAction(null);
              setSavePromptError(null);
            }
          }}
        >
          <div
            className="family-modal save-prompt"
            role="dialog"
            aria-modal="true"
            aria-labelledby="save-prompt-title"
          >
            <h2 id="save-prompt-title">Save your changes?</h2>
            <p>
              This chart has edits that exist only in this browser. Save them to your
              charts before you {pendingAction.label.charAt(0).toLowerCase() + pendingAction.label.slice(1)}?
            </p>
            {savePromptError && (
              <p className="form-error" id="save-prompt-error" role="alert">
                {savePromptError}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="small-button"
                onClick={() => {
                  setPendingAction(null);
                  setSavePromptError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="small-button danger"
                onClick={() => {
                  const action = pendingAction;
                  setPendingAction(null);
                  setSavePromptError(null);
                  action.run();
                }}
              >
                {savePromptError ? 'Discard anyway' : 'Discard'}
              </button>
              <button
                type="button"
                className="primary-button"
                aria-describedby={savePromptError ? 'save-prompt-error' : undefined}
                onClick={() => {
                  const action = pendingAction;
                  const tab = tabs.find((item) => item.id === action.tabId);
                  const result = tab ? saveTabAsFamily(tab) : null;
                  const step = afterSaveAttempt(
                    result ? result.kind === 'saved' : true,
                    result?.kind === 'refused' ? result.refusal : 'storage',
                  );
                  setSavePromptError(step.error);
                  if (step.keepOpen) return;
                  setPendingAction(null);
                  // The saved family is passed along: the holder check must
                  // see the library entry this click just created, before its
                  // state update renders.
                  if (step.runAction) action.run(result?.kind === 'saved' ? result.family : null);
                }}
              >
                Save to charts
              </button>
            </div>
          </div>
        </div>
      )}

      {renameTarget && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setRenameTarget(null);
          }}
        >
          <form
            className="family-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="rename-title"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              const name = renameName.trim();
              if (!name) {
                setRenameError('Give the chart a name.');
                return;
              }
              // The dialog closes only once the rename is stored; on a
              // refused write it stays open with the typed name kept, so
              // the user can free space and retry instead of retyping.
              if (!renameFamily(renameTarget, name)) return;
              setRenameTarget(null);
              setRenameError('');
            }}
          >
            <h2 id="rename-title">Rename chart</h2>
            <p>
              The name appears in the tab strip and in the list of saved charts on the left.
            </p>
            <label className="field">
              <span>Chart name</span>
              <input
                autoFocus={!isCoarsePointer()}
                value={renameName}
                maxLength={120}
                onChange={(event) => {
                  setRenameName(event.target.value);
                  if (renameError) setRenameError('');
                }}
                aria-invalid={Boolean(renameError)}
                aria-describedby={renameError ? 'rename-error' : undefined}
              />
            </label>
            {renameError && (
              <p className="form-error" id="rename-error" role="alert">
                {renameError}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="small-button"
                onClick={() => setRenameTarget(null)}
              >
                Cancel
              </button>
              <button type="submit" className="primary-button">
                Rename
              </button>
            </div>
          </form>
        </div>
      )}

      <div
        className={`toast ${notice ? 'is-visible' : ''} ${
          notice?.kind === 'error' ? 'is-error' : ''
        }`}
        role={notice?.kind === 'error' ? 'alert' : 'status'}
        aria-live={notice?.kind === 'error' ? 'assertive' : 'polite'}
      >
        {notice?.text}
        {notice?.kind === 'error' && (
          <button type="button" className="text-button" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        )}
      </div>
    </div>
  );
}
