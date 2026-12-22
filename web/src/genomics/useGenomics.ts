/**
 * The one place genomic state lives.
 *
 * A filter change never touches the pedigree and never re-runs the solver: the
 * solver is keyed on people, couples and config, and nothing here writes those.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  EMPTY_FILTER,
  type GenomicFilter,
  type SortDir,
  type SortKey,
} from './filters';
import { applySampleMap, parseGenomicFile, type ParseOutcome, type ParsedImport } from './import';
import { readImportFile, type ImportFormat } from './formats';
import { applyMapping, suggestMapping } from './mapping';
import {
  openGenomicStore,
  runQuery,
  type GenomicStore,
  type LoadedGenomics,
  type QueryPage,
} from './store';
import { describeDiff, diffImports, signatureOf, type ImportDiff } from './importDiff';
import {
  EMPTY_STORAGE,
  formatBytes,
  type StorageEstimate,
} from './datasetActions';
import {
  callGenotype,
  type CallRow,
  type DatasetAttachment,
  type DatasetRecord,
  type IndividualGenomicSummary,
  type MarkerOverlay,
} from '../types/genomics';

export const PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 160;

/**
 * An empty summaries map, with a null prototype.
 *
 * A person id is arbitrary text from a saved chart, and on a plain `{}`
 * `summaries['__proto__']` reads back `Object.prototype` instead of
 * "no summary": `individualSummary('__proto__')` would hand the UI a
 * bogus summary object (F13). Every initial/reset state of the hook's
 * summaries goes through here so the empty map reads the same as a
 * loaded one (`summariseCalls` in store.ts is null-prototype too).
 */
export function emptySummaries(): Record<string, IndividualGenomicSummary> {
  return Object.create(null);
}

/** One person's summary, or null when there is none recorded (yet). */
export function summaryFor(
  summaries: Record<string, IndividualGenomicSummary>,
  individualId: string | null,
): IndividualGenomicSummary | null {
  return individualId ? (summaries[individualId] ?? null) : null;
}

/**
 * Whether a late read for `askedFor` may still write to the chart shown as
 * `current`.
 *
 * Chart-scoped genomic state (the attached dataset, its mapping, summaries and
 * genotypes) belongs to one workbench. A read that was in flight when the user
 * switched charts must not land on the new one; the store's library and quota
 * figures are shared and are refreshed either way.
 */
export function isCurrentScope(askedFor: string, current: string): boolean {
  return askedFor === current;
}

/** What a chart-scoped meta read needs, injectable so the guards are testable. */
export interface RefreshMetaDeps {
  /** The workbench this read was started for. */
  scope: string;
  /** The workbench the hook belongs to now. */
  currentScope: () => string;
  /**
   * Whether this read is still the newest one started for the scope.
   *
   * The scope guard alone cannot order two reads for the same chart: a slower
   * earlier read (Refresh, then a Remove that completes, then the first read)
   * would land last and resurrect the dataset the user just cleared. Omitted
   * by callers that have no generation to track.
   */
  latest?: () => boolean;
  load: () => Promise<LoadedGenomics>;
  genotypes: () => Promise<string[]>;
  /** Write the chart-scoped state. Only called while the scope still matches. */
  applyDataset: (loaded: LoadedGenomics) => void;
  applyGenotypes: (genotypes: string[]) => void;
  /** Refresh the library and storage figures, which belong to no chart. */
  refreshShared: () => Promise<void>;
}

/**
 * Re-read one chart's dataset, then refresh the shared library figures.
 *
 * A read can outlive the chart that asked for it (a released workbench, a slow
 * import, a tab switch in between). The chart-scoped writes are guarded by
 * `isCurrentScope` and, when one is supplied, by the generation predicate: a
 * read that is no longer the newest for its scope must not overwrite a later
 * one. The shared library and storage refreshes run either way, because they
 * are not this chart's state. They also run when the read fails: a stale
 * library figure is still better than one frozen by another chart's error.
 */
export async function runRefreshMeta(deps: RefreshMetaDeps): Promise<void> {
  const stillWanted = () =>
    isCurrentScope(deps.scope, deps.currentScope()) && (deps.latest?.() ?? true);
  try {
    const loaded = await deps.load();
    if (!stillWanted()) return;
    deps.applyDataset(loaded);
    const genotypes = await deps.genotypes();
    if (!stillWanted()) return;
    deps.applyGenotypes(genotypes);
  } finally {
    await deps.refreshShared();
  }
}

export interface ImportReport {
  ok: boolean;
  message: string;
  warnings: string[];
  /** What this import changed, when it replaced something. */
  diff?: ImportDiff;
}

/** The picker's choices about a file, beyond the file itself. */
export interface BeginImportOptions {
  /** The format the user picked; `auto` (the default) sniffs the file. */
  format?: ImportFormat;
  /** The TSV/CSV choice, which overrides the parser's delimiter detection. */
  delimiter?: '\t' | ',';
}

export type MarkerOverlayState = MarkerOverlay;

/**
 * Group one marker's calls by person, for the pedigree overlay.
 *
 * The map has a null prototype: a person id is arbitrary text, and a person
 * called "__proto__" must become a key rather than the object's prototype.
 */
export function overlayByIndividual(rows: CallRow[]): MarkerOverlay['byIndividual'] {
  const byIndividual: MarkerOverlay['byIndividual'] = Object.create(null);
  for (const row of rows) {
    byIndividual[row.call.individualId] = {
      genotype: callGenotype(row.call),
      status: row.call.status,
    };
  }
  return byIndividual;
}

/**
 * @param scope the chart workbench to read and write. Person ids are local to a
 * chart, so the calls have to be too: switching charts switches datasets.
 */
export function useGenomics(scope: string, persons: { id: string; label: string }[]) {
  const store = useMemo(() => openGenomicStore(scope), [scope]);

  const [dataset, setDataset] = useState<DatasetRecord | null>(null);
  /** The library dataset this chart is reading, and the mapping it attached with. */
  const [attachment, setAttachment] = useState<DatasetAttachment | null>(null);
  /** Every dataset in the browser's library, newest first. */
  const [library, setLibrary] = useState<DatasetRecord[]>([]);
  /**
   * Whether `library` has been read successfully at least once for this chart.
   *
   * Before that first read an empty `library` means "still loading", not
   * "nothing is stored"; the UI must not assert the latter.
   */
  const [libraryReady, setLibraryReady] = useState(false);
  /** Which charts hold each library dataset, keyed by dataset id. */
  const [attachmentsByDataset, setAttachmentsByDataset] = useState<
    Record<string, DatasetAttachment[]>
  >({});
  const [libraryError, setLibraryError] = useState<string | null>(null);
  /** Browser storage usage, quota and persistence, when the browser says. */
  const [storage, setStorage] = useState<StorageEstimate>(EMPTY_STORAGE);
  /** How long the store took to read the dataset back, in milliseconds. */
  const [loadMs, setLoadMs] = useState<number | null>(null);
  const [summaries, setSummaries] = useState<Record<string, IndividualGenomicSummary>>(
    emptySummaries,
  );
  const [genotypes, setGenotypes] = useState<string[]>([]);
  const [filter, setFilterState] = useState<GenomicFilter>(EMPTY_FILTER);
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: 'position', dir: 'asc' });
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<QueryPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * Which source set `error`. A background query success clears only its own
   * failure, never an attach/clear warning the user must act on.
   */
  const errorSource = useRef<'query' | 'action' | null>(null);
  const setActionError = useCallback((message: string | null) => {
    errorSource.current = message === null ? null : 'action';
    setError(message);
  }, []);
  const [overlay, setOverlay] = useState<MarkerOverlayState | null>(null);
  const [pending, setPendingState] = useState<{ parsed: ParsedImport; fileName: string } | null>(null);
  // Read synchronously by `commitImport`: a direct import (the bundled demo)
  // begins and commits in one click, before React re-renders the callback with
  // the pending state, so the callback cannot rely on the render closure.
  const pendingRef = useRef<{ parsed: ParsedImport; fileName: string } | null>(null);
  const setPending = useCallback(
    (next: { parsed: ParsedImport; fileName: string } | null) => {
      pendingRef.current = next;
      setPendingState(next);
    },
    [],
  );
  /** The last import that succeeded, so its diff outlives the dialog. */
  const [lastImport, setLastImport] = useState<ImportReport | null>(null);
  /** An import made before charts kept their own workbench, waiting to be claimed. */
  const [legacy, setLegacy] = useState<{ dataset: DatasetRecord; calls: number } | null>(null);
  /** Bumped when the stored rows change, so the query re-runs with the same filters. */
  const [revision, setRevision] = useState(0);
  const queryId = useRef(0);
  /** The scope the callbacks below were created for, so a late store read
      cannot land on the chart the user switched to while it was in flight. */
  const scopeRef = useRef(scope);
  // Written after commit, never during render: a render React discards must
  // not move the guard to a scope that never committed.
  useLayoutEffect(() => {
    scopeRef.current = scope;
  }, [scope]);
  /** Newest chart-scoped meta read, so an older one cannot land after it. */
  const metaSeq = useRef(0);
  /** Newest shared library/storage refresh, shared by every action. */
  const sharedSeq = useRef(0);
  /** Newest marker-overlay query, invalidated by a revision change. */
  const overlaySeq = useRef(0);
  /** Guards a same-task double activation of the import commit. */
  const commitBusyRef = useRef(false);
  /**
   * Writes still running on each store, and stores whose close waits for one.
   *
   * A chart switch tears down the previous scope's store. If that happens
   * while an import is committing, the write can still land but the
   * post-write re-read throws "closed while this operation was running",
   * which would be reported as "could not be stored" and invite a duplicate
   * import of data that is already saved. Teardown therefore defers the close
   * until the last write on that store finishes.
   */
  const writesInFlight = useRef(
    new Map<GenomicStore, { running: number; closeWaiting: boolean }>(),
  );
  const beginWrite = useCallback((target: GenomicStore) => {
    const entry = writesInFlight.current.get(target) ?? { running: 0, closeWaiting: false };
    entry.running += 1;
    writesInFlight.current.set(target, entry);
  }, []);
  const endWrite = useCallback((target: GenomicStore) => {
    const entry = writesInFlight.current.get(target);
    if (!entry) return;
    entry.running -= 1;
    if (entry.running > 0) return;
    writesInFlight.current.delete(target);
    if (entry.closeWaiting) target.close();
  }, []);

  // A scope switch supersedes this store. Closing its connection when the
  // effect is torn down (or the component unmounts) stops every chart visit
  // leaving an IndexedDB handle open that can block another tab's upgrade.
  // IndexedDB defers the close until in-flight transactions settle, but a
  // write's own re-read is not a transaction: closing before it would fail an
  // operation whose write already landed, so a busy store closes afterwards.
  useEffect(
    () => () => {
      const entry = writesInFlight.current.get(store);
      if (entry && entry.running > 0) entry.closeWaiting = true;
      else store.close();
    },
    [store],
  );

  /**
   * The library and, for each record, the charts holding it. One read so a row
   * can say "attached to 2 charts" without asking the store per render.
   */
  const readLibrary = useCallback(async () => {
    const records = await store.listDatasets();
    const entries = await Promise.all(
      records.map(
        async (record) =>
          [record.id, await store.attachmentsFor(record.id)] as const,
      ),
    );
    return { records, attachments: Object.fromEntries(entries) };
  }, [store]);

  /**
   * Re-read the shared library and storage figures.
   *
   * Every action that changes the library calls this, and the reads can
   * resolve out of order (a slow first refresh finishing after a delete's
   * refresh). A generation counter keeps the older writes out, or a deleted
   * row would reappear and an old quota figure would overwrite the new one.
   */
  const refreshShared = useCallback(async () => {
    const seq = ++sharedSeq.current;
    const latest = () => sharedSeq.current === seq;
    let records: DatasetRecord[] | null = null;
    let attachments: Record<string, DatasetAttachment[]> | null = null;
    let readError: string | null = null;
    try {
      const read = await readLibrary();
      records = read.records;
      attachments = read.attachments;
    } catch (cause: unknown) {
      readError =
        cause instanceof Error ? cause.message : 'The dataset library could not be read.';
    }
    let estimate: StorageEstimate;
    try {
      estimate = await store.storageEstimate();
    } catch {
      // Storage figures are a convenience: a browser that refuses to estimate
      // them must not break the library.
      estimate = EMPTY_STORAGE;
    }
    if (!latest()) return;
    if (records && attachments) {
      setLibrary(records);
      setAttachmentsByDataset(attachments);
      setLibraryError(null);
      // Only now may the UI say the library is empty: before this read an
      // empty list is "not loaded yet".
      setLibraryReady(true);
    } else {
      setLibraryError(readError);
    }
    setStorage(estimate);
  }, [readLibrary, store]);

  const refreshLibrary = refreshShared;

  /**
   * Re-read this chart's dataset and the library.
   *
   * The read is asynchronous, so it can outlive the chart that asked for it
   * (releasing a workbench, a slow import, a tab switch in between). The
   * chart-scoped state is only written while this hook still belongs to the
   * scope the read was started for; the library and storage figures are
   * shared by every scope and are always safe to refresh.
   */
  const refreshMeta = useCallback(async () => {
    const seq = ++metaSeq.current;
    await runRefreshMeta({
      scope,
      currentScope: () => scopeRef.current,
      latest: () => metaSeq.current === seq,
      load: () => store.load(),
      genotypes: () => store.genotypes(),
      applyDataset: (loaded) => {
        setDataset(loaded.dataset);
        setAttachment(loaded.attachment);
        setSummaries(loaded.summaries);
        setLoadMs(loaded.loadMs);
      },
      applyGenotypes: setGenotypes,
      refreshShared,
    });
  }, [refreshShared, scope, store]);

  useEffect(() => {
    let cancelled = false;
    // This effect is a full re-read for the chart: it supersedes any meta read
    // already in flight, and a later refresh/import/attach supersedes it in
    // turn. Without joining the generation, a load started here could resolve
    // after a newer one and restore an older snapshot over it.
    const seq = ++metaSeq.current;
    const stillWanted = () => !cancelled && metaSeq.current === seq;
    // A different chart is a different workbench: drop what the last one was
    // showing before reading this one, or its rows would be read as this
    // chart's for as long as the load takes.
    setDataset(null);
    setAttachment(null);
    setLibrary([]);
    setLibraryReady(false);
    setAttachmentsByDataset({});
    setLibraryError(null);
    setStorage(EMPTY_STORAGE);
    setSummaries(emptySummaries());
    setGenotypes([]);
    setPage(null);
    setFilterState(EMPTY_FILTER);
    setOffset(0);
    setLegacy(null);
    // Everything below belongs to the previous chart's workbench: an overlay
    // keyed by its person ids would paint the wrong genotypes on this chart,
    // and a pending import must not be committed here by accident.
    overlaySeq.current += 1;
    setOverlay(null);
    setPending(null);
    setLastImport(null);
    setActionError(null);
    setLoadMs(null);
    store
      .load()
      .then(async (loaded) => {
        if (!stillWanted()) return;
        setDataset(loaded.dataset);
        setAttachment(loaded.attachment);
        setSummaries(loaded.summaries);
        setLoadMs(loaded.loadMs);
        const genotypes = await store.genotypes();
        if (!stillWanted()) return;
        setGenotypes(genotypes);
        const legacy = await store.legacy();
        // A newer meta read does not re-read legacy, so only a chart switch
        // may drop this write.
        if (cancelled) return;
        setLegacy(legacy);
        // The shared figures go through refreshShared so they join its
        // generation too: a library read started here must not land after a
        // newer delete/attach refresh.
        if (!cancelled) await refreshShared();
      })
      .catch((cause: unknown) => {
        if (!cancelled) setActionError(cause instanceof Error ? cause.message : 'The genomic store could not be read.');
      });
    return () => {
      cancelled = true;
    };
  }, [refreshShared, setActionError, store, scope]);

  /** Take over an import made before charts had their own workbench. */
  const adoptLegacy = useCallback(async () => {
    let moved: number;
    try {
      moved = await store.adoptLegacy();
    } catch (cause: unknown) {
      if (scopeRef.current === scope) {
        setActionError(cause instanceof Error ? cause.message : 'The earlier import could not be attached.');
      }
      return 0;
    }
    // The chart may have changed while the store was moving rows: the legacy
    // flag and the revision bump belong to the asking chart, and `refreshMeta`
    // has already re-read the current one if it changed.
    if (scopeRef.current === scope) {
      setLegacy(null);
      setRevision((current) => current + 1);
    }
    try {
      await refreshMeta();
    } catch {
      // The rows moved: a failed re-read is a view problem, not a failed adopt.
    }
    return moved;
  }, [refreshMeta, scope, setActionError, store]);

  // One query per settled filter. The debounce keeps a keystroke off the store.
  useEffect(() => {
    const handle = window.setTimeout(() => {
      const id = ++queryId.current;
      setLoading(true);
      runQuery(store, filter, {
        offset,
        limit: PAGE_SIZE,
        sortKey: sort.key,
        sortDir: sort.dir,
      })
        .then((result) => {
          if (queryId.current !== id) return;
          setPage(result);
          // Only the query's own failure is cleared here: an attach or clear
          // warning is the user's to act on, not this background success's.
          if (errorSource.current === 'query') {
            errorSource.current = null;
            setError(null);
          }
        })
        .catch((cause: unknown) => {
          if (queryId.current !== id) return;
          errorSource.current = 'query';
          setError(cause instanceof Error ? cause.message : 'The query failed.');
        })
        .finally(() => {
          if (queryId.current === id) setLoading(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(handle);
      // An in-flight query for the previous chart must not land on this one.
      queryId.current += 1;
    };
  }, [store, filter, offset, sort, revision]);

  useEffect(() => {
    // A revision bump means the stored rows changed under an overlay: a query
    // that started against the old rows must not paint them on the new ones.
    overlaySeq.current += 1;
  }, [revision]);

  const setFilter = useCallback((patch: Partial<GenomicFilter>) => {
    setOffset(0);
    setFilterState((current) => ({ ...current, ...patch }));
  }, []);

  const resetFilter = useCallback(() => {
    setOffset(0);
    setFilterState(EMPTY_FILTER);
  }, []);

  const setSortKey = useCallback((key: SortKey) => {
    setOffset(0);
    setSort((current) =>
      current.key === key
        ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: 'asc' },
    );
  }, []);

  /** Hold an already-parsed file until the sample mapping is resolved. */
  const beginParsedImport = useCallback((parsed: ParsedImport, fileName: string): ImportReport => {
    setPending({ parsed, fileName });
    return {
      ok: true,
      message: `Read ${parsed.markers.length} marker${parsed.markers.length === 1 ? '' : 's'} and ${parsed.calls.length} call${parsed.calls.length === 1 ? '' : 's'}. Confirm which person each sample belongs to.`,
      warnings: parsed.warnings,
    };
  }, []);

  /**
   * Read a file and hold the parse until the sample mapping is resolved.
   *
   * `options` carries the picker's choices: without them the file is sniffed
   * and the table's delimiter detected, exactly as before.
   */
  const beginImport = useCallback(
    async (file: File, options: BeginImportOptions = {}): Promise<ImportReport> => {
      try {
        const { text, kind } = await readImportFile(file, options.format ?? 'auto');
        // Holding the parse as pending is chart state: a chart switch while
        // the file was reading must not leave this chart's import pending
        // on the new one.
        if (scopeRef.current !== scope) {
          return {
            ok: false,
            message: 'The chart changed while the file was being read, so the import was not started.',
            warnings: [],
          };
        }
        let outcome: ParseOutcome;
        if (kind === 'plink') {
          // PLINK .raw has no delimiter or coordinate columns; the mapping
          // layer turns it into a long table first.
          const suggestion = suggestMapping(text);
          outcome = applyMapping(text, suggestion.mapping);
        } else {
          outcome = parseGenomicFile(text, { delimiter: options.delimiter });
        }
        if (!outcome.ok) return { ok: false, message: outcome.error, warnings: [] };
        return beginParsedImport(outcome.result, file.name);
      } catch (cause) {
        return {
          ok: false,
          message: cause instanceof Error ? cause.message : 'The file could not be read.',
          warnings: [],
        };
      }
    },
    [beginParsedImport, scope],
  );

  const commitImport = useCallback(
    async (sampleMap: Record<string, string>): Promise<ImportReport> => {
      if (commitBusyRef.current) {
        return { ok: false, message: 'An import is already being committed.', warnings: [] };
      }
      const incoming = pendingRef.current;
      if (!incoming) return { ok: false, message: 'Nothing to import.', warnings: [] };
      commitBusyRef.current = true;
      // Keep the store open until the write and its re-read are done: a chart
      // switch mid-commit must not make a landed write look failed.
      beginWrite(store);
      try {
      const { applied, warnings } = applySampleMap(incoming.parsed, sampleMap);
      if (applied.individuals.length === 0) {
        return {
          ok: false,
          message: 'No sample was mapped to a person, so nothing was imported.',
          warnings,
        };
      }
      // Read what is already loaded before replacing it, so the summary can say
      // what moved. A replacement is otherwise indistinguishable from a first
      // import, which is how a table with half its calls goes unnoticed.
      let diff: ImportDiff | undefined;
      if (dataset) {
        try {
          const previous = await runQuery(store, EMPTY_FILTER, { limit: 50_000 });
          const before = previous.rows.map((row) => signatureOf(row.call));
          diff = diffImports(
            before,
            applied.calls.map(signatureOf),
            {
              before: [...new Set(before.map((call) => call.markerId))],
              after: applied.markers.map((marker) => marker.id),
            },
            { truncated: previous.total > previous.rows.length },
          );
        } catch (error) {
          console.warn('The dataset could not be compared with the incoming file.', error);
        }
      }

      // The write and the follow-up re-read are separate failures. Reporting a
      // re-read failure as "could not be stored" after the write landed invites
      // a duplicate re-import of data that is already saved.
      try {
        await store.replace(applied, { name: incoming.fileName, sampleMap });
      } catch (cause: unknown) {
        return {
          ok: false,
          message:
            cause instanceof Error
              ? `The dataset could not be stored: ${cause.message}`
              : 'The dataset could not be stored.',
          warnings,
        };
      }

      // The committed parse is consumed whether or not the view refreshes: a
      // pending import that stays pending invites a second commit of the same
      // rows. The view state below belongs to the chart on screen, which may no
      // longer be the asking chart.
      if (scopeRef.current === scope) {
        if (pendingRef.current === incoming) setPending(null);
        // The old overlay's genotypes belong to the dataset just replaced.
        setOverlay(null);
        setOffset(0);
        setPage(null);
        setRevision((current) => current + 1);
      }

      let refreshWarning: string | null = null;
      try {
        await refreshMeta();
      } catch (cause: unknown) {
        refreshWarning =
          cause instanceof Error ? cause.message : 'the view could not be refreshed';
      }
      const memoryOnly =
        store.kind === 'memory'
          ? ' This browser did not provide IndexedDB, so the dataset is memory-only and will be lost on reload.'
          : '';
      const report: ImportReport = {
        ok: true,
        message: `Imported ${applied.markers.length} marker${applied.markers.length === 1 ? '' : 's'} and ${applied.calls.length} call${applied.calls.length === 1 ? '' : 's'} for ${applied.individuals.length} individual${applied.individuals.length === 1 ? '' : 's'}.${memoryOnly}${
          refreshWarning
            ? ` The data was stored, but the view could not be refreshed: ${refreshWarning}`
            : ''
        }`,
        warnings: [
          ...warnings,
          ...(memoryOnly ? [memoryOnly.trim()] : []),
          ...(refreshWarning
            ? [`The data was stored, but the view could not be refreshed: ${refreshWarning}`]
            : []),
        ],
        diff,
      };
      // The rows landed in the asking chart's workbench either way (and
      // `refreshMeta` re-read only while this scope was still current), but
      // the notice belongs to the chart on screen: a switch during the awaits
      // must not have it rewritten here.
      if (scopeRef.current !== scope) return report;
      // The dialog closes on success, so what the import changed has to live
      // somewhere the user can still read it.
      setLastImport(report);
      return report;
      } finally {
        endWrite(store);
        commitBusyRef.current = false;
      }
    },
    [beginWrite, endWrite, refreshMeta, scope, store, dataset, setPending],
  );

  const cancelImport = useCallback(() => setPending(null), []);

  const dismissImportNotice = useCallback(() => setLastImport(null), []);

  /** Drop everything this chart is showing after its rows were removed. */
  const clearChartState = useCallback(() => {
    // The chart's dataset is being cleared: a meta read started before this
    // must not restore it.
    metaSeq.current += 1;
    setDataset(null);
    setAttachment(null);
    setSummaries(emptySummaries());
    setGenotypes([]);
    setLoadMs(null);
    setPending(null);
    setOverlay(null);
    setOffset(0);
    setPage(null);
    setRevision((current) => current + 1);
  }, []);

  const clearDataset = useCallback(async () => {
    try {
      await store.clear();
    } catch (cause: unknown) {
      if (scopeRef.current === scope) {
        setActionError(cause instanceof Error ? cause.message : 'The dataset could not be cleared.');
      }
      return;
    }
    // The clear landed in the asking chart's workbench; the view state below is
    // the chart on screen, which may no longer be that chart.
    if (scopeRef.current !== scope) {
      try {
        await refreshMeta();
      } catch {
        // The shared figures were refreshed by `refreshMeta` either way.
      }
      return;
    }
    // Drop the chart's view synchronously, as detaching does: the rows are
    // gone, so a failed re-read below must not leave the cleared dataset's
    // attachment and summaries on screen.
    clearChartState();
    try {
      await refreshMeta();
    } catch (cause: unknown) {
      // The rows are gone either way: this is a refresh warning, not a failed
      // clear that the user should retry.
      setActionError(
        `The dataset was cleared, but the view could not be refreshed: ${
          cause instanceof Error ? cause.message : 'the store could not be read'
        }`,
      );
    }
  }, [clearChartState, refreshMeta, scope, setActionError, store]);

  /** Re-read this chart's dataset and the library after an outside change. */
  const refresh = useCallback(async () => {
    try {
      await refreshMeta();
    } catch (cause: unknown) {
      if (scopeRef.current === scope) {
        setActionError(cause instanceof Error ? cause.message : 'The genomic store could not be read.');
      }
    }
  }, [refreshMeta, scope, setActionError]);

  const getDataset = useCallback(async (id: string) => store.getDataset(id), [store]);

  /**
   * Attach a library dataset to this chart with its own sample mapping.
   *
   * The library copy is shared, so attaching replaces only this chart's rows.
   * The query is re-keyed afterwards, or the table would keep showing the
   * previous dataset's page under the new provenance.
   */
  const attachDataset = useCallback(
    async (id: string, sampleMap: Record<string, string>): Promise<ImportReport> => {
      // The attach re-reads the chart after its write, so keep the store open
      // until that re-read finishes: a chart switch mid-attach must not turn a
      // landed write into "could not be attached" (see writesInFlight).
      beginWrite(store);
      try {
        let loaded: LoadedGenomics;
        try {
          loaded = await store.attachDataset(id, sampleMap);
        } catch (cause: unknown) {
          const message =
            cause instanceof Error ? cause.message : 'The dataset could not be attached.';
          if (scopeRef.current === scope) setActionError(message);
          return { ok: false, message, warnings: [] };
        }
        // The attach landed. The reads below only populate the view, so their
        // failure is a refresh warning rather than "could not be attached".
        if (scopeRef.current === scope) {
          // A meta read started before the attach must not land after it and
          // resurrect the dataset it replaced: this write is the newest one.
          metaSeq.current += 1;
          setDataset(loaded.dataset);
          setAttachment(loaded.attachment);
          setSummaries(loaded.summaries);
          setLoadMs(loaded.loadMs);
          // A pending import was parsed against the chart rows just replaced.
          setPending(null);
          setOverlay(null);
          setOffset(0);
          setPage(null);
          setRevision((current) => current + 1);
        }
        let refreshWarning: string | null = null;
        try {
          const genotypes = await store.genotypes();
          if (scopeRef.current === scope) setGenotypes(genotypes);
        } catch (cause: unknown) {
          refreshWarning =
            cause instanceof Error ? cause.message : 'the genotypes could not be read';
        }
        await refreshShared();
        const mapped = Object.keys(sampleMap).length;
        return {
          ok: true,
          message: `Attached ${loaded.dataset?.name ?? 'the dataset'} with ${mapped} sample${mapped === 1 ? '' : 's'} mapped.${
            scopeRef.current === scope
              ? ''
              : ' Attached to the chart that asked for it.'
          }${
            refreshWarning
              ? ` The data was stored, but the view could not be refreshed: ${refreshWarning}`
              : ''
          }`,
          warnings: refreshWarning
            ? [`The data was stored, but the view could not be refreshed: ${refreshWarning}`]
            : [],
        };
      } finally {
        endWrite(store);
      }
    },
    [beginWrite, endWrite, refreshShared, scope, setActionError, store],
  );

  /** Detach this chart. The library record and every other chart stay. */
  const detachDataset = useCallback(async (): Promise<ImportReport> => {
    try {
      await store.detachDataset();
      if (scopeRef.current !== scope) {
        // The chart on screen is not the one detached, but the library listing
        // is shared: it must stop showing that chart as a holder.
        await refreshShared();
        return { ok: true, message: 'Detached from the chart that asked for it.', warnings: [] };
      }
      clearChartState();
      // Re-read the chart as clearing does: `clearChartState` drops `loadMs`
      // to null, and the empty state reads that as "still reading" until a
      // completed read sets it again.
      try {
        await refreshMeta();
      } catch (cause: unknown) {
        // The detach landed: this is a refresh warning, not a failed detach
        // that the user should retry.
        setActionError(
          `The chart was detached, but the view could not be refreshed: ${
            cause instanceof Error ? cause.message : 'the store could not be read'
          }`,
        );
      }
      return {
        ok: true,
        message: 'Detached. The dataset stays in the library for other charts.',
        warnings: [],
      };
    } catch (cause: unknown) {
      const message =
        cause instanceof Error ? cause.message : 'The dataset could not be detached.';
      if (scopeRef.current === scope) setActionError(message);
      return { ok: false, message, warnings: [] };
    }
  }, [clearChartState, refreshMeta, refreshShared, scope, setActionError, store]);

  /**
   * Delete a library dataset.
   *
   * The store refuses while a chart holds it; that refusal comes back as the
   * usual `{ok, message, warnings}` report (the attached scopes in `warnings`)
   * instead of an exception thrown into React. With `detach` the holding
   * charts lose their rows first, and this chart clears its view if it was one
   * of them.
   */
  const deleteDataset = useCallback(
    async (id: string, options: { detach?: boolean } = {}): Promise<ImportReport> => {
      try {
        const name = (await store.getDataset(id))?.name ?? id;
        const result = await store.deleteDataset(id, options);
        if (!result.deleted) {
          const charts = result.attachedScopes.length;
          if (charts === 0) {
            // Another tab removed the record: refresh the shared library so
            // the stale row disappears, and treat the delete as the no-op
            // success it is.
            await refreshShared();
            return {
              ok: true,
              message: 'The dataset was already removed from the library.',
              warnings: [],
            };
          }
          return {
            ok: false,
            message: `“${name}” is attached to ${charts} chart${charts === 1 ? '' : 's'} (${result.attachedScopes.join(', ')}). Confirm detaching it from those charts to delete it.`,
            warnings: result.attachedScopes,
          };
        }
        // `clearChartState` writes the view of whichever chart this hook now
        // belongs to. If the user switched charts during the await, that chart
        // is the one on screen; clear it when it was a holder too.
        if (result.attachedScopes.includes(scopeRef.current)) {
          clearChartState();
        }
        await refreshShared();
        return { ok: true, message: `Deleted “${name}” from the library.`, warnings: [] };
      } catch (cause: unknown) {
        const message =
          cause instanceof Error ? cause.message : 'The dataset could not be deleted.';
        return { ok: false, message, warnings: [] };
      }
    },
    [clearChartState, refreshShared, store],
  );

  /**
   * Delete every unused library record (or those older than a window).
   * Explicit only: the library's "Delete all unused" button calls it.
   */
  const gcDetached = useCallback(
    async (options: { olderThanMs?: number; liveScopes?: string[] } = {}): Promise<ImportReport> => {
      try {
        const result = await store.gcDetached(options);
        await refreshShared();
        return {
          ok: true,
          message:
            result.deleted.length === 0
              ? 'No unused datasets to delete.'
              : `Deleted ${result.deleted.length} unused dataset${result.deleted.length === 1 ? '' : 's'}, freeing ${formatBytes(result.bytes)}.`,
          warnings: [],
        };
      } catch (cause: unknown) {
        const message =
          cause instanceof Error ? cause.message : 'Unused datasets could not be deleted.';
        return { ok: false, message, warnings: [] };
      }
    },
    [refreshShared, store],
  );

  /**
   * Ask the browser to keep this origin's data from being evicted. Only the
   * library's "Keep this data" button calls it; never automatically.
   */
  const persistStorage = useCallback(async (): Promise<ImportReport> => {
    const storageApi = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    if (!storageApi || typeof storageApi.persist !== 'function') {
      return {
        ok: false,
        message: 'This browser cannot keep storage persistently.',
        warnings: [],
      };
    }
    try {
      const granted = await storageApi.persist();
      await refreshShared();
      return {
        ok: granted,
        message: granted
          ? 'The browser will keep this data unless you clear it.'
          : 'The browser did not grant persistent storage. It may still keep the data.',
        warnings: [],
      };
    } catch (cause: unknown) {
      return {
        ok: false,
        message:
          cause instanceof Error
            ? cause.message
            : 'Persistent storage could not be requested.',
        warnings: [],
      };
    }
  }, [refreshShared]);

  const attachmentsFor = useCallback(
    (id: string) => store.attachmentsFor(id),
    [store],
  );

  /** Marker overlay for the pedigree chart. */
  const showMarkerOnPedigree = useCallback(
    async (markerId: string) => {
      const seq = ++overlaySeq.current;
      try {
        const result = await runQuery(store, { ...EMPTY_FILTER, markerId }, { limit: 5000, sortKey: 'markerId' });
        // The overlay is keyed by this chart's person ids: landing the old
        // chart's marker on the new chart would paint its genotypes there.
        // Two rapid highlights can also resolve out of order, so only the
        // newest query may land.
        if (scopeRef.current !== scope || overlaySeq.current !== seq) return;
        setOverlay({ markerId, byIndividual: overlayByIndividual(result.rows) });
      } catch (cause: unknown) {
        if (scopeRef.current === scope && overlaySeq.current === seq) {
          setActionError(cause instanceof Error ? cause.message : 'The marker could not be loaded.');
        }
      }
    },
    [scope, setActionError, store],
  );

  const clearOverlay = useCallback(() => {
    // A marker query already in flight must not paint the overlay again.
    overlaySeq.current += 1;
    setOverlay(null);
  }, []);

  const individualSummary = useCallback(
    (individualId: string | null): IndividualGenomicSummary | null =>
      summaryFor(summaries, individualId),
    [summaries],
  );

  const unmappedSamples = useMemo(() => pending?.parsed.samples ?? [], [pending]);

  return {
    store,
    dataset,
    attachment,
    library,
    libraryReady,
    libraryError,
    refresh,
    refreshLibrary,
    getDataset,
    attachDataset,
    detachDataset,
    deleteDataset,
    gcDetached,
    persistStorage,
    attachmentsFor,
    attachmentsByDataset,
    storage,
    summaries,
    loadMs,
    genotypes,
    filter,
    setFilter,
    resetFilter,
    sort,
    setSortKey,
    page,
    offset,
    setOffset,
    loading,
    error,
    overlay,
    showMarkerOnPedigree,
    clearOverlay,
    individualSummary,
    beginImport,
    beginParsedImport,
    commitImport,
    cancelImport,
    /** The chart workbench this store is bound to. */
    scope,
    legacy,
    adoptLegacy,
    lastImport: lastImport && lastImport.diff ? lastImport : null,
    importNotice: lastImport?.diff ? describeDiff(lastImport.diff) : [],
    dismissImportNotice,
    pending,
    unmappedSamples,
    clearDataset,
    persons,
  };
}

export type GenomicsApi = ReturnType<typeof useGenomics>;
