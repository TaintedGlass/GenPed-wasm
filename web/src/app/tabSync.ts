import { chartSignature, isTabDirty, type FamilyTab } from '../utils/tabs';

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
