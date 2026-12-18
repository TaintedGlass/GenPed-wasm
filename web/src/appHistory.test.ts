import { describe, expect, it } from 'vitest';
import type { Person } from './types/genetics';
import { pickRestoreTarget } from './utils/dialogFocus';
import { emptyChartState, mergeTabsFromStorage, tabsToWrite, type FamilyTab } from './utils/tabs';
import {
  activeTabAfterMerge,
  attrSelector,
  clearEndedSessionWindows,
  coalesce,
  configHistoryKey,
  detachedAfterFamilyDelete,
  endHistorySessionKey,
  endMoveSessions,
  familySelector,
  importedPersonRefusal,
  importedChartFingerprint,
  isTextEntryTarget,
  keyupEndsMoveSession,
  MAX_IMPORTED_PERSONS,
  mayTogglePalette,
  nextSyncedTabIds,
  notebookFocusOutEndsNotesSession,
  openTabHistories,
  personPatchChanges,
  quickAddPersonRefusal,
  sameImportedContent,
  shouldArmMergeSuppression,
  storeReadProtected,
  tabsMergeWriteBackSuppressed,
  tabsWriteEndsSuppression,
} from './App';

/**
 * The App shell's pure helpers, tested without a React renderer: the import
 * dedup fingerprint and the person-count refusal (F8, person-cap), plus the
 * history coalescing keys (history-coalescing polish). The shell itself is
 * exercised by the Chrome checks, per the vite config.
 */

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
    generation: 0,
    ...patch,
  };
}

describe('import dedup by content, not by title alone (F8)', () => {
  it('treats the same title with different content as a different file', () => {
    const first = [person('A'), person('B')];
    const differentCast = [person('A'), person('B'), person('C')];
    const sameCountDifferentAffect = [person('A', { affected: true }), person('B')];
    expect(sameImportedContent(first, [], differentCast, [])).toBe(false);
    expect(sameImportedContent(first, [], sameCountDifferentAffect, [])).toBe(false);
  });

  it('ignores person order and couple order for the same cast', () => {
    const persons = [person('A'), person('B'), person('C', { mother_id: 'A', father_id: 'B' })];
    const shuffled = [persons[2], persons[0], persons[1]];
    expect(sameImportedContent(persons, ['A|B'], shuffled, ['B|A'])).toBe(true);
  });

  it('distinguishes an id relabelling from the same people', () => {
    const persons = [person('A'), person('B')];
    const relabelled = [person('X', { label: 'A' }), person('Y', { label: 'B' })];
    expect(sameImportedContent(persons, [], relabelled, [])).toBe(false);
  });

  it('gives equal fingerprints to the same content and different ones otherwise', () => {
    const persons = [person('A'), person('B')];
    expect(importedChartFingerprint(persons, [])).toBe(importedChartFingerprint([...persons], []));
    expect(importedChartFingerprint(persons, [])).not.toBe(
      importedChartFingerprint([person('A')], []),
    );
  });

  it('treats absent optional fields and nulls as the same content', () => {
    const bare: Person = {
      id: 'A',
      label: 'A',
      sex: 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
    };
    const explicit: Person = {
      ...bare,
      mother_id: null,
      father_id: null,
      generation: null,
      twin_id: null,
      twin_zygosity: null,
    };
    expect(sameImportedContent([bare], [], [explicit], [])).toBe(true);
  });
});

describe('the person-count refusal (person cap)', () => {
  it('allows a chart at the cap and refuses one beyond it', () => {
    expect(importedPersonRefusal('big.ped', MAX_IMPORTED_PERSONS)).toBeNull();
    const refusal = importedPersonRefusal('big.ped', MAX_IMPORTED_PERSONS + 1);
    expect(refusal).toMatch(/1,000/);
    expect(refusal).toContain('big.ped');
  });

  it('states how many people the file holds', () => {
    expect(importedPersonRefusal('x.json', 2_500)).toContain('2,500 people');
  });
});

describe('the quick-add person cap (FINAL-FIX-IMPORT 1)', () => {
  it('refuses a paste that would take the chart past the cap, committing none of it', () => {
    const existing = MAX_IMPORTED_PERSONS - 2;
    // At the cap: no refusal. One or more past it: the whole batch refused,
    // so the chart keeps its previous people and still loads on reload.
    expect(quickAddPersonRefusal(existing, 2)).toBeNull();
    const refusal = quickAddPersonRefusal(existing, 3);
    expect(refusal).toContain('Quick add');
    expect(refusal).toContain('1,001 people');
    expect(refusal).toMatch(/1,000/);
  });

  it('states the would-be chart size, not just the paste size', () => {
    const refusal = quickAddPersonRefusal(900, 300);
    expect(refusal).toContain('1,200 people');
    expect(quickAddPersonRefusal(900, 100)).toBeNull();
    // A paste onto an empty chart over the cap is refused too.
    expect(quickAddPersonRefusal(0, MAX_IMPORTED_PERSONS + 1)).not.toBeNull();
  });
});

describe('attrSelector escapes a stored id before it enters a selector (FINAL-FIX-IMPORT 3)', () => {
  // Vitest runs in Node, where `window.CSS.escape` does not exist: the
  // helper's fallback escaping is what these expectations pin. A stubbed
  // `CSS.escape` (below) proves the native path is preferred when present.
  it('leaves a normal id unchanged', () => {
    expect(attrSelector('data-family', 'fam-123')).toBe('[data-family="fam-123"]');
    expect(familySelector('fam-123')).toBe('[data-family="fam-123"]');
  });

  it('escapes a double quote, so the attribute value cannot be broken out of', () => {
    expect(attrSelector('data-family', 'a"b')).toBe('[data-family="a\\"b"]');
    expect(familySelector('a"b')).toBe('[data-family="a\\"b"]');
  });

  it('escapes brackets and backslashes', () => {
    expect(attrSelector('data-family', 'a]b')).toBe('[data-family="a\\]b"]');
    expect(attrSelector('data-family', 'a[b')).toBe('[data-family="a\\[b"]');
    expect(attrSelector('data-family', 'a\\b')).toBe('[data-family="a\\\\b"]');
    expect(attrSelector('data-family', 'x"]y')).toBe('[data-family="x\\"\\]y"]');
  });

  it('escapes control characters that would make a CSS bad-string token', () => {
    // A newline, carriage return or form feed in a quoted string is a CSS
    // bad-string token: querySelector throws a SyntaxError in engines
    // without CSS.escape. NUL is replaced before tokenisation. Hex escapes
    // with their trailing space keep the value inside one string token.
    expect(attrSelector('data-family', 'a\nb')).toBe('[data-family="a\\a b"]');
    expect(attrSelector('data-family', 'a\rb')).toBe('[data-family="a\\d b"]');
    expect(attrSelector('data-family', 'a\fb')).toBe('[data-family="a\\c b"]');
    expect(attrSelector('data-family', 'a\u0000b')).toBe('[data-family="a\\0 b"]');
    expect(familySelector('a\tb')).toBe('[data-family="a\\9 b"]');
  });

  it('keeps the rest of the attribute selector intact around the escaped value', () => {
    expect(attrSelector('data-family', 'a"b')).toMatch(/^\[data-family="/);
    expect(attrSelector('data-family', 'a"b')).toMatch(/"\]$/);
  });

  it('prefers CSS.escape when the browser provides it, and falls back without it', () => {
    const g = globalThis as { CSS?: { escape?: (value: string) => string } };
    const previous = g.CSS;
    try {
      // No CSS global (Node, old engines): manual escaping.
      delete g.CSS;
      expect(attrSelector('data-family', 'a"b')).toBe('[data-family="a\\"b"]');
      // A CSS.escape stub: used verbatim, so the spelling is the engine's.
      g.CSS = { escape: (value: string) => value.replace(/"/g, '\\22') };
      expect(attrSelector('data-family', 'a"b')).toBe('[data-family="a\\22b"]');
      expect(familySelector('a"b')).toBe('[data-family="a\\22b"]');
    } finally {
      if (previous === undefined) delete g.CSS;
      else g.CSS = previous;
    }
  });
});

describe('coalescing keys (history coalescing polish)', () => {
  it('keys each config control by the fields it changes', () => {
    expect(configHistoryKey({ penetrance: 0.5 })).toBe('config:penetrance');
    expect(configHistoryKey({ founder_inbreeding: null })).toBe('config:founder_inbreeding');
    expect(configHistoryKey({ penetrance: 0.5, phenocopy_rate: 0.01 })).toBe(
      'config:penetrance,phenocopy_rate',
    );
    expect(configHistoryKey({})).toBe('config');
  });

  it('keeps a gesture session together however long the pause, and ends with it', () => {
    // One pull of a slider: the session began at the first move (stamp 0),
    // and a later move in the same session still coalesces however long the
    // pointer paused -- the wall clock is gone. `coalesce` signature:
    // (lastKey, lastAt, key, now, sessionAt?).
    expect(coalesce('config:penetrance', 10, 'config:penetrance', 60_000, 0)).toBe(true);
    // The slider changes identity while its session key lives on: no merge.
    expect(coalesce('config:penetrance', 10, 'config:phenocopy_rate', 70, 60)).toBe(false);
    // No session in force: the <700ms sliding window still rules.
    expect(coalesce('config:penetrance', 100, 'config:penetrance', 300)).toBe(true);
    expect(coalesce('config:penetrance', 100, 'config:penetrance', 900)).toBe(false);
    expect(coalesce('config:penetrance', undefined, 'config:penetrance', 300)).toBe(false);
  });
});

describe('gesture sessions end at the gesture boundary (FIX-C 1)', () => {
  it('ends a move session at pointerup, so a later drag of the same person is a new step', () => {
    const sessions = new Map([
      ['tab-a', { key: 'move:n1', at: 100 }],
      ['tab-b', { key: 'move:n2', at: 200 }],
    ]);
    const kept = endMoveSessions(sessions);
    expect(kept.has('tab-a')).toBe(false);
    expect(kept.has('tab-b')).toBe(false);
    // The caller's map is not mutated: the copy is what the guard keeps.
    expect(sessions.has('tab-a')).toBe(true);
    // Coalescing after the end: the old session is gone, so the 700ms window
    // alone decides -- a drag an hour later cannot merge into the old one.
    expect(coalesce('move:n1', 100, 'move:n1', 3_600_000, kept.get('tab-a')?.at)).toBe(false);
    // Inside the next drag the first move opens a fresh session and merges.
    expect(coalesce('move:n1', 3_600_000, 'move:n1', 3_600_100, 3_600_000)).toBe(true);
  });

  it('leaves non-move sessions alone on pointerup', () => {
    const sessions = new Map([
      ['tab-a', { key: 'config:penetrance', at: 100 }],
      ['tab-b', { key: 'move:n2', at: 200 }],
    ]);
    const kept = endMoveSessions(sessions);
    expect(kept.get('tab-a')).toEqual({ key: 'config:penetrance', at: 100 });
    expect(kept.has('tab-b')).toBe(false);
  });

  it('ends only the session of the key that blurred, so a typing session survives a slider change', () => {
    const sessions = new Map([
      ['tab-a', { key: 'title', at: 100 }],
      ['tab-b', { key: 'config:penetrance', at: 200 }],
    ]);
    const kept = endHistorySessionKey(sessions, 'title');
    expect(kept.has('tab-a')).toBe(false);
    expect(kept.get('tab-b')).toEqual({ key: 'config:penetrance', at: 200 });
    // A key nobody holds is a no-op (the input is still the same map).
    expect(endHistorySessionKey(sessions, 'notes')).toBe(sessions);
  });
});

describe('an ended gesture closes its coalescing window (FIX-C 1)', () => {
  it('clears the merge fields of a tab whose session ended, and only that tab', () => {
    const histories = new Map([
      ['tab-a', { lastKey: 'move:n1', lastAt: 100, sessionAt: 50, present: 1 }],
      ['tab-b', { lastKey: 'move:n2', lastAt: 200, sessionAt: 150, present: 2 }],
    ]);
    const before = new Map([['tab-a', { key: 'move:n1', at: 50 }]]);
    const after = new Map<string, { key: string; at: number }>();
    const next = clearEndedSessionWindows(histories, before, after);
    expect(next.get('tab-a')).toEqual({
      lastKey: undefined,
      lastAt: undefined,
      sessionAt: undefined,
      present: 1,
    });
    // A tab outside the ended session keeps its entry untouched, and the
    // input map is not mutated: a running gesture's window must survive.
    expect(next.get('tab-b')).toBe(histories.get('tab-b'));
    expect(histories.get('tab-a')?.lastKey).toBe('move:n1');
    // No session ended: the same map comes back, so the caller can skip a
    // state write.
    expect(clearEndedSessionWindows(histories, before, before)).toBe(histories);
  });

  it('feeds endMoveSessions: the next drag of the same person is a new step', () => {
    const sessions = new Map([['tab-a', { key: 'move:n1', at: 100 }]]);
    const histories = new Map([['tab-a', { lastKey: 'move:n1', lastAt: 100 }]]);
    const kept = endMoveSessions(sessions);
    const next = clearEndedSessionWindows(histories, sessions, kept);
    // The 700ms fallback would have merged a drag 300ms later; the cleared
    // window makes it a fresh undo step.
    expect(next.get('tab-a')?.lastKey).toBeUndefined();
    expect(
      coalesce(next.get('tab-a')?.lastKey, next.get('tab-a')?.lastAt, 'move:n1', 400),
    ).toBe(false);
  });
});

describe('the keyboard typing guard does not swallow keys from a slider', () => {
  // Minimal element stand-ins: the guard only reads `closest` and `type`.
  const input = (type: string) =>
    ({ closest: (scope: string) => (scope === 'input' ? { type } : null) }) as unknown as HTMLElement;
  const field = (selector: string) =>
    ({
      closest: (scope: string) =>
        scope
          .split(',')
          .map((part) => part.trim())
          .includes(selector)
          ? {}
          : null,
    }) as unknown as HTMLElement;

  it('treats real text controls as typing', () => {
    expect(isTextEntryTarget(input('text'))).toBe(true);
    expect(isTextEntryTarget(input('number'))).toBe(true);
    expect(isTextEntryTarget(field('textarea'))).toBe(true);
    expect(isTextEntryTarget(field('select'))).toBe(true);
    expect(isTextEntryTarget(field('[contenteditable="true"]'))).toBe(true);
  });

  it('does not treat a slider or a checkbox as text entry', () => {
    // A range input has no native undo; calling it typing swallowed Ctrl+Z
    // right after a slider pull.
    expect(isTextEntryTarget(input('range'))).toBe(false);
    expect(isTextEntryTarget(input('checkbox'))).toBe(false);
    expect(isTextEntryTarget(input('radio'))).toBe(false);
    expect(isTextEntryTarget(input('button'))).toBe(false);
    expect(isTextEntryTarget(null)).toBe(false);
  });
});

describe('the synced tab set follows storage, not the merged strip', () => {
  const tab = (id: string, patch: Partial<FamilyTab> = {}): FamilyTab => ({
    ...emptyChartState(),
    id,
    workbenchId: `wb-${id}`,
    declaredMarkers: [],
    weighByQuality: false,
    familyId: null,
    title: id,
    presetId: null,
    sheet: null,
    baseline: { ...emptyChartState(), title: id },
    ...patch,
  });
  const draft = (id: string) => tab(id, { persons: [person(id)] });

  it('does not mark a clean tab opened since the last write as synced', () => {
    const opened = tab('new-tab');
    const persisted = [tab('saved')];
    const synced = nextSyncedTabIds(
      [...persisted, opened],
      new Set(['saved']),
      new Set(['saved']),
    );
    expect([...synced]).toEqual(['saved']);
    // Its absence from storage is not a remote close: the next merge keeps it.
    expect(mergeTabsFromStorage([...persisted, opened], persisted, synced)).toHaveLength(2);
    // The old merged-strip refresh marked it synced, and the next merge read
    // that as "closed elsewhere" and dropped it (history pruned with it).
    expect(
      mergeTabsFromStorage([...persisted, opened], persisted, new Set(['saved', 'new-tab'])),
    ).toHaveLength(1);
  });

  it('does not mark a never-persisted dirty draft as synced, so it is written', () => {
    const draftTab = draft('draft');
    const persisted = [tab('saved')];
    const synced = nextSyncedTabIds(
      [...persisted, draftTab],
      new Set(['saved']),
      new Set(['saved']),
    );
    expect([...synced]).toEqual(['saved']);
    expect(tabsToWrite([...persisted, draftTab], persisted, synced)).toContain(draftTab);
    // The old merged-strip refresh made tabsToWrite hold it back forever.
    expect(
      tabsToWrite([...persisted, draftTab], persisted, new Set(['saved', 'draft'])),
    ).not.toContain(draftTab);
  });

  it('keeps a synced dirty draft that storage no longer holds held back', () => {
    const held = draft('held');
    const persisted = [tab('saved')];
    const synced = nextSyncedTabIds(
      [...persisted, held],
      new Set(['saved']),
      new Set(['saved', 'held']),
    );
    expect([...synced]).toEqual(['saved', 'held']);
    expect(tabsToWrite([...persisted, held], persisted, synced)).not.toContain(held);
  });
});

describe('a storage merge is not written back over the close that caused it (FIX-C 2)', () => {
  it('suppresses the write while storage still holds the value the merge read', () => {
    const mergedFrom = '"closed-elsewhere"';
    // Nothing intervened since the merge: writing the merged strip back
    // would resurrect the tab window A closed (the dirty survivor rides
    // along), so the write is skipped.
    expect(tabsMergeWriteBackSuppressed(mergedFrom, mergedFrom, 'merge')).toBe(true);
    // Window A has written again since: storage no longer matches the merge
    // base, so this window may persist its strip (never A-only tabs).
    expect(tabsMergeWriteBackSuppressed(mergedFrom, '"newer"', 'merge')).toBe(false);
    // Storage is unreadable now (null): writing is not suppressed by the
    // merge flag (the persist path's own unreadable guard governs).
    expect(tabsMergeWriteBackSuppressed(mergedFrom, null, 'merge')).toBe(false);
  });

  it('stops suppressing once a local edit intervenes', () => {
    expect(tabsMergeWriteBackSuppressed('"v1"', '"v1"', 'local')).toBe(false);
    expect(tabsMergeWriteBackSuppressed('"v1"', '"v1"', 'merge')).toBe(true);
    expect(tabsMergeWriteBackSuppressed('"v1"', '"v1"', 'merge', true)).toBe(false);
  });
});

describe('an identity merge still arms write-back suppression (FINAL-FIX-STORAGE 1)', () => {
  const baseTab = (): FamilyTab => ({
    ...emptyChartState(),
    id: 'tab-a',
    workbenchId: 'wb-a',
    declaredMarkers: [],
    weighByQuality: false,
    familyId: 'fam-1',
    title: 'Chart',
    presetId: null,
    sheet: null,
    baseline: { ...emptyChartState(), title: 'Chart' },
  });

  it('arms suppression when the incoming raw differs from the local serialized signature', () => {
    const localRaw = JSON.stringify([baseTab()]);
    const incomingRaw = '[]'; // Another window closed the tab (clean here).
    expect(shouldArmMergeSuppression(incomingRaw, localRaw)).toBe(true);
    expect(shouldArmMergeSuppression(localRaw, localRaw)).toBe(false);
    expect(shouldArmMergeSuppression(null, localRaw)).toBe(false);
    expect(shouldArmMergeSuppression(incomingRaw, null)).toBe(true);
  });

  it('keeps suppression armed through the identity-merge dirty survivor and an ephemeral patch', () => {
    // Window B holds tab-a dirty; window A closes it clean. The merge returns
    // `local` itself (dirty survivor), so without arming the next persist
    // would write the survivor back over A's deliberate close.
    const dirty = { ...baseTab(), persons: [person('A')] };
    const local = [dirty];
    const localRaw = JSON.stringify(local);
    const incomingRaw = '[]';
    expect(mergeTabsFromStorage(local, [])).toBe(local); // Identity merge.
    const arm = shouldArmMergeSuppression(incomingRaw, localRaw);
    expect(arm).toBe(true);
    // An ephemeral selectedId patch after the merge must not disarm it: the
    // classifier already covers this; pin the arm -> patch -> suppressed chain.
    const patched = [{ ...dirty, selectedId: 'A' }];
    expect(tabsWriteEndsSuppression(local, patched)).toBe(false);
    expect(tabsMergeWriteBackSuppressed(incomingRaw, incomingRaw, arm ? 'merge' : null)).toBe(true);
    expect(tabsMergeWriteBackSuppressed(incomingRaw, incomingRaw, arm ? 'merge' : null, tabsWriteEndsSuppression(local, patched))).toBe(true);
  });
});

describe('a notebook blur ends the notes session (FINAL-FIX-STORAGE 3)', () => {
  // Minimal element stand-ins: the classifier only reads `closest`.
  const targetIn = (selector: string) =>
    ({ closest: (scope: string) => (scope === selector ? {} : null) }) as unknown as HTMLElement;

  it('ends the notes session on a focusout from within the notebook editor', () => {
    expect(notebookFocusOutEndsNotesSession(targetIn('.notebook'))).toBe(true);
    expect(notebookFocusOutEndsNotesSession(targetIn('.chart-head'))).toBe(false);
    expect(notebookFocusOutEndsNotesSession(null)).toBe(false);
    expect(notebookFocusOutEndsNotesSession(undefined)).toBe(false);
  });

  it('makes two separated note edits two undo steps', () => {
    // Acceptance: edit notes, leave the notebook (session ends), edit again —
    // the second edit cannot coalesce into the first step, however soon.
    const sessions = new Map([['tab-a', { key: 'notes', at: 100 }]]);
    // While the session lives, a much later edit still coalesces into it.
    expect(coalesce('notes', 100, 'notes', 5_000, sessions.get('tab-a')?.at)).toBe(true);
    const kept = endHistorySessionKey(sessions, 'notes');
    expect(kept.has('tab-a')).toBe(false);
    // Once ended, the same later edit is a new step (outside the 700ms window).
    expect(coalesce('notes', 100, 'notes', 5_000, kept.get('tab-a')?.at)).toBe(false);
  });
});

describe('an over-cap stored chart is protected on every write path (cycle-2 fix 1)', () => {
  it('treats tooMany exactly like unreadable, without merging over the dropped entry', () => {
    // `ok` with `tooMany`: the read succeeded but an over-cap entry was
    // DROPPED. Merging this window's store against the readable store and
    // persisting would silently overwrite the protected over-cap chart, so
    // every write path must refuse exactly as it does for `unreadable`.
    expect(storeReadProtected({ status: 'ok', tooMany: true })).toBe(true);
    expect(storeReadProtected({ status: 'unreadable' })).toBe(true);
    expect(storeReadProtected({ status: 'ok', tooMany: false, dropped: false })).toBe(false);
    expect(storeReadProtected({ status: 'ok', tooMany: false, dropped: true })).toBe(true);
    expect(storeReadProtected({ status: 'absent' })).toBe(false);
  });
});

describe('adopting a storage merge does not count as a local edit (cycle-2 fix 2)', () => {
  it('falls back to a remaining tab only when the active tab was closed elsewhere', () => {
    // The active tab survived the merge (or there is none): no fallback, so
    // the merge handler never touches the active tab at all.
    expect(activeTabAfterMerge('tab-a', [{ id: 'tab-a' }, { id: 'tab-b' }])).toBe('tab-a');
    expect(activeTabAfterMerge(null, [{ id: 'tab-a' }])).toBeNull();
    // The active tab was closed elsewhere and the merge honoured it: fall
    // back to the first remaining tab (or null when none remain). The
    // fallback SET (the App's `setActiveTabAfterMerge`) adopts this id
    // without flipping `origin`/`localEdit`, so the suppression armed by
    // the merge handler survives and the merged strip is not written back
    // over the deliberate close (the dirty-survivor resurrection).
    expect(activeTabAfterMerge('tab-gone', [{ id: 'tab-a' }])).toBe('tab-a');
    expect(activeTabAfterMerge('tab-gone', [])).toBeNull();
  });
});

describe('only genuine local edits end merge write-back suppression (S3-1)', () => {
  const baseTab = (): FamilyTab => ({
    ...emptyChartState(),
    id: 'tab-a',
    workbenchId: 'wb-a',
    declaredMarkers: [],
    weighByQuality: false,
    familyId: 'fam-1',
    title: 'Chart',
    presetId: null,
    sheet: null,
    baseline: { ...emptyChartState(), title: 'Chart' },
  });

  it('classifies tab patches by whether they change stored chart content', () => {
    const tab = baseTab();
    // Genuine chart-content patches: undoable history material plus the tab's
    // saved identity, so each one ends the suppression and the next persist
    // writes this window's strip again.
    expect(tabsWriteEndsSuppression([tab], [{ ...tab, title: 'Renamed' }])).toBe(true);
    expect(tabsWriteEndsSuppression([tab], [{ ...tab, familyId: null }])).toBe(true);
    expect(tabsWriteEndsSuppression([tab], [{ ...tab, familyDeleted: true }])).toBe(true);
    expect(tabsWriteEndsSuppression([tab], [{ ...tab, baseline: { ...tab.baseline, title: 'X' } }])).toBe(
      true,
    );
    expect(tabsWriteEndsSuppression([tab], [{ ...tab, persons: [person('A')] }])).toBe(true);
    // A sheet change alone never votes: the sheet-only writer in the App is
    // the silent auto-fit (S3-1), and a deliberate paper-size grow arrives
    // through `commitChart`, which ends the suppression itself.
    expect(
      tabsWriteEndsSuppression([tab], [{ ...tab, sheet: { x: 0, y: 0, width: 10, height: 10 } }]),
    ).toBe(false);
  });

  it('keeps ephemeral patches from disarming an armed merge suppression', () => {
    const tab = baseTab();
    // Selection and focused mode are stored but are not edits (see
    // `chartSignature` in utils/tabs.ts): they must not flip the origin.
    expect(tabsWriteEndsSuppression([tab], [{ ...tab, selectedId: 'A' }])).toBe(false);
    expect(tabsWriteEndsSuppression([tab], [{ ...tab, focusedMode: 'Mitochondrial' }])).toBe(false);
    // A no-op patch (same content, new objects) disarms nothing either.
    expect(tabsWriteEndsSuppression([tab], [{ ...tab }])).toBe(false);
    expect(tabsWriteEndsSuppression([], [])).toBe(false);
  });

  it('treats a changed strip membership as a local tab operation', () => {
    const tab = baseTab();
    const other: FamilyTab = { ...baseTab(), id: 'tab-b' };
    expect(tabsWriteEndsSuppression([tab], [tab, other])).toBe(true);
    expect(tabsWriteEndsSuppression([tab, other], [other])).toBe(true);
  });

  it('never ends suppression for a reconcile that only adopts storage state', () => {
    // The family-reconcile path adopts a rename (title + baseline together,
    // on a clean tab) or detaches a deleted family (`familyId` cleared +
    // `familyDeleted` set). Both only mirror storage state — not a local
    // edit — so the reconcile caller passes `adopted: true` and the
    // classifier preserves whatever suppression is armed. When unsure the
    // safe direction wins: a missed persist self-heals on the next genuine
    // edit, a wrongful persist resurrects a closed tab.
    const tab = baseTab();
    const renamed: FamilyTab = {
      ...tab,
      title: 'New name',
      baseline: { ...tab.baseline, title: 'New name' },
    };
    expect(tabsWriteEndsSuppression([tab], [renamed], true)).toBe(false);
    const detached: FamilyTab = { ...tab, familyId: null, familyDeleted: true };
    expect(tabsWriteEndsSuppression([tab], [detached], true)).toBe(false);
    // The same shapes WITHOUT the adopted flag (a real rename/deleteFamily
    // click) are genuine local edits and do end it.
    expect(tabsWriteEndsSuppression([tab], [renamed])).toBe(true);
    expect(tabsWriteEndsSuppression([tab], [detached])).toBe(true);
  });
});

describe('a keyboard nudge session ends on the arrow keyup (cycle-2 fix 4)', () => {
  it('ends a move session for arrow keys and nothing else', () => {
    // Shift+Arrow nudges in the canvas push `move:<id>` sessions, but only
    // keydown ever fires for them while held: without a keyup end the
    // session lived for the tab's lifetime and merged every later nudge or
    // drag of that person into step one.
    expect(keyupEndsMoveSession('ArrowLeft')).toBe(true);
    expect(keyupEndsMoveSession('ArrowRight')).toBe(true);
    expect(keyupEndsMoveSession('ArrowUp')).toBe(true);
    expect(keyupEndsMoveSession('ArrowDown')).toBe(true);
    // Any other key's keyup (and the plain-arrow focus move's) must not end
    // a drag session a pointer gesture may still hold.
    expect(keyupEndsMoveSession('a')).toBe(false);
    expect(keyupEndsMoveSession('Shift')).toBe(false);
    expect(keyupEndsMoveSession('Enter')).toBe(false);
    // The one-argument form is unchanged: a keyup outside a text field
    // (the canvas case) still ends the session.
    expect(keyupEndsMoveSession('ArrowLeft', false)).toBe(true);
    expect(keyupEndsMoveSession('ArrowLeft', undefined)).toBe(true);
  });

  it('never ends a move session on an arrow keyup from a text field (S3-3)', () => {
    // Typing in an input/textarea/select/contenteditable and releasing an
    // arrow there must not split the step of a pointer drag still in
    // progress in the canvas — the same typing guard the global keydown
    // uses.
    expect(keyupEndsMoveSession('ArrowLeft', true)).toBe(false);
    expect(keyupEndsMoveSession('ArrowDown', true)).toBe(false);
    expect(keyupEndsMoveSession('a', true)).toBe(false);
  });

  it('keeps held-key repeats coalescing while ending the session at release', () => {
    const sessions = new Map([['tab-a', { key: 'move:n1', at: 100 }]]);
    // While the key is held, repeats under the live session still coalesce.
    expect(coalesce('move:n1', 100, 'move:n1', 3_600_000, sessions.get('tab-a')?.at)).toBe(true);
    // The keyup ends the session: an hour later the 700ms window alone
    // decides, so a later separate nudge (or a pointer drag of the same
    // person) opens its own step instead of merging into the nudge's.
    const kept = endMoveSessions(sessions);
    expect(kept.has('tab-a')).toBe(false);
    expect(coalesce('move:n1', 100, 'move:n1', 3_600_100, kept.get('tab-a')?.at)).toBe(false);
  });
});

describe('dialog focus restore falls back when the tracked opener unmounted', () => {
  // Minimal element stand-ins: the picker must only read `isConnected`.
  const el = (isConnected: boolean | undefined) => ({ isConnected }) as unknown as HTMLElement;

  it('prefers the tracked opener while it is still in the document', () => {
    const tracked = el(true);
    const fallback = el(true);
    expect(pickRestoreTarget(tracked, fallback)).toBe(tracked);
  });

  it('falls back when the tracked opener unmounted (portalled menu item, swapped workspace)', () => {
    // Rename via the row context menu: `lastOutsideFocus` holds the menu item,
    // which unmounts as the dialog opens. The row's open button is the fallback.
    const menuItem = el(false);
    const rowButton = el(true);
    expect(pickRestoreTarget(menuItem, rowButton)).toBe(rowButton);
    // A null tracked opener (dialog autofocused before any outside focus was
    // seen) takes the same fallback.
    expect(pickRestoreTarget(null, rowButton)).toBe(rowButton);
  });

  it('returns null when nothing in the chain is connected, so the caller leaves focus alone', () => {
    expect(pickRestoreTarget(el(false), el(false))).toBeNull();
    expect(pickRestoreTarget(null, null)).toBeNull();
    // An element reporting no connection state is disconnected for this picker.
    const fallback = el(true);
    expect(pickRestoreTarget(el(undefined), fallback)).toBe(fallback);
  });
});

describe('history and draft ownership after a remote close or delete', () => {
  it('forgets undo history for tabs a merge closed', () => {
    const histories = new Map([
      ['tab-a', 1],
      ['tab-b', 2],
    ]);
    expect(openTabHistories(histories, [{ id: 'tab-a' }])).toEqual(new Map([['tab-a', 1]]));
    // Nothing closed: the same map comes back, so the ref keeps its identity.
    expect(openTabHistories(histories, [{ id: 'tab-a' }, { id: 'tab-b' }])).toBe(histories);
  });

  it('marks a tab whose saved chart was deleted as a dirty draft', () => {
    const tab: FamilyTab = {
      ...emptyChartState(),
      id: 'tab-a',
      workbenchId: 'wb-a',
      declaredMarkers: [],
      weighByQuality: false,
      familyId: 'fam-1',
      title: 'Chart',
      presetId: null,
      sheet: null,
      baseline: { ...emptyChartState(), title: 'Chart' },
    };
    expect(detachedAfterFamilyDelete(tab, 'fam-1')).toMatchObject({
      familyId: null,
      familyDeleted: true,
    });
    // Another family's deletion leaves this tab bound.
    expect(detachedAfterFamilyDelete(tab, 'fam-2')).toBe(tab);
  });
});

describe('a no-op edit is not a history step', () => {
  it('ignores unchanged fields and undefined values', () => {
    const p: Person = person('A', { sex: 'Female', affected: true });
    expect(personPatchChanges(p, { sex: 'Female' })).toBe(false);
    expect(personPatchChanges(p, { affected: true, sex: 'Female' })).toBe(false);
    // undefined means "not part of this patch", not "set to undefined".
    expect(personPatchChanges(p, { mother_id: undefined })).toBe(false);
    expect(personPatchChanges(p, {})).toBe(false);
  });

  it('sees a real change, including to null', () => {
    const p: Person = person('A', { sex: 'Female', affected: true, mother_id: 'M' });
    expect(personPatchChanges(p, { sex: 'Male' })).toBe(true);
    expect(personPatchChanges(p, { affected: null })).toBe(true);
    expect(personPatchChanges(p, { mother_id: null })).toBe(true);
  });
});

describe('the palette owns no other dialog', () => {
  it('toggles itself but never opens over another modal', () => {
    expect(mayTogglePalette(false, false, false)).toBe(true);
    // The palette is itself a modal: Ctrl+K there closes it.
    expect(mayTogglePalette(true, true, false)).toBe(true);
    // Quick add, the notebook, the import wizard or a shell dialog is open.
    expect(mayTogglePalette(true, false, false)).toBe(false);
    // A workspace dialog read from the DOM.
    expect(mayTogglePalette(false, false, true)).toBe(false);
  });
});
