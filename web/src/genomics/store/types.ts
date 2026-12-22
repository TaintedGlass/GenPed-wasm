/**
 * Shared shapes of the genomic store: the storage names and versions, the
 * public query types, and the `GenomicStore` contract both backends implement.
 *
 * Layout (v5)
 *   markers         keyPath id    indexes: chromosome, gene, rsid, position
 *   calls           keyPath id    indexes: individualId, markerId, chromosome
 *   dataset         keyPath id    one provenance record per imported dataset
 *   datasetCalls    keyPath id    index: datasetId - the library's master calls
 *   datasetMarkers  keyPath id    index: datasetId - the library's master markers
 *   attachment      keyPath scope index: datasetId - one dataset per chart
 *
 * v5 adds the attachment.datasetId index so "which charts hold this dataset?"
 * is a key range instead of a scan of every attachment. Existing stores keep
 * their rows; the upgrade only creates the index.
 */
import type {
  CallRow,
  DatasetAttachment,
  DatasetRecord,
  GenotypeCall,
  IndividualGenomicSummary,
  Marker,
} from '../../types/genomics';
import type { AppliedImport } from '../import';
import type { GenomicFilter, SortDir, SortKey } from '../filters';
import type {
  BackupProgress,
  LibraryBackupSection,
  LibraryRestoreResult,
} from '../backup';

export const DB_NAME = 'genped-genomics';
export const DB_VERSION = 5;

export const LEGACY_SCOPE = '';

export const DATASET_SCOPE_PREFIX = 'ds:';

export const MAX_COLLECT = 50_000;

export interface QueryOptions {
  offset?: number;
  limit?: number;
  sortKey?: SortKey;
  sortDir?: SortDir;
}

export interface QueryPage {
  rows: CallRow[];
  /** Matching records, not rows returned. */
  total: number;
  offset: number;
  limit: number;
  /**
   * True when the page was drawn from an incomplete match set: either the
   * search resolved more marker ids than its cap allows, or the collect cap
   * was hit before every matching call could be sorted.
   */
  truncated: boolean;
}

export interface MarkerSearchResult {
  ids: string[];
  /** True when more markers matched than the cap allowed. */
  truncated: boolean;
}

/** A marker row as stored: the marker plus the workbench that imported it. */
export type StoredMarker = Marker & { scope?: string };

export interface LoadedGenomics {
  dataset: DatasetRecord | null;
  summaries: Record<string, IndividualGenomicSummary>;
  /**
   * Wall-clock milliseconds the store spent reading the dataset back when the
   * app opened. Shown with the provenance, because "why is this slow" is a
   * question about a number nobody was keeping.
   */
  loadMs: number;
  /** The dataset this chart has attached, and the mapping it attached with. */
  attachment: DatasetAttachment | null;
}

export interface GenomicStore {
  readonly kind: 'indexeddb' | 'memory';
  /** The chart workbench this store reads and writes. */
  readonly scope: string;
  /**
   * Resolve once the backing database is open.
   *
   * A caller that is about to act on shared data (detaching a workbench no
   * chart uses any more) must be able to yield here and re-check its leases
   * afterwards; otherwise the "re-check" would run in the same tick as the
   * first one and protect nothing.
   */
  ready(): Promise<void>;
  load(): Promise<LoadedGenomics>;
  replace(
    applied: AppliedImport,
    meta: { name: string; sampleMap: Record<string, string> },
  ): Promise<LoadedGenomics>;
  clear(): Promise<void>;
  /** Every dataset in the library, newest first. */
  listDatasets(): Promise<DatasetRecord[]>;
  /** One dataset record by id, without attaching it. */
  getDataset(id: string): Promise<DatasetRecord | null>;
  /**
   * Everything a workspace backup needs from the genomic library, across
   * every chart: each dataset with its master rows, each chart attachment,
   * and chart rows that are the only copy of a pre-library record.
   *
   * Read-only and chunked: it yields between datasets, so a large library
   * does not block the page, and reports progress for the busy line.
   */
  exportLibraryForBackup(
    onProgress?: (progress: BackupProgress) => void,
  ): Promise<LibraryBackupSection>;
  /**
   * Merge a backup's library back in. Additive: an existing dataset record or
   * attachment is kept untouched, a missing one is written, and an added
   * attachment materialises its chart's rows from the dataset. It never
   * deletes anything.
   */
  restoreLibraryFromBackup(
    section: LibraryBackupSection,
    onProgress?: (progress: BackupProgress) => void,
  ): Promise<LibraryRestoreResult>;
  /**
   * Attach a library dataset to this chart. The chart's existing rows are
   * replaced; the library copy is not touched. Samples the mapping does not
   * cover are dropped for this chart.
   */
  attachDataset(id: string, mapping: Record<string, string>): Promise<LoadedGenomics>;
  /** Detach this chart's dataset. The library record and its rows stay. */
  detachDataset(): Promise<void>;
  /**
   * Delete a library dataset and its master rows.
   *
   * Refuses while any chart has it attached, returning the chart scopes that
   * hold it. With `detach: true` those charts' rows and attachments are removed
   * first, then the dataset. Unlike `clear`, this never happens implicitly.
   */
  deleteDataset(
    id: string,
    options?: { detach?: boolean },
  ): Promise<{ deleted: boolean; attachedScopes: string[] }>;
  /** Every chart attachment that references one dataset. */
  attachmentsFor(id: string): Promise<DatasetAttachment[]>;
  /**
   * Delete library records no chart has attached, older than the age window
   * (`importedAt`). Explicit action only: nothing calls it on its own.
   */
  gcDetached(options?: {
    olderThanMs?: number;
    /**
     * Workbench ids still held by a chart. An attachment whose scope is not in
     * this list is an orphan: its chart is gone, so it must not pin its
     * dataset in the library forever. Omit to keep every attachment.
     */
    liveScopes?: string[];
  }): Promise<{ deleted: string[]; bytes: number }>;
  /**
   * Browser storage usage, quota and whether this origin's data may be kept
   * persistently. Fields are null when the API is absent or says nothing.
   */
  storageEstimate(): Promise<{
    usage: number | null;
    quota: number | null;
    persisted: boolean | null;
  }>;
  collect(
    filter: GenomicFilter,
    collectCap?: number,
  ): Promise<{ calls: GenotypeCall[]; total: number; scanned: number }>;
  /**
   * One page of a query. The window is `collect` with the page slice pushed into
   * the cursor where the index allows it, so an unfiltered view over 100k calls
   * does not sort 100k rows to show fifty.
   */
  window(
    filter: GenomicFilter,
    w: { offset: number; limit: number; sortKey: SortKey; sortDir: SortDir },
  ): Promise<{ calls: GenotypeCall[]; total: number; truncated: boolean }>;
  markersByIds(ids: string[]): Promise<Map<string, Marker>>;
  /**
   * Marker ids a search resolves to, plus whether the cap cut the result.
   * Empty ids means nothing matches.
   */
  searchMarkerIds(text: string, limit?: number): Promise<MarkerSearchResult>;
  /** Every genotype present in the dataset, for the filter dropdown. */
  genotypes(): Promise<string[]>;
  /**
   * What an earlier, unscoped import holds, if anything. Used to offer it to the
   * chart instead of showing one family's calls under another family's people.
   */
  legacy(): Promise<{ dataset: DatasetRecord; calls: number } | null>;
  /** Move the legacy rows into this scope. Returns the calls moved. */
  adoptLegacy(): Promise<number>;
  /**
   * Release the backing connection, if any.
   *
   * A hook opens one store per chart; without this, every chart visit leaves an
   * IndexedDB connection open, and a newer schema version in another tab cannot
   * upgrade past them. IndexedDB defers the close until in-flight transactions
   * settle, so this never aborts work in progress.
   */
  close(): void;
}
