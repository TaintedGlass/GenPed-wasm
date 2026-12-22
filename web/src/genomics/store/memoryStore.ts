/**
 * The in-memory backend: a plain array database for tests and for environments
 * without IndexedDB. It implements the same `GenomicStore` contract as the
 * IndexedDB backend, scope for scope and row for row.
 */
import {
  isObservedCall,
  type DatasetAttachment,
  type DatasetRecord,
  type GenotypeCall,
  type Marker,
} from '../../types/genomics';
import type { AppliedImport } from '../import';
import { matchesCall, type GenomicFilter, type SortDir, type SortKey } from '../filters';
import {
  backupRecord,
  type BackupProgress,
  type LibraryBackupSection,
  type LibraryChartRowsBackup,
  type LibraryDatasetBackup,
  type LibraryRestoreResult,
} from '../backup';
import { at } from '../../utils/at';
import {
  LEGACY_SCOPE,
  MAX_COLLECT,
  type GenomicStore,
  type LoadedGenomics,
  type MarkerSearchResult,
  type StoredMarker,
} from './types';
import {
  callKey,
  datasetKey,
  datasetScope,
  markerVisibleTo,
  newDatasetId,
  scoped,
} from './keys';
import {
  buildDataset,
  buildLibraryDataset,
  chartCall,
  datasetSignature,
  personForSample,
  sampleByPerson,
  sampleOf,
  summariseLegacy,
  summariseScoped,
  withoutSample,
} from './library';
import {
  estimateStorage,
  plainChartMarker,
  searchMarkers,
  sortAndSlice,
  yieldToUi,
} from './shared';

/**
 * The storage a memory store reads from. Pass one to two stores to model two
 * chart workbenches over the same database — which is the only way a scope test
 * can catch a leak. Left out, each store gets its own, so unit tests stay
 * independent.
 */
export class MemoryDatabase {
  /**
   * Scoped marker rows. A row without `scope` is the pre-scope shared
   * catalogue and stays readable by every chart.
   */
  markers: StoredMarker[] = [];
  calls: GenotypeCall[] = [];
  /** Library records, keyed by their own id. */
  datasets = new Map<string, DatasetRecord>();
  /** One attachment per chart workbench. */
  attachments = new Map<string, DatasetAttachment>();
  /** Master call rows of a library dataset, keyed by dataset id. */
  datasetCalls = new Map<string, GenotypeCall[]>();
  /** Master marker rows of a library dataset, keyed by dataset id. */
  datasetMarkers = new Map<string, Marker[]>();
}

export class MemoryGenomicStore implements GenomicStore {
  readonly kind = 'memory' as const;
  constructor(
    readonly scope: string = LEGACY_SCOPE,
    private readonly db: MemoryDatabase = new MemoryDatabase(),
  ) {}

  /** Nothing to open: the in-memory database is ready when it exists. */
  async ready(): Promise<void> {}

  private mine(): GenotypeCall[] {
    return this.db.calls.filter((call) => call.scope === this.scope);
  }

  private removeChartRowsFor(scope: string): void {
    this.db.calls = this.db.calls.filter((call) => call.scope !== scope);
    this.db.markers = this.db.markers.filter((marker) => marker.scope !== scope);
  }

  private removeChartRows(): void {
    this.removeChartRowsFor(this.scope);
  }

  /**
   * The chart's attachment, upgrading a pre-library record the first time it
   * is read. The old scoped record is re-keyed to a library id, so detaching
   * later cannot re-adopt it by accident.
   */
  private ensureAttachment(): DatasetAttachment | null {
    const existing = this.db.attachments.get(this.scope);
    if (existing) return existing;
    const key = datasetKey(this.scope);
    const old = this.db.datasets.get(key);
    if (!old) return null;
    const id = newDatasetId();
    this.db.datasets.delete(key);
    this.db.datasets.set(id, { ...old, id });
    const attachment: DatasetAttachment = {
      scope: this.scope,
      datasetId: id,
      sampleMap: old.sampleMap ?? Object.create(null),
      attachedAt: Date.now(),
    };
    this.db.attachments.set(this.scope, attachment);
    // Seed the library copy now: this chart's rows are the only copy of a
    // pre-library dataset, and detaching later keeps the record, not the rows.
    this.seedMaster(id, old);
    return attachment;
  }

  async load(): Promise<LoadedGenomics> {
    if (this.scope === LEGACY_SCOPE) {
      const dataset = this.db.datasets.get(datasetKey(LEGACY_SCOPE)) ?? null;
      const calls = this.db.calls.filter((call) => call.scope === LEGACY_SCOPE);
      return {
        dataset,
        // Null prototype, like summariseCalls: a plain {} reads
        // Object.prototype back for a "__proto__" person id (F13).
        summaries: dataset ? summariseLegacy(dataset, calls) : Object.create(null),
        loadMs: 0,
        attachment: null,
      };
    }
    const attachment = this.ensureAttachment();
    const dataset = attachment ? this.db.datasets.get(attachment.datasetId) ?? null : null;
    return {
      dataset,
      summaries: dataset ? summariseScoped(this.mine()) : Object.create(null),
      loadMs: 0,
      attachment,
    };
  }

  async replace(
    applied: AppliedImport,
    meta: { name: string; sampleMap: Record<string, string> },
  ): Promise<LoadedGenomics> {
    if (this.scope === LEGACY_SCOPE) {
      // The legacy bucket keeps its pre-library shape: `legacy()` and
      // `adoptLegacy()` are the only readers, and a library entry here would
      // make "adopt" ambiguous.
      const built = buildDataset(applied, meta, this.scope);
      this.removeChartRows();
      for (const marker of applied.markers) this.db.markers.push({ ...marker, scope: this.scope });
      this.db.calls = this.db.calls.concat(applied.calls.map((call) => scoped(call, this.scope)));
      this.db.datasets.set(datasetKey(this.scope), built.dataset);
      return this.load();
    }
    const signature = await datasetSignature(applied, meta);
    const existing = [...this.db.datasets.values()].find(
      (record) => record.contentHash === signature,
    );
    const id = existing?.id ?? newDatasetId();
    // A re-import of known content keeps the library copy it already has:
    // master rows are keyed by sample and marker, so rewriting them would store
    // the same records again. Only an incomplete copy (a record from before
    // the library split, or an interrupted write) is rebuilt.
    const masterCalls = this.db.datasetCalls.get(id) ?? [];
    const masterMarkers = this.db.datasetMarkers.get(id) ?? [];
    if (
      !existing ||
      masterCalls.length !== applied.calls.length ||
      masterMarkers.length !== applied.markers.length
    ) {
      const built = buildLibraryDataset(id, applied, meta, signature);
      this.db.datasets.set(id, built.dataset);
      this.db.datasetCalls.set(id, built.calls);
      this.db.datasetMarkers.set(id, built.markers);
    }
    // Only this scope's rows are replaced. A second chart importing the same
    // rsID gets its own record instead of overwriting the first chart's
    // REF/ALT (which silently dropped its evidence). Pre-scope rows stay as
    // the shared catalogue.
    this.removeChartRows();
    for (const marker of applied.markers) this.db.markers.push({ ...marker, scope: this.scope });
    this.db.calls = this.db.calls.concat(applied.calls.map((call) => scoped(call, this.scope)));
    this.db.attachments.set(this.scope, {
      scope: this.scope,
      datasetId: id,
      sampleMap: meta.sampleMap,
      attachedAt: Date.now(),
    });
    return this.load();
  }

  async clear(): Promise<void> {
    if (this.scope === LEGACY_SCOPE) {
      this.removeChartRows();
      this.db.datasets.delete(datasetKey(this.scope));
      return;
    }
    // Clearing is the old "remove": detach, then discard the library copy
    // when no other chart still shares it. `detachDataset` is the one that
    // keeps it, and `deleteDataset` is the explicit library action: it refuses
    // while a chart is attached unless the caller asks to detach. Keep this
    // chart-scoped behaviour: "Remove dataset" in the workspace relies on it.
    const attachment = this.db.attachments.get(this.scope);
    this.removeChartRows();
    this.db.attachments.delete(this.scope);
    if (
      attachment &&
      ![...this.db.attachments.values()].some(
        (other) => other.datasetId === attachment.datasetId,
      )
    ) {
      this.db.datasets.delete(attachment.datasetId);
      this.db.datasetCalls.delete(attachment.datasetId);
      this.db.datasetMarkers.delete(attachment.datasetId);
    }
    // ...but a record written before the library split still sits at the
    // scope key, and leaving it there would re-adopt it on the next read.
    const leftover = this.db.datasets.get(datasetKey(this.scope));
    if (leftover && leftover.id === datasetKey(this.scope)) {
      this.db.datasets.delete(datasetKey(this.scope));
    }
  }

  async detachDataset(): Promise<void> {
    this.removeChartRows();
    this.db.attachments.delete(this.scope);
    // A pre-library record at the scope key would be re-adopted by the next
    // load(), resurrecting an attachment with no calls. The legacy scope
    // keeps its record: there it is the active dataset, not a leftover.
    if (this.scope !== LEGACY_SCOPE) {
      const leftover = this.db.datasets.get(datasetKey(this.scope));
      if (leftover && leftover.id === datasetKey(this.scope)) {
        this.db.datasets.delete(datasetKey(this.scope));
      }
    }
  }

  async attachmentsFor(id: string): Promise<DatasetAttachment[]> {
    return [...this.db.attachments.values()]
      .filter((attachment) => attachment.datasetId === id)
      .sort((a, b) => a.scope.localeCompare(b.scope));
  }

  async deleteDataset(
    id: string,
    options: { detach?: boolean } = {},
  ): Promise<{ deleted: boolean; attachedScopes: string[] }> {
    const attachments = await this.attachmentsFor(id);
    const attachedScopes = attachments.map((attachment) => attachment.scope);
    if (attachments.length > 0 && !options.detach) {
      return { deleted: false, attachedScopes };
    }
    if (!this.db.datasets.has(id) && attachments.length === 0) {
      return { deleted: false, attachedScopes: [] };
    }
    for (const attachment of attachments) {
      this.removeChartRowsFor(attachment.scope);
      this.db.attachments.delete(attachment.scope);
    }
    this.db.datasets.delete(id);
    this.db.datasetCalls.delete(id);
    this.db.datasetMarkers.delete(id);
    return { deleted: true, attachedScopes };
  }

  async gcDetached(
    options: { olderThanMs?: number; liveScopes?: string[] } = {},
  ): Promise<{ deleted: string[]; bytes: number }> {
    const olderThanMs = Math.max(0, options.olderThanMs ?? 0);
    const now = Date.now();
    // With a live-holder list, an attachment only counts while its chart
    // still exists. Without one, every attachment counts (the old behaviour).
    const live = options.liveScopes ? new Set(options.liveScopes) : null;
    const isLive = (scope: string) => !live || live.has(scope);
    const attached = new Set(
      [...this.db.attachments.values()]
        .filter((attachment) => isLive(attachment.scope))
        .map((attachment) => attachment.datasetId),
    );
    const deleted: string[] = [];
    let bytes = 0;
    for (const record of [...this.db.datasets.values()]) {
      if (attached.has(record.id)) continue;
      if (now - record.importedAt < olderThanMs) continue;
      // A record still at its scope's key (with no master rows) is a
      // pre-library record, not a library entry: until its chart is first
      // read it has no attachment, and its scope's calls are the only proof
      // that it is still in use.
      if (
        record.id === datasetKey(record.scope ?? '') &&
        (this.db.datasetCalls.get(record.id)?.length ?? 0) === 0 &&
        (this.db.datasetMarkers.get(record.id)?.length ?? 0) === 0 &&
        this.db.calls.some((call) => call.scope === (record.scope ?? ''))
      ) {
        continue;
      }
      deleted.push(record.id);
      bytes += record.storedBytes ?? 0;
      this.db.datasets.delete(record.id);
      this.db.datasetCalls.delete(record.id);
      this.db.datasetMarkers.delete(record.id);
    }
    // An orphan attachment points at a chart that no longer exists: once its
    // dataset is collected, the record (and its scoped rows) would dangle.
    if (live) {
      for (const [scope, attachment] of [...this.db.attachments]) {
        if (isLive(scope) || !deleted.includes(attachment.datasetId)) continue;
        this.removeChartRowsFor(scope);
        this.db.attachments.delete(scope);
      }
    }
    return { deleted, bytes };
  }

  async storageEstimate(): Promise<{
    usage: number | null;
    quota: number | null;
    persisted: boolean | null;
  }> {
    return estimateStorage();
  }

  async listDatasets(): Promise<DatasetRecord[]> {
    return [...this.db.datasets.values()].sort(
      (a, b) => b.importedAt - a.importedAt || a.id.localeCompare(b.id),
    );
  }

  async getDataset(id: string): Promise<DatasetRecord | null> {
    return this.db.datasets.get(id) ?? null;
  }

  async exportLibraryForBackup(
    onProgress?: (progress: BackupProgress) => void,
  ): Promise<LibraryBackupSection> {
    const records = await this.listDatasets();
    const datasets: LibraryDatasetBackup[] = [];
    for (let index = 0; index < records.length; index += 1) {
      const record = at(records, index);
      const calls = [...(this.db.datasetCalls.get(record.id) ?? [])];
      const markers = [...(this.db.datasetMarkers.get(record.id) ?? [])];
      let chartRows: LibraryChartRowsBackup | undefined;
      // A pre-library record has no master copy: its chart's scoped rows are
      // the only one, and without them a restore would produce an empty dataset.
      if (calls.length === 0 && record.callCount > 0) {
        const scope = record.scope ?? '';
        const chartCalls = this.db.calls.filter((call) => call.scope === scope);
        const chartMarkers = this.db.markers.filter((marker) => marker.scope === scope);
        if (chartCalls.length > 0 || chartMarkers.length > 0) {
          chartRows = {
            scope,
            calls: chartCalls.map((call) => ({ ...call })),
            markers: chartMarkers.map(plainChartMarker),
          };
        }
      }
      datasets.push({
        record: backupRecord(record),
        calls,
        markers,
        ...(chartRows ? { chartRows } : {}),
      });
      onProgress?.({
        label: `Reading “${record.name}”`,
        done: index + 1,
        total: records.length,
      });
      await yieldToUi();
    }
    return {
      datasets,
      attachments: [...this.db.attachments.values()].sort((a, b) =>
        a.scope.localeCompare(b.scope),
      ),
    };
  }

  async restoreLibraryFromBackup(
    section: LibraryBackupSection,
    onProgress?: (progress: BackupProgress) => void,
  ): Promise<LibraryRestoreResult> {
    const total = section.datasets.length + section.attachments.length;
    let done = 0;
    const result: LibraryRestoreResult = {
      datasetsAdded: 0,
      datasetsKept: 0,
      attachmentsAdded: 0,
      attachmentsKept: 0,
      attachmentsSkipped: 0,
    };
    for (const entry of section.datasets) {
      if (this.db.datasets.has(entry.record.id)) {
        result.datasetsKept += 1;
      } else {
        this.db.datasets.set(entry.record.id, entry.record);
        this.db.datasetCalls.set(
          entry.record.id,
          entry.calls.map((call) => ({ ...call })),
        );
        this.db.datasetMarkers.set(
          entry.record.id,
          entry.markers.map((marker) => ({ ...marker })),
        );
        if (entry.chartRows) {
          const scope = entry.chartRows.scope;
          const hasCalls = this.db.calls.some((call) => call.scope === scope);
          const hasMarkers = this.db.markers.some((marker) => marker.scope === scope);
          if (!hasCalls && !hasMarkers) {
            this.db.calls.push(
              ...entry.chartRows.calls.map((call) => ({ ...call, scope })),
            );
            this.db.markers.push(
              ...entry.chartRows.markers.map((marker) => ({ ...marker, scope })),
            );
          }
        }
        result.datasetsAdded += 1;
      }
      done += 1;
      onProgress?.({ label: `Restoring “${entry.record.name}”`, done, total });
      await yieldToUi();
    }
    for (const attachment of section.attachments) {
      if (this.db.attachments.has(attachment.scope)) {
        result.attachmentsKept += 1;
      } else if (!this.db.datasets.has(attachment.datasetId)) {
        result.attachmentsSkipped += 1;
      } else if (this.materialiseMemoryAttachment(attachment)) {
        this.db.attachments.set(attachment.scope, attachment);
        result.attachmentsAdded += 1;
      } else {
        // The chart already holds rows but no attachment: reconnecting it
        // here would pair those rows with another dataset's provenance, so
        // both sides are left alone.
        result.attachmentsKept += 1;
      }
      done += 1;
      onProgress?.({
        label: `Restoring the attachment for “${attachment.scope}”`,
        done,
        total,
      });
      await yieldToUi();
    }
    return result;
  }

  /**
   * Copy one attachment's dataset into its chart's scoped rows.
   *
   * A chart that already has rows keeps them: a restore is a merge, so it must
   * not overwrite what this browser already shows. Returns whether the chart
   * can take the attachment.
   */
  private materialiseMemoryAttachment(attachment: DatasetAttachment): boolean {
    const scope = attachment.scope;
    if (
      this.db.calls.some((call) => call.scope === scope) ||
      this.db.markers.some((marker) => marker.scope === scope)
    ) {
      return false;
    }
    for (const marker of this.db.datasetMarkers.get(attachment.datasetId) ?? []) {
      this.db.markers.push({ ...marker, scope });
    }
    for (const call of this.db.datasetCalls.get(attachment.datasetId) ?? []) {
      const person = personForSample(call.individualId, attachment.sampleMap);
      if (!person) continue;
      this.db.calls.push(chartCall(call, person, scope));
    }
    return true;
  }

  /**
   * Seed the library copy from the chart that imported a pre-library dataset.
   * The record keeps the old scope for exactly this reason.
   */
  private seedMaster(id: string, record: DatasetRecord): void {
    if ((this.db.datasetCalls.get(id)?.length ?? 0) > 0) return;
    const source = record.scope ?? '';
    const calls = this.db.calls.filter((call) => call.scope === source);
    const markers = this.db.markers.filter((marker) => marker.scope === source);
    if (calls.length === 0 && markers.length === 0) return;
    const byPerson = sampleByPerson(record.sampleMap ?? Object.create(null));
    this.db.datasetCalls.set(
      id,
      calls.map((call) => {
        const sample = sampleOf(call, byPerson);
        const rest = withoutSample(call);
        return {
          ...rest,
          scope: datasetScope(id),
          individualId: sample,
          id: callKey(datasetScope(id), call.markerId, sample),
        };
      }),
    );
    this.db.datasetMarkers.set(
      id,
      markers.map(({ scope: _scope, ...marker }) => marker),
    );
  }

  async attachDataset(
    id: string,
    mapping: Record<string, string>,
  ): Promise<LoadedGenomics> {
    const record = this.db.datasets.get(id);
    if (!record) throw new Error(`Dataset ${id} is not in the library.`);
    this.seedMaster(id, record);
    const masterCalls = this.db.datasetCalls.get(id) ?? [];
    if (masterCalls.length === 0 && record.callCount > 0) {
      throw new Error(`Dataset ${id} has no stored calls to attach.`);
    }
    const masterMarkers = this.db.datasetMarkers.get(id) ?? [];
    this.removeChartRows();
    for (const marker of masterMarkers) this.db.markers.push({ ...marker, scope: this.scope });
    // One row per call id, last write wins: two samples mapped to one person
    // are one person, and IndexedDB's keyed `put` already overwrites there.
    // Pushing both would double-count in this backend only.
    const rows = new Map<string, GenotypeCall>();
    for (const call of masterCalls) {
      const person = personForSample(call.individualId, mapping);
      if (!person) continue;
      const row = chartCall(call, person, this.scope);
      rows.set(row.id, row);
    }
    this.db.calls.push(...rows.values());
    this.db.attachments.set(this.scope, {
      scope: this.scope,
      datasetId: id,
      sampleMap: mapping,
      attachedAt: Date.now(),
    });
    return this.load();
  }

  async collect(filter: GenomicFilter, collectCap = MAX_COLLECT) {
    const calls: GenotypeCall[] = [];
    let total = 0;
    const mine = this.mine();
    for (const call of mine) {
      if (!matchesCall(call, null, filter)) continue;
      total += 1;
      if (calls.length < collectCap) calls.push(call);
    }
    return { calls, total, scanned: mine.length };
  }

  async window(
    filter: GenomicFilter,
    w: { offset: number; limit: number; sortKey: SortKey; sortDir: SortDir },
  ) {
    const collected = await this.collect(filter);
    return {
      calls: sortAndSlice(collected.calls, w),
      total: collected.total,
      truncated: collected.total > collected.calls.length,
    };
  }

  async markersByIds(ids: string[]): Promise<Map<string, Marker>> {
    const wanted = new Set(ids);
    const found = new Map<string, Marker>();
    for (const marker of this.db.markers) {
      if (!wanted.has(marker.id) || !markerVisibleTo(marker, this.scope)) continue;
      // A scoped row wins over the shared pre-scope row for the same id, no
      // matter which was stored first.
      if (marker.scope !== this.scope && found.has(marker.id)) continue;
      found.set(marker.id, marker);
    }
    return found;
  }

  async searchMarkerIds(text: string, limit = 5000): Promise<MarkerSearchResult> {
    return searchMarkers(
      this.db.markers.filter((marker) => markerVisibleTo(marker, this.scope)),
      text,
      limit,
    );
  }

  async genotypes(): Promise<string[]> {
    const seen = new Set<string>();
    for (const call of this.mine()) if (isObservedCall(call)) seen.add(call.genotype);
    return [...seen].sort();
  }

  async legacy(): Promise<{ dataset: DatasetRecord; calls: number } | null> {
    if (this.scope === LEGACY_SCOPE) return null;
    const dataset = this.db.datasets.get(datasetKey(LEGACY_SCOPE));
    if (!dataset) return null;
    return { dataset, calls: this.db.calls.filter((call) => call.scope === LEGACY_SCOPE).length };
  }

  async adoptLegacy(): Promise<number> {
    if (this.scope === LEGACY_SCOPE) return 0;
    const moved = this.db.calls.filter((call) => call.scope === LEGACY_SCOPE);
    // Same guard as the IndexedDB cursor: a mangled row with no marker or
    // person cannot be re-keyed, and scoped() would throw after the chart was
    // already half-cleared.
    const adoptable = moved.filter((call) => call.markerId && call.individualId);
    const legacyDataset = this.db.datasets.get(datasetKey(LEGACY_SCOPE));
    const legacyMarkers = this.db.markers.filter((marker) => marker.scope === LEGACY_SCOPE);
    // Nothing left to adopt. Clicking a stale "attach" offer (another chart
    // adopted it first) must not wipe the dataset this chart already has, and
    // a bucket of mangled rows alone is not something to adopt either.
    if (!legacyDataset && adoptable.length === 0 && legacyMarkers.length === 0) {
      // Drop rows that can never be adopted, as the IndexedDB cursor does.
      this.db.calls = this.db.calls.filter((call) => call.scope !== LEGACY_SCOPE);
      return 0;
    }
    // Adopting replaces this chart's dataset rather than merging into it:
    // orphan calls from an earlier import must not survive under the new
    // dataset record.
    this.removeChartRows();
    this.db.attachments.delete(this.scope);
    const stale = this.db.datasets.get(datasetKey(this.scope));
    if (stale && stale.id === datasetKey(this.scope)) {
      this.db.datasets.delete(datasetKey(this.scope));
    }
    this.db.calls = this.db.calls
      .filter((call) => call.scope !== LEGACY_SCOPE)
      .concat(
        adoptable.map((call) => scoped(call, this.scope)),
      );
    // The adopted calls now read their markers through this scope, so the
    // legacy marker rows move with them and this chart's old rows go (the
    // adoption replaces its dataset). Pre-scope rows (no scope) stay shared.
    this.db.markers = this.db.markers
      .filter((marker) => marker.scope !== LEGACY_SCOPE && marker.scope !== this.scope)
      .concat(legacyMarkers.map((marker) => ({ ...marker, scope: this.scope })));
    if (legacyDataset) {
      const id = newDatasetId();
      const byPerson = sampleByPerson(legacyDataset.sampleMap ?? Object.create(null));
      this.db.datasets.delete(datasetKey(LEGACY_SCOPE));
      this.db.datasets.set(id, { ...legacyDataset, id });
      this.db.datasetCalls.set(
        id,
        adoptable.map((call) => {
          const sample = sampleOf(call, byPerson);
          const rest = withoutSample(call);
          return {
            ...rest,
            scope: datasetScope(id),
            individualId: sample,
            id: callKey(datasetScope(id), call.markerId, sample),
          };
        }),
      );
      this.db.datasetMarkers.set(
        id,
        legacyMarkers.map(({ scope: _scope, ...marker }) => marker),
      );
      this.db.attachments.set(this.scope, {
        scope: this.scope,
        datasetId: id,
        sampleMap: legacyDataset.sampleMap ?? Object.create(null),
        attachedAt: Date.now(),
      });
    }
    return adoptable.length;
  }

  /** The in-memory store owns no connection; release is a no-op. */
  close(): void {}
}
