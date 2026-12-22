/**
 * Genomic store: IndexedDB for the browser, a plain array for tests and for
 * environments without IndexedDB.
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
 *
 * A dataset belongs to the library, not to a chart. Its record is keyed by its
 * own id and its calls are stored once under `datasetCalls`, keyed by the
 * sample label from the source file. A chart attaches a dataset with a
 * sample→person mapping (`attachDataset`), which materialises that chart's own
 * call and marker rows so every query stays a single scoped cursor. Detaching
 * removes the chart's rows and leaves the library copy untouched.
 *
 * Datasets imported before v4 are migrated lazily: the first chart that reads
 * one gets a library record and an attachment, and its rows seed the library
 * copy when the dataset is attached somewhere else.
 *
 * Marker ids are scoped too: a marker is stored under a length-prefixed
 * scope+id key and carries the unscoped id in `markerId`. Two charts can
 * import the same rsID
 * with different REF/ALT without one overwriting the other's alleles. Rows
 * written before markers were scoped keep their plain id and are read as a
 * shared catalogue by every chart, so old datasets still resolve.
 *
 * Every call row carries a `scope`: the chart's workbench it was imported into.
 * Person ids are local to a chart (`n1`, `n2`, ...), so a call is only
 * meaningful inside the chart that mapped its samples. Reads and writes are
 * scoped for the same reason: chart A's calls for `n1` are not chart B's.
 *
 * The call row carries `chromosome`, `position` and `gene` denormalised so one
 * index cursor can answer a filtered query without joining to `markers`.
 * `rsid`, `ref`, `alt` and `assembly` stay on the marker and are fetched for the
 * visible window only.
 *
 * ponytail: one flat cursor per query, capped at MAX_COLLECT matches. Fine to
 * ~250k calls. Past that, push the predicate into the cursor range or move to a
 * real SQLite/Wasm engine; do not raise the cap.
 */
import {
  emptyStatusCounts,
  isObservedCall,
  type CallRow,
  type DatasetAttachment,
  type DatasetRecord,
  type GenotypeCall,
  type IndividualGenomicSummary,
  type Marker,
} from '../types/genomics';
import type { AppliedImport } from './import';
import {
  matchesCall,
  normaliseChromosome,
  sortRows,
  type GenomicFilter,
  type SortDir,
  type SortKey,
} from './filters';
import {
  backupRecord,
  type BackupProgress,
  type LibraryBackupSection,
  type LibraryChartRowsBackup,
  type LibraryDatasetBackup,
  type LibraryRestoreResult,
} from './backup';
import { at } from '../utils/at';

export const DB_NAME = 'genped-genomics';
export const DB_VERSION = 5;

/**
 * Scope of rows written before charts had their own workbench. They are kept
 * and offered for adoption rather than guessed into whichever chart opened
 * first, because the guess would attach one family's calls to another's people.
 */
export const LEGACY_SCOPE = '';

/** The dataset record key for a scope. Keeps the pre-split key for legacy rows. */
function datasetKey(scope: string): string {
  return scope === LEGACY_SCOPE ? 'ds-current' : scope;
}

/**
 * Scope stamped on a library master row. Chart queries filter by their own
 * scope, so a master row is never returned as a chart's call.
 */
export const DATASET_SCOPE_PREFIX = 'ds:';

export function datasetScope(datasetId: string): string {
  return `${DATASET_SCOPE_PREFIX}${datasetId}`;
}

/**
 * Injective storage keys for calls and markers.
 *
 * A separator like `::` is ambiguous: marker `m` + sample `a::b` and marker
 * `m::a` + sample `b` both built `m::a::b`, so one record could overwrite the
 * other. Length-prefixing each variable field before the separator keeps the
 * key readable while making that collision impossible. The final field is raw:
 * nothing follows it, so its start is fixed by the preceding lengths.
 */
function keyPart(value: string): string {
  return `${value.length}:${value}`;
}

function callKey(scope: string, markerId: string, individualId: string): string {
  return `${keyPart(scope)}:${keyPart(markerId)}:${individualId}`;
}

let datasetSequence = 0;

/**
 * A library id. Identity of an import is its content hash, not this id: the
 * id only names the record, and a re-import of known content keeps the one
 * already stored under it.
 *
 * The random slice matters under concurrency: a per-load sequence resets on
 * reload, so two windows importing in the same millisecond used to mint the
 * same id and the second `replace()` overwrote the first's master rows.
 * `randomUUID` (the suffix the other id generators use) keeps ids unique
 * across windows; the sequence remains as a within-load monotonic tiebreak.
 */
export function newDatasetId(at: number = Date.now()): string {
  datasetSequence += 1;
  const cryptoApi = globalThis.crypto;
  const random =
    cryptoApi && typeof cryptoApi.randomUUID === 'function'
      ? cryptoApi.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `ds-${at.toString(36)}-${datasetSequence.toString(36)}-${random}`;
}

/**
 * The first sample that mapped to each person in a chart.
 *
 * This inversion is only a fallback for calls written before their source
 * sample was kept on the row: a many-to-one map cannot say which sample a
 * particular genotype came from, because `applySampleMap` keeps the first
 * call per marker and person, and that can be a different sample per marker.
 * New rows carry `sample` themselves; `sampleOf` prefers it.
 */
function sampleByPerson(sampleMap: Record<string, string>): Map<string, string> {
  const byPerson = new Map<string, string>();
  for (const [sample, person] of Object.entries(sampleMap)) {
    if (!byPerson.has(person)) byPerson.set(person, sample);
  }
  return byPerson;
}

/** A stored call that may remember the source sample label it survived from. */
type SampledCall = GenotypeCall & { sample?: string };

/**
 * The sample label a call belongs to.
 *
 * `applySampleMap` records it on every call it keeps, so a many-to-one
 * sample→person map cannot relabel a genotype with a sample whose call was
 * dropped. Rows written before the label was kept only carry the chart person
 * id; for those the attachment's map is inverted as a best effort.
 */
function sampleOf(call: SampledCall, byPerson: Map<string, string>): string {
  return call.sample ?? byPerson.get(call.individualId) ?? call.individualId;
}

/**
 * A master row without the source label: its `individualId` already is the
 * sample, so storing both would duplicate it.
 */
function withoutSample(call: SampledCall): GenotypeCall {
  const { sample: _sample, ...rest } = call;
  return rest;
}

/**
 * The person a dataset sample becomes in this chart.
 *
 * An empty mapping means "the sample labels are already person ids", which is
 * how test fixtures and hand-built imports with no sample columns behave. A
 * partial mapping is honest about what it covers: an unmapped sample is
 * dropped, exactly as `applySampleMap` drops it at import.
 */
function personForSample(
  sample: string,
  mapping: Record<string, string>,
): string | undefined {
  if (Object.hasOwn(mapping, sample)) return mapping[sample];
  return Object.keys(mapping).length === 0 ? sample : undefined;
}

/** A chart row materialised from a library master call. */
function chartCall(call: SampledCall, person: string, scope: string): SampledCall {
  return {
    ...call,
    scope,
    individualId: person,
    // A master row is keyed by its sample, so its person field is the label.
    // Carrying it lets a later library seed recover the sample of this row
    // instead of inverting the attachment's map.
    sample: call.sample ?? call.individualId,
    id: callKey(scope, call.markerId, person),
  };
}

/**
 * A library record and its master rows, from one applied import.
 *
 * Master calls are keyed by the sample label, not the importing chart's person
 * id: that is what lets another chart attach the same dataset with its own
 * sample→person mapping. Each call carries the sample it survived from, so a
 * many-to-one mapping cannot mislabel a genotype; the mapping is inverted only
 * for rows written before that label was kept.
 */
export function buildLibraryDataset(
  id: string,
  applied: AppliedImport,
  meta: { name: string; sampleMap: Record<string, string> },
  contentHash: string = datasetSignatureSync(applied, meta),
): { dataset: DatasetRecord; calls: GenotypeCall[]; markers: Marker[] } {
  const byPerson = sampleByPerson(meta.sampleMap);
  const calls = applied.calls.map((call) => {
    const sample = sampleOf(call, byPerson);
    // The source label is dropped from the master row: `individualId` *is*
    // the sample there, so keeping both would store it twice.
    const rest = withoutSample(call);
    return {
      ...rest,
      scope: datasetScope(id),
      individualId: sample,
      id: callKey(datasetScope(id), call.markerId, sample),
    };
  });
  // Measured row by row, not by serialising the whole library into one string:
  // a 250k-call dataset would allocate a copy bigger than the data itself just
  // to measure it. UTF-8 byte length, not string length: a genotype or a gene
  // name can be non-ASCII, and the browser stores bytes, so a character count
  // would understate the size it is presented as.
  const encoder = new TextEncoder();
  let storedBytes = 0;
  for (const call of calls) storedBytes += encoder.encode(JSON.stringify(call)).length;
  for (const marker of applied.markers) {
    storedBytes += encoder.encode(JSON.stringify(marker)).length;
  }
  const dataset: DatasetRecord = {
    id,
    name: meta.name,
    format: applied.format,
    assembly: applied.assembly,
    importedAt: Date.now(),
    markerCount: applied.markers.length,
    callCount: applied.calls.length,
    individuals: [...new Set(calls.map((call) => call.individualId))],
    chromosomeCounts: applied.chromosomeCounts,
    genes: applied.genes,
    contentHash,
    warnings: applied.warnings,
    storedBytes,
  };
  return { dataset, calls, markers: applied.markers };
}

/**
 * The canonical text an import's identity is hashed from: sample-labelled
 * calls and markers, plus the source file name. The library id and the chart
 * mapping's person ids are not part of it, so the same file imported into two
 * charts is one library record.
 *
 * The file name is part of the identity: two differently named files with the
 * same rows are two datasets the user imported on purpose.
 */
function datasetFingerprint(
  applied: AppliedImport,
  meta: { name: string; sampleMap: Record<string, string> },
): string {
  const byPerson = sampleByPerson(meta.sampleMap);
  const parts = [meta.name];
  for (const marker of applied.markers) {
    parts.push(
      `${marker.id}|${marker.chromosome}|${marker.position}|${marker.ref ?? ''}|${marker.alt ?? ''}|${marker.gene ?? ''}`,
    );
  }
  for (const call of applied.calls) {
    const sample = sampleOf(call, byPerson);
    parts.push(
      `${call.markerId}|${sample}|${isObservedCall(call) ? call.genotype : ''}|${call.status}|${call.quality ?? ''}|${isObservedCall(call) ? call.phased : ''}`,
    );
  }
  // Length-prefix every part, like the storage keys: a file name or marker id
  // may itself contain the separator, and two different imports must never
  // hash alike (that would silently merge two datasets).
  return parts.map((part) => `${part.length}:${part}`).join('');
}

/** The SHA-256 round constants, from FIPS 180-4. */
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * SHA-256 in plain JavaScript.
 *
 * WebCrypto's `subtle` only exists in secure contexts, so a test runner or a
 * page served over plain http has no digest at all. This fallback must agree
 * with `crypto.subtle` byte for byte: a different digest would make the same
 * import one library record in a browser and two in a test.
 */
function sha256HexFallback(bytes: Uint8Array): string {
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  // The length field is 64 bits big-endian. A JS array cannot reach 2^53
  // bits, so splitting it into two 32-bit halves is exact.
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4);
    }
    for (let index = 16; index < 64; index += 1) {
      const x = at(words, index - 15);
      const y = at(words, index - 2);
      const s0 = rotateRight(x, 7) ^ rotateRight(x, 18) ^ (x >>> 3);
      const s1 = rotateRight(y, 17) ^ rotateRight(y, 19) ^ (y >>> 10);
      words[index] = (at(words, index - 16) + s0 + at(words, index - 7) + s1) >>> 0;
    }
    let a = at(hash, 0);
    let b = at(hash, 1);
    let c = at(hash, 2);
    let d = at(hash, 3);
    let e = at(hash, 4);
    let f = at(hash, 5);
    let g = at(hash, 6);
    let h = at(hash, 7);
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + choice + at(SHA256_K, index) + at(words, index)) >>> 0;
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (at(hash, 0) + a) >>> 0;
    hash[1] = (at(hash, 1) + b) >>> 0;
    hash[2] = (at(hash, 2) + c) >>> 0;
    hash[3] = (at(hash, 3) + d) >>> 0;
    hash[4] = (at(hash, 4) + e) >>> 0;
    hash[5] = (at(hash, 5) + f) >>> 0;
    hash[6] = (at(hash, 6) + g) >>> 0;
    hash[7] = (at(hash, 7) + h) >>> 0;
  }
  return [...hash].map((word) => word.toString(16).padStart(8, '0')).join('');
}

/** Lower-case hex, the form both digest paths return. */
function hex(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += byte.toString(16).padStart(2, '0');
  return text;
}

/**
 * SHA-256 of a text, as lower-case hex.
 *
 * `crypto.subtle` is the browser's native digest; without it (a non-secure
 * context, or a test environment that does not provide one) the pure-JS
 * implementation answers instead. A WebCrypto that exists but refuses the
 * digest falls back too: hashing must never be the reason an import fails.
 */
async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      return hex(new Uint8Array(await subtle.digest('SHA-256', bytes)));
    } catch {
      // Fall through to the plain-JS digest.
    }
  }
  return sha256HexFallback(bytes);
}

/** The same digest without WebCrypto, for the synchronous builder. */
function datasetSignatureSync(
  applied: AppliedImport,
  meta: { name: string; sampleMap: Record<string, string> },
): string {
  return sha256HexFallback(new TextEncoder().encode(datasetFingerprint(applied, meta)));
}

/** SHA-256 of an import's canonical content, as lower-case hex. */
async function datasetSignature(
  applied: AppliedImport,
  meta: { name: string; sampleMap: Record<string, string> },
): Promise<string> {
  return sha256Hex(datasetFingerprint(applied, meta));
}

/** Summaries for the people a chart's own rows mention. */
function summariseScoped(calls: Iterable<GenotypeCall>): Record<string, IndividualGenomicSummary> {
  const rows = [...calls];
  return summariseCalls([...new Set(rows.map((call) => call.individualId))], rows);
}

/**
 * Summaries for the pre-library bucket.
 *
 * The record's declared individuals are the set, not the rows: a person whose
 * calls were all dropped is still part of the dataset, and both backends must
 * agree on it.
 */
function summariseLegacy(
  dataset: DatasetRecord,
  calls: GenotypeCall[],
): Record<string, IndividualGenomicSummary> {
  return summariseCalls(dataset.individuals, calls);
}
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

/** Marker records written before scoping have no scope and are shared. */
function markerVisibleTo(marker: StoredMarker, scope: string): boolean {
  return marker.scope === undefined || marker.scope === scope;
}

function markerKey(scope: string, id: string): string {
  return `${keyPart(scope)}:${keyPart(id)}`;
}

/** Marker keys written before length-prefixing; still read and cleaned up. */
function legacyMarkerKey(scope: string, id: string): string {
  return `${scope}::${id}`;
}

/**
 * The plain marker id of a stored row.
 *
 * Rows written before markers were length-prefixed keep the storage key in
 * `id` and carry no `markerId`. That key is `${scope}::${id}`, so the id is
 * what follows the row's scope; returning the key instead would make a search
 * hit that can never join a call.
 */
function markerPlainId(row: StoredMarker & { markerId?: string }, fallbackScope: string): string {
  if (row.markerId) return row.markerId;
  const prefix = legacyMarkerKey(row.scope ?? fallbackScope, '');
  return row.id.startsWith(prefix) ? row.id.slice(prefix.length) : row.id;
}

/** The primary-key range holding one scope's marker rows. */
function markerRange(scope: string): IDBKeyRange {
  const prefix = `${keyPart(scope)}:`;
  // Every scoped key starts with `prefix`, which ends in ':'. Replacing that
  // final ':' with ';' gives an exclusive upper bound covering every suffix.
  return IDBKeyRange.bound(prefix, `${prefix.slice(0, -1)};`, false, true);
}

/**
 * Pre-length-prefix marker keys, kept readable and deletable.
 *
 * The range is prefix-based, so it assumes what real scopes satisfy: no scope
 * contains `::` (workbench, tab and dataset ids never do). A hand-made scope
 * like `a::b` would share `a`'s legacy range; new keys have no such overlap.
 */
function legacyMarkerRange(scope: string): IDBKeyRange {
  const prefix = `${scope}::`;
  return IDBKeyRange.bound(prefix, `${prefix.slice(0, -1)};`, false, true);
}

/**
 * A paint between backup chunks: a macrotask, so the browser can render.
 *
 * The store's own operations are short, but a backup walks every dataset and a
 * restore writes every row: without yielding, a large library blocks typing
 * and scrolling for the whole export.
 */
function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Master rows written per transaction during a restore. */
const WRITE_BATCH = 10_000;

/** A master call without its storage-only dataset field, for a backup. */
function plainMasterCall(row: GenotypeCall & { datasetId?: string }): GenotypeCall {
  const { datasetId: _datasetId, ...call } = row;
  return call;
}

/** A master marker without its composite key and scope, for a backup. */
function plainMasterMarker(
  row: Marker & { markerId?: string; datasetId?: string; scope?: string },
): Marker {
  const { markerId, datasetId: _datasetId, scope: _scope, ...marker } = row;
  return { ...marker, id: markerId ?? row.id };
}

/** A chart marker without its composite key and scope, for a backup. */
function plainChartMarker(row: StoredMarker & { markerId?: string }): Marker {
  const { markerId, scope: _scope, ...marker } = row;
  return { ...marker, id: markerId ?? row.id };
}

/** Re-key one backup marker into `scope`'s chart rows. */
function chartMarkerRow(scope: string, marker: Marker): StoredMarker & { markerId: string } {
  return {
    ...marker,
    id: markerKey(scope, marker.id),
    markerId: marker.id,
    scope,
  };
}

/** Re-key one backup call into a dataset's master rows. */
function masterCallRow(
  datasetId: string,
  call: GenotypeCall,
): GenotypeCall & { datasetId: string } {
  const scope = datasetScope(datasetId);
  return {
    ...call,
    scope,
    id: callKey(scope, call.markerId, call.individualId),
    datasetId,
  };
}

/** Re-key one backup marker into a dataset's master rows. */
function masterMarkerRow(
  datasetId: string,
  marker: Marker,
): StoredMarker & { markerId: string; datasetId: string } {
  return {
    ...marker,
    id: markerKey(datasetId, marker.id),
    markerId: marker.id,
    datasetId,
    scope: datasetScope(datasetId),
  };
}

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

/* ------------------------------------------------------------------ */
/* Shared: dataset record + per-individual summaries                   */
/* ------------------------------------------------------------------ */

/**
 * Status counts, completeness and genes per person, from a set of calls.
 *
 * The map has a null prototype: a person id is arbitrary text from a saved
 * chart, and `summaries['__proto__'] = entry` on a plain object would set the
 * prototype instead of adding a person, losing their summary.
 */
function summariseCalls(
  individuals: string[],
  calls: Iterable<GenotypeCall>,
): Record<string, IndividualGenomicSummary> {
  const summaries: Record<string, IndividualGenomicSummary> = Object.create(null);
  for (const individualId of individuals) {
    summaries[individualId] = {
      individualId,
      markers: 0,
      byStatus: emptyStatusCounts(),
      completeness: null,
      genes: [],
    };
  }
  const genesByIndividual = new Map<string, Set<string>>();
  for (const call of calls) {
    // A call whose person is no longer in the dataset is not counted: the
    // summary describes the dataset, not the orphan.
    const summary = summaries[call.individualId];
    if (!summary) continue;
    summary.markers += 1;
    summary.byStatus[call.status] += 1;
    if (call.gene) {
      const genes = genesByIndividual.get(call.individualId) ?? new Set<string>();
      genes.add(call.gene);
      genesByIndividual.set(call.individualId, genes);
    }
  }
  for (const summary of Object.values(summaries)) {
    const called = summary.byStatus.Called;
    summary.completeness = summary.markers > 0 ? called / summary.markers : null;
    summary.genes = [...(genesByIndividual.get(summary.individualId) ?? [])].sort();
  }
  return summaries;
}

export function buildDataset(
  applied: AppliedImport,
  meta: { name: string; sampleMap: Record<string, string> },
  scope: string = LEGACY_SCOPE,
): { dataset: DatasetRecord; summaries: Record<string, IndividualGenomicSummary> } {
  const summaries = summariseCalls(applied.individuals, applied.calls);

  const dataset: DatasetRecord = {
    id: datasetKey(scope),
    scope,
    name: meta.name,
    format: applied.format,
    assembly: applied.assembly,
    importedAt: Date.now(),
    markerCount: applied.markers.length,
    callCount: applied.calls.length,
    individuals: applied.individuals,
    sampleMap: meta.sampleMap,
    chromosomeCounts: applied.chromosomeCounts,
    genes: applied.genes,
    warnings: applied.warnings,
  };
  return { dataset, summaries };
}

/**
 * True when every field the filter sets is already enforced by the index cursor,
 * so the match count can come from `count()` instead of a full scan.
 */
function isKeyOnlyFilter(filter: GenomicFilter): boolean {
  return (
    !filter.gene &&
    !filter.genotype &&
    filter.status === 'Any' &&
    !filter.search.trim() &&
    filter.positionFrom === null &&
    filter.positionTo === null &&
    filter.markerIds === null
  );
}

function sortAndSlice(
  calls: GenotypeCall[],
  w: { offset: number; limit: number; sortKey: SortKey; sortDir: SortDir },
): GenotypeCall[] {
  const sorted = sortRows(
    calls.map((call) => ({ call, marker: null })),
    w.sortKey,
    w.sortDir,
  );
  return sorted.slice(w.offset, w.offset + w.limit).map((row) => row.call);
}

/**
 * One page of an index in its own key order.
 *
 * `advance(offset)` moves the cursor without delivering the skipped records,
 * so a page deep into a large dataset costs one cursor step plus the page
 * itself, not a walk (or a sort) of every earlier match. The caller has
 * already proven that the index holds exactly the rows this page may return,
 * so a position in it is a position in the match set.
 */
function indexPage(index: IDBIndex, offset: number, limit: number): Promise<GenotypeCall[]> {
  const skip = Math.max(0, Math.floor(offset));
  const take = Math.max(0, Math.floor(limit));
  return new Promise<GenotypeCall[]>((resolve, reject) => {
    if (take === 0) {
      resolve([]);
      return;
    }
    const rows: GenotypeCall[] = [];
    const cursorRequest = index.openCursor();
    let skipping = skip > 0;
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) {
        resolve(rows);
        return;
      }
      if (skipping) {
        skipping = false;
        // advance(0) throws, hence the `skip > 0` guard above.
        cursor.advance(skip);
        return;
      }
      rows.push(cursor.value as GenotypeCall);
      if (rows.length >= take) {
        resolve(rows);
        return;
      }
      cursor.continue();
    };
    cursorRequest.onerror = () => reject(cursorRequest.error ?? new Error('Cursor failed'));
  });
}

/**
 * What the browser says about this origin's storage.
 *
 * Both backends answer from here: the estimate is a property of the origin,
 * not of how the rows are held. A missing API is not an error, it is "unknown",
 * so every field stays null and the UI can stay quiet.
 */
async function estimateStorage(): Promise<{
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
}> {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  if (!storage) return { usage: null, quota: null, persisted: null };
  let usage: number | null = null;
  let quota: number | null = null;
  let persisted: boolean | null = null;
  try {
    if (typeof storage.estimate === 'function') {
      const estimate = await storage.estimate();
      if (typeof estimate.usage === 'number') usage = estimate.usage;
      if (typeof estimate.quota === 'number') quota = estimate.quota;
    }
  } catch {
    // A refused estimate is unknown, not a failed library operation.
  }
  try {
    if (typeof storage.persisted === 'function') persisted = await storage.persisted();
  } catch {
    // Same here: the header degrades to no persistence claim.
  }
  return { usage, quota, persisted };
}

/* ------------------------------------------------------------------ */
/* In-memory backend                                                   */
/* ------------------------------------------------------------------ */

/** Scope a call row: the id has to carry it, or two charts collide on one key. */
function scoped(call: GenotypeCall, scope: string): GenotypeCall {
  return {
    ...call,
    scope,
    id: callKey(scope, call.markerId, call.individualId),
  };
}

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

/* ------------------------------------------------------------------ */
/* Search resolution (backend-independent)                             */
/* ------------------------------------------------------------------ */

const RSID = /^rs\d+$/i;

/**
 * Turn search text into marker ids.
 *
 * Resolved against the marker records only, so a genotype-wide cursor never has
 * to test an rsID. An empty result means "no marker matches", which is correct
 * rather than permissive.
 */
function searchMarkers(markers: Marker[], text: string, limit: number): MarkerSearchResult {
  const query = text.trim();
  if (!query) return { ids: [], truncated: false };
  const lower = query.toLowerCase();
  const chromosome = normaliseChromosome(query).toLowerCase();
  const ids: string[] = [];
  const seen = new Set<string>();
  const hits = (marker: Marker) =>
    marker.id.toLowerCase().includes(lower) ||
    (marker.rsid ?? '').toLowerCase().includes(lower) ||
    (marker.gene ?? '').toLowerCase().includes(lower) ||
    marker.chromosome.toLowerCase() === chromosome ||
    String(marker.position).startsWith(query);
  for (const marker of markers) {
    if (!hits(marker) || seen.has(marker.id)) continue;
    // One more match than the cap means the result was cut, not complete.
    if (ids.length >= limit) return { ids, truncated: true };
    seen.add(marker.id);
    ids.push(marker.id);
  }
  return { ids, truncated: false };
}

/* ------------------------------------------------------------------ */
/* IndexedDB backend                                                   */
/* ------------------------------------------------------------------ */

/** Monotonic where the browser has it, so a clock change cannot fake a timing. */
function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function request<T>(source: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    source.onsuccess = () => resolve(source.result);
    source.onerror = () => reject(source.error ?? new Error('IndexedDB request failed'));
  });
}

function finished(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

/**
 * A missing IndexedDB global is an unavailable store, not an empty dataset:
 * answering with no rows would present the unknown state as a negative one.
 */
function requireIndexedDb(): void {
  if (!hasIndexedDb()) throw new Error('IndexedDB is not available in this environment.');
}

export class IndexedDbGenomicStore implements GenomicStore {
  readonly kind = 'indexeddb' as const;
  constructor(readonly scope: string = LEGACY_SCOPE) {}
  private db: IDBDatabase | null = null;
  /**
   * The in-flight (or settled) open, cached synchronously.
   *
   * Memoizing only after the await let two concurrent first calls each open
   * their own connection; the database is shared, so the second handle's
   * transactions raced the first's. Caching the promise itself means every
   * concurrent caller awaits the same open. A failed open clears the cache,
   * so the next caller retries instead of reusing a rejection forever.
   */
  private dbPromise: Promise<IDBDatabase> | null = null;
  /** Bumped by close() so an open that settles afterwards is discarded. */
  private openGeneration = 0;

  /** Open the database, so a caller can yield before acting on shared rows. */
  async ready(): Promise<void> {
    await this.open();
  }

  private open(): Promise<IDBDatabase> {
    if (this.db) return Promise.resolve(this.db);
    if (this.dbPromise) return this.dbPromise;
    // The cache holds the DERIVED promise, so the rejection handler must
    // compare against that - comparing against the raw `opening` was
    // always false, and a failed open stayed cached forever instead of
    // being retried by the next caller.
    const generation = this.openGeneration;
    const opening = this.openDatabase().then((db) => {
      if (generation !== this.openGeneration) {
        // close() ran while this open was pending. Close the handle we just
        // obtained and fail this caller rather than leaking a connection.
        db.close();
        throw new Error('The genomic store was closed while opening.');
      }
      this.db = db;
      return db;
    });
    this.dbPromise = opening;
    opening.catch(() => {
      if (this.dbPromise === opening) this.dbPromise = null;
    });
    return this.dbPromise;
  }

  /**
   * Open for an operation that already started.
   *
   * A close() between two opens inside one operation must stop it: letting it
   * open again installs a connection nobody closes, which blocks another
   * tab's upgrade. Explicit calls made after close() start a new operation and
   * may reopen; only a chain that began before the close is stopped here.
   */
  private async openIn(generation: number): Promise<IDBDatabase> {
    if (generation !== this.openGeneration) {
      throw new Error('The genomic store was closed while this operation was running.');
    }
    const db = await this.open();
    if (generation !== this.openGeneration) {
      throw new Error('The genomic store was closed while this operation was running.');
    }
    return db;
  }

  private openDatabase(): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, DB_VERSION);
      // onblocked settles the promise while the request keeps running: once
      // the block clears, onsuccess fires with no promise left to resolve.
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      open.onupgradeneeded = (event) => {
        const database = open.result;
        const upgrade = open.transaction as IDBTransaction;
        const oldVersion = (event as IDBVersionChangeEvent).oldVersion;
        if (!database.objectStoreNames.contains('markers')) {
          const markers = database.createObjectStore('markers', { keyPath: 'id' });
          markers.createIndex('chromosome', 'chromosome');
          markers.createIndex('gene', 'gene');
          markers.createIndex('rsid', 'rsid');
          markers.createIndex('position', 'position');
        }
        if (!database.objectStoreNames.contains('calls')) {
          const calls = database.createObjectStore('calls', { keyPath: 'id' });
          calls.createIndex('individualId', 'individualId');
          calls.createIndex('markerId', 'markerId');
          calls.createIndex('chromosome', 'chromosome');
          calls.createIndex('position', 'position');
        }
        if (database.objectStoreNames.contains('calls')) {
          // v2: the default sort is by position, so give it an index instead of
          // sorting every match to show one page.
          const calls = upgrade.objectStore('calls');
          if (!calls.indexNames.contains('position')) calls.createIndex('position', 'position');
          // v3: rows belong to the chart workbench they were imported into.
          if (!calls.indexNames.contains('scope')) calls.createIndex('scope', 'scope');
          if (oldVersion > 0 && oldVersion < 3) {
            // Rows written before the split keep their data and are marked as
            // legacy: they are offered to a chart, never guessed into one.
            const migration = calls.openCursor();
            migration.onsuccess = () => {
              const cursor = migration.result;
              if (!cursor) return;
              const row = cursor.value as GenotypeCall & { scope?: string };
              if (row.scope === undefined) cursor.update({ ...row, scope: LEGACY_SCOPE });
              cursor.continue();
            };
          }
        }
        if (!database.objectStoreNames.contains('dataset')) {
          database.createObjectStore('dataset', { keyPath: 'id' });
        }
        // v4: the dataset library. Master rows are separate from chart rows so
        // a chart query never scans another chart's (or the library's) data.
        if (!database.objectStoreNames.contains('datasetCalls')) {
          const masterCalls = database.createObjectStore('datasetCalls', { keyPath: 'id' });
          masterCalls.createIndex('datasetId', 'datasetId');
        }
        if (!database.objectStoreNames.contains('datasetMarkers')) {
          const masterMarkers = database.createObjectStore('datasetMarkers', { keyPath: 'id' });
          masterMarkers.createIndex('datasetId', 'datasetId');
        }
        // v5: find the charts holding one dataset by key range. The store
        // existed in v4 without this index, so the upgrade adds it in place
        // and keeps every attachment row.
        if (!database.objectStoreNames.contains('attachment')) {
          const attachments = database.createObjectStore('attachment', { keyPath: 'scope' });
          attachments.createIndex('datasetId', 'datasetId');
        } else {
          const attachments = upgrade.objectStore('attachment');
          if (!attachments.indexNames.contains('datasetId')) {
            attachments.createIndex('datasetId', 'datasetId');
          }
        }
      };
      open.onblocked = () =>
        fail(new Error('Close the other GenPed tabs to update the genomic store.'));
      open.onsuccess = () => {
        const database = open.result;
        // Already rejected as blocked: the connection would have no owner,
        // so close it instead of leaking a handle that blocks the next
        // upgrade.
        if (settled) {
          database.close();
          return;
        }
        settled = true;
        // Another tab opening a newer version must be able to upgrade: close
        // this connection instead of blocking it forever. The settled-open
        // cache goes with it, or the next caller would reuse the closed
        // handle forever.
        database.onversionchange = () => {
          // Invalidate every chain that began before this close, not just this
          // handle: an operation opens twice (attachment, then rows), and its
          // second open would otherwise reopen DB_VERSION and re-block the
          // upgrade this event exists to allow.
          this.openGeneration += 1;
          database.close();
          if (this.db === database) {
            this.db = null;
            this.dbPromise = null;
          }
        };
        resolve(database);
      };
      open.onerror = () => fail(open.error ?? new Error('Could not open the genomic store'));
    });
  }

  /** Calls belonging to one scope. Legacy rows may have no scope at all. */
  private async callsForScope(
    transaction: IDBTransaction,
    scope: string,
    includeUnscoped = false,
  ): Promise<GenotypeCall[]> {
    const store = transaction.objectStore('calls');
    if (includeUnscoped) {
      const all = (await request(store.getAll())) as GenotypeCall[];
      return all.filter((call) => call.scope === scope || call.scope === undefined);
    }
    return new Promise<GenotypeCall[]>((resolve, reject) => {
      const found: GenotypeCall[] = [];
      const cursor = store.index('scope').openCursor(IDBKeyRange.only(scope));
      cursor.onsuccess = () => {
        const position = cursor.result;
        if (!position) return resolve(found);
        found.push(position.value as GenotypeCall);
        position.continue();
      };
      cursor.onerror = () => reject(cursor.error ?? new Error('Cursor failed'));
    });
  }

  /** Marker rows of one scope, including rows under the old key format. */
  private async markersForScope(
    transaction: IDBTransaction,
    scope: string,
  ): Promise<(StoredMarker & { markerId?: string })[]> {
    const found: (StoredMarker & { markerId?: string })[] = [];
    const seen = new Set<string>();
    for (const range of [markerRange(scope), legacyMarkerRange(scope)]) {
      await new Promise<void>((resolve, reject) => {
        const cursor = transaction.objectStore('markers').openCursor(range);
        cursor.onsuccess = () => {
          const position = cursor.result;
          if (!position) return resolve();
          const row = position.value as StoredMarker & { markerId?: string };
          const id = markerPlainId(row, scope);
          if (!seen.has(id)) {
            seen.add(id);
            // Normalise here: every caller downstream (attach, adopt) would
            // otherwise store the composite storage key as the marker id.
            found.push({ ...row, markerId: id });
          }
          position.continue();
        };
        cursor.onerror = () => reject(cursor.error ?? new Error('Cursor failed'));
      });
    }
    return found;
  }

  /**
   * The chart's attachment, upgrading a pre-library record on first read.
   * The old scoped record is re-keyed to a library id so detaching later
   * cannot re-adopt it.
   */
  /**
   * Copy a chart's materialised rows into the library as one dataset's master
   * rows. A pre-library record has no master copy and its chart rows are the
   * only one; the record's mapping is inverted to recover the sample label.
   */
  private async seedMasterRows(
    transaction: IDBTransaction,
    id: string,
    record: DatasetRecord,
    source = record.scope ?? '',
  ): Promise<{
    calls: (GenotypeCall & { datasetId: string })[];
    markers: (StoredMarker & { markerId: string; datasetId: string })[];
  }> {
    const byPerson = sampleByPerson(record.sampleMap ?? Object.create(null));
    const masterCallStore = transaction.objectStore('datasetCalls');
    const calls = (await this.callsForScope(transaction, source, source === LEGACY_SCOPE)).map(
      (call) => {
        const sample = sampleOf(call, byPerson);
        const rest = withoutSample(call);
        return {
          ...rest,
          scope: datasetScope(id),
          individualId: sample,
          id: callKey(datasetScope(id), call.markerId, sample),
          datasetId: id,
        };
      },
    );
    for (const call of calls) masterCallStore.put(call);
    const masterMarkerStore = transaction.objectStore('datasetMarkers');
    const markers = (await this.markersForScope(transaction, source)).map(
      ({ scope: _scope, markerId, ...marker }) => {
        const plainId = markerId ?? marker.id;
        return {
          ...marker,
          id: markerKey(id, plainId),
          markerId: plainId,
          datasetId: id,
          scope: datasetScope(id),
        };
      },
    );
    for (const marker of markers) masterMarkerStore.put(marker);
    return { calls, markers };
  }

  private async ensureAttachment(generation: number): Promise<DatasetAttachment | null> {
    const db = await this.openIn(generation);
    // One readwrite transaction for the whole check-and-mint: reading in a
    // separate transaction let two concurrent loads both see "no attachment",
    // mint two ids, and orphan one dataset record. Inside a single write
    // transaction the second caller either finds the winner's attachment in
    // its own read below, or its put lands first and the winner's read sees
    // it - IndexedDB serializes overlapping readwrite transactions.
    const transaction = db.transaction(
      ['attachment', 'dataset', 'calls', 'markers', 'datasetCalls', 'datasetMarkers'],
      'readwrite',
    );
    const existing = (await request(
      transaction.objectStore('attachment').get(this.scope),
    )) as DatasetAttachment | undefined;
    if (existing) return existing;
    const old = (await request(
      transaction.objectStore('dataset').get(datasetKey(this.scope)),
    )) as DatasetRecord | undefined;
    if (!old) return null;
    const id = newDatasetId();
    const attachment: DatasetAttachment = {
      scope: this.scope,
      datasetId: id,
      sampleMap: old.sampleMap ?? Object.create(null),
      attachedAt: Date.now(),
    };
    transaction.objectStore('dataset').delete(datasetKey(this.scope));
    transaction.objectStore('dataset').put({ ...old, id });
    transaction.objectStore('attachment').put(attachment);
    // Seed the library copy before anything can drop this chart's rows: they
    // are the only copy of a pre-library dataset, and detaching later keeps
    // the record, not the rows.
    await this.seedMasterRows(transaction, id, old, old.scope ?? this.scope);
    await finished(transaction);
    return attachment;
  }

  async load(): Promise<LoadedGenomics> {
    return this.loadIn(this.openGeneration);
  }

  /** Load under the generation the calling operation started with. */
  private async loadIn(generation: number): Promise<LoadedGenomics> {
    const started = now();
    const attachment =
      this.scope === LEGACY_SCOPE ? null : await this.ensureAttachment(generation);
    const db = await this.openIn(generation);
    const transaction = db.transaction(['dataset', 'calls'], 'readonly');
    const dataset =
      ((await request(
        transaction
          .objectStore('dataset')
          .get(attachment ? attachment.datasetId : datasetKey(this.scope)),
      )) as DatasetRecord | undefined) ?? null;
    // Null prototype, like summariseCalls: a plain {} reads
    // Object.prototype back for a "__proto__" person id (F13).
    let summaries: Record<string, IndividualGenomicSummary> = Object.create(null);
    if (dataset) {
      // One read of the call store, bucketed by person. This used to open a
      // cursor per individual, so a chart with more people walked the same data
      // more times and the cost grew with the chart, not with the dataset.
      // Measured on 60k calls (60,000 calls, 3 people): 4.8 s before, 2.7 s now.
      // ponytail: unbounded, unlike a query, which caps at MAX_COLLECT. The
      // summaries need every call, and 60k rows is about 12 MB of objects. Past
      // ~250k calls, read the status counts from a cursor without keeping the
      // rows, or store the counts on the dataset record at import.
      const calls = await this.callsForScope(
        transaction,
        this.scope,
        this.scope === LEGACY_SCOPE,
      );
      summaries =
        this.scope === LEGACY_SCOPE ? summariseLegacy(dataset, calls) : summariseScoped(calls);
    }
    return { dataset, summaries, loadMs: now() - started, attachment };
  }

  /** Delete this chart's rows, leaving the library and other charts alone. */
  private async dropChartRows(transaction: IDBTransaction): Promise<void> {
    await this.dropChartRowsFor(transaction, this.scope);
  }

  /** Delete one chart workbench's rows, whoever owns the store instance. */
  private async dropChartRowsFor(
    transaction: IDBTransaction,
    scope: string,
  ): Promise<void> {
    const callStore = transaction.objectStore('calls');
    const range = IDBKeyRange.only(scope);
    await new Promise<void>((resolve, reject) => {
      const cursor = callStore.index('scope').openCursor(range);
      cursor.onsuccess = () => {
        const position = cursor.result;
        if (!position) return resolve();
        position.delete();
        position.continue();
      };
      cursor.onerror = () => reject(cursor.error ?? new Error('Cursor failed'));
    });
    // Marker rows are keyed by a length-prefixed scope+id key, so a
    // primary-key range deletes exactly this chart's records. Rows written
    // under the old `::` key still go with it; pre-scope rows have plain ids
    // and survive as the shared catalogue.
    const markerStore = transaction.objectStore('markers');
    for (const range of [markerRange(scope), legacyMarkerRange(scope)]) {
      await new Promise<void>((resolve, reject) => {
        const cursor = markerStore.openCursor(range);
        cursor.onsuccess = () => {
          const position = cursor.result;
          if (!position) return resolve();
          position.delete();
          position.continue();
        };
        cursor.onerror = () => reject(cursor.error ?? new Error('Cursor failed'));
      });
    }
  }

  /** The pre-library clear: this scope's rows and its dataset record. */
  private async dropScope(transaction: IDBTransaction): Promise<void> {
    await this.dropChartRows(transaction);
    transaction.objectStore('dataset').delete(datasetKey(this.scope));
  }

  /** Delete one library dataset's master rows. */
  private async deleteMasterRows(
    transaction: IDBTransaction,
    datasetId: string,
  ): Promise<void> {
    for (const name of ['datasetCalls', 'datasetMarkers'] as const) {
      const store = transaction.objectStore(name);
      await new Promise<void>((resolve, reject) => {
        const cursor = store.index('datasetId').openKeyCursor(IDBKeyRange.only(datasetId));
        cursor.onsuccess = () => {
          const position = cursor.result;
          if (!position) return resolve();
          store.delete(position.primaryKey);
          position.continue();
        };
        cursor.onerror = () => reject(cursor.error ?? new Error('Cursor failed'));
      });
    }
  }

  async replace(
    applied: AppliedImport,
    meta: { name: string; sampleMap: Record<string, string> },
  ): Promise<LoadedGenomics> {
    const generation = this.openGeneration;
    const db = await this.openIn(generation);
    if (this.scope === LEGACY_SCOPE) {
      const transaction = db.transaction(['markers', 'calls', 'dataset'], 'readwrite');
      await this.dropScope(transaction);
      const { dataset } = buildDataset(applied, meta, this.scope);
      const markerStore = transaction.objectStore('markers');
      const callStore = transaction.objectStore('calls');
      for (const marker of applied.markers) {
        markerStore.put({
          ...marker,
          id: markerKey(this.scope, marker.id),
          markerId: marker.id,
          scope: this.scope,
        });
      }
      for (const call of applied.calls) callStore.put(scoped(call, this.scope));
      transaction.objectStore('dataset').put(dataset);
      await finished(transaction);
      return this.loadIn(generation);
    }
    // Hash before the transaction opens: awaiting a non-IndexedDB promise
    // between requests lets a transaction auto-commit.
    const signature = await datasetSignature(applied, meta);
    const transaction = db.transaction(
      ['markers', 'calls', 'dataset', 'datasetCalls', 'datasetMarkers', 'attachment'],
      'readwrite',
    );
    // Re-check the content hash inside the write transaction. A separate read
    // let two tabs importing the same file both miss and mint two records with
    // duplicate master rows, defeating "re-importing the same data reuses the
    // existing library record" across tabs.
    const records = (await request(
      transaction.objectStore('dataset').getAll(),
    )) as DatasetRecord[];
    const existing = records.find((record) => record.contentHash === signature);
    const id = existing?.id ?? newDatasetId();
    const masterCallStore = transaction.objectStore('datasetCalls');
    const masterMarkerStore = transaction.objectStore('datasetMarkers');
    const masterCalls = await request(masterCallStore.index('datasetId').count(IDBKeyRange.only(id)));
    const masterMarkers = await request(
      masterMarkerStore.index('datasetId').count(IDBKeyRange.only(id)),
    );
    // A re-import of known content keeps the library copy it already has:
    // master rows are keyed by sample and marker, so rewriting them would store
    // the same records again. Only an incomplete copy (a record from before
    // the library split, or an interrupted write) is rebuilt.
    if (
      !existing ||
      masterCalls !== applied.calls.length ||
      masterMarkers !== applied.markers.length
    ) {
      const built = buildLibraryDataset(id, applied, meta, signature);
      for (const call of built.calls) masterCallStore.put({ ...call, datasetId: id });
      for (const marker of built.markers) {
        masterMarkerStore.put({
          ...marker,
          id: markerKey(id, marker.id),
          markerId: marker.id,
          datasetId: id,
          scope: datasetScope(id),
        });
      }
      transaction.objectStore('dataset').put(built.dataset);
    }
    await this.dropChartRows(transaction);
    const markerStore = transaction.objectStore('markers');
    for (const marker of applied.markers) {
      markerStore.put({
        ...marker,
        id: markerKey(this.scope, marker.id),
        markerId: marker.id,
        scope: this.scope,
      });
    }
    const callStore = transaction.objectStore('calls');
    for (const call of applied.calls) callStore.put(scoped(call, this.scope));
    transaction.objectStore('attachment').put({
      scope: this.scope,
      datasetId: id,
      sampleMap: meta.sampleMap,
      attachedAt: Date.now(),
    } satisfies DatasetAttachment);
    await finished(transaction);
    return this.loadIn(generation);
  }

  async clear(): Promise<void> {
    const db = await this.open();
    if (this.scope === LEGACY_SCOPE) {
      const transaction = db.transaction(['markers', 'calls', 'dataset'], 'readwrite');
      await this.dropScope(transaction);
      await finished(transaction);
      return;
    }
    // Clearing is the old "remove": detach, then discard the library copy
    // when no other chart still shares it. `detachDataset` keeps it, and
    // `deleteDataset` is the explicit library action (refuses while attached
    // unless asked to detach). This stays chart-scoped on purpose.
    const transaction = db.transaction(
      ['markers', 'calls', 'attachment', 'dataset', 'datasetCalls', 'datasetMarkers'],
      'readwrite',
    );
    const attachmentStore = transaction.objectStore('attachment');
    const attachment = (await request(attachmentStore.get(this.scope))) as
      | DatasetAttachment
      | undefined;
    await this.dropChartRows(transaction);
    attachmentStore.delete(this.scope);
    if (attachment) {
      // Key range on the v5 index instead of reading every attachment.
      const remaining = (await request(
        attachmentStore.index('datasetId').getAll(IDBKeyRange.only(attachment.datasetId)),
      )) as DatasetAttachment[];
      if (remaining.length === 0) {
        transaction.objectStore('dataset').delete(attachment.datasetId);
        await this.deleteMasterRows(transaction, attachment.datasetId);
      }
    }
    // A pre-library record at the scope key would otherwise be re-adopted.
    const datasetStore = transaction.objectStore('dataset');
    const leftover = (await request(datasetStore.get(datasetKey(this.scope)))) as
      | DatasetRecord
      | undefined;
    if (leftover && leftover.id === datasetKey(this.scope)) {
      datasetStore.delete(datasetKey(this.scope));
    }
    await finished(transaction);
  }

  async detachDataset(): Promise<void> {
    const db = await this.open();
    const transaction = db.transaction(
      ['markers', 'calls', 'attachment', 'dataset'],
      'readwrite',
    );
    await this.dropChartRows(transaction);
    transaction.objectStore('attachment').delete(this.scope);
    // A pre-library record at the scope key would be re-adopted by the next
    // load(), resurrecting an attachment with no calls. The legacy scope
    // keeps its record: there it is the active dataset, not a leftover.
    if (this.scope !== LEGACY_SCOPE) {
      const datasetStore = transaction.objectStore('dataset');
      const leftover = (await request(datasetStore.get(datasetKey(this.scope)))) as
        | DatasetRecord
        | undefined;
      if (leftover && leftover.id === datasetKey(this.scope)) {
        datasetStore.delete(datasetKey(this.scope));
      }
    }
    await finished(transaction);
  }

  async attachmentsFor(id: string): Promise<DatasetAttachment[]> {
    const db = await this.open();
    const transaction = db.transaction('attachment', 'readonly');
    const attachments = (await request(
      transaction.objectStore('attachment').index('datasetId').getAll(IDBKeyRange.only(id)),
    )) as DatasetAttachment[];
    return attachments.sort((a, b) => a.scope.localeCompare(b.scope));
  }

  async deleteDataset(
    id: string,
    options: { detach?: boolean } = {},
  ): Promise<{ deleted: boolean; attachedScopes: string[] }> {
    const db = await this.open();
    const transaction = db.transaction(
      ['dataset', 'datasetCalls', 'datasetMarkers', 'attachment', 'calls', 'markers'],
      'readwrite',
    );
    const attachmentStore = transaction.objectStore('attachment');
    const datasetStore = transaction.objectStore('dataset');
    const attachments = (await request(
      attachmentStore.index('datasetId').getAll(IDBKeyRange.only(id)),
    )) as DatasetAttachment[];
    const attachedScopes = attachments.map((attachment) => attachment.scope);
    const record = (await request(datasetStore.get(id))) as DatasetRecord | undefined;
    if (attachments.length > 0 && !options.detach) {
      // Nothing was written. The transaction still has to settle before the
      // caller can rely on the library being unchanged.
      await finished(transaction);
      return { deleted: false, attachedScopes };
    }
    if (!record && attachments.length === 0) {
      await finished(transaction);
      return { deleted: false, attachedScopes: [] };
    }
    for (const attachment of attachments) {
      // The chart that holds it loses its materialised rows too, or they would
      // outlive the library record they were copied from.
      await this.dropChartRowsFor(transaction, attachment.scope);
      attachmentStore.delete(attachment.scope);
    }
    datasetStore.delete(id);
    await this.deleteMasterRows(transaction, id);
    await finished(transaction);
    return { deleted: true, attachedScopes };
  }

  async gcDetached(
    options: { olderThanMs?: number; liveScopes?: string[] } = {},
  ): Promise<{ deleted: string[]; bytes: number }> {
    const olderThanMs = Math.max(0, options.olderThanMs ?? 0);
    const db = await this.open();
    // One readwrite transaction: an attachment cannot slip in between the
    // "is it unused?" read and the delete.
    const transaction = db.transaction(
      ['dataset', 'datasetCalls', 'datasetMarkers', 'attachment', 'calls', 'markers'],
      'readwrite',
    );
    const records = (await request(
      transaction.objectStore('dataset').getAll(),
    )) as DatasetRecord[];
    const attachments = (await request(
      transaction.objectStore('attachment').getAll(),
    )) as DatasetAttachment[];
    // With a live-holder list, an attachment only counts while its chart
    // still exists. Without one, every attachment counts (the old behaviour).
    const live = options.liveScopes ? new Set(options.liveScopes) : null;
    const isLive = (scope: string) => !live || live.has(scope);
    const attached = new Set(
      attachments
        .filter((attachment) => isLive(attachment.scope))
        .map((attachment) => attachment.datasetId),
    );
    const now = Date.now();
    const deleted: string[] = [];
    let bytes = 0;
    const callStore = transaction.objectStore('calls');
    for (const record of records) {
      if (attached.has(record.id)) continue;
      if (now - record.importedAt < olderThanMs) continue;
      // A record still at its scope's key (with no master rows) is a
      // pre-library record, not a library entry: until its chart is first
      // read it has no attachment, and its scope's calls are the only proof
      // that it is still in use.
      if (record.id === datasetKey(record.scope ?? '')) {
        const scope = record.scope ?? '';
        const hasMasterRows =
          (await request(
            transaction
              .objectStore('datasetCalls')
              .index('datasetId')
              .count(IDBKeyRange.only(record.id)),
          )) > 0 ||
          (await request(
            transaction
              .objectStore('datasetMarkers')
              .index('datasetId')
              .count(IDBKeyRange.only(record.id)),
          )) > 0;
        if (
          !hasMasterRows &&
          (await request(callStore.index('scope').count(IDBKeyRange.only(scope)))) > 0
        ) {
          continue;
        }
      }
      transaction.objectStore('dataset').delete(record.id);
      await this.deleteMasterRows(transaction, record.id);
      deleted.push(record.id);
      bytes += record.storedBytes ?? 0;
    }
    // An orphan attachment points at a chart that no longer exists: once its
    // dataset is collected, the record (and its scoped rows) would dangle.
    if (live) {
      for (const attachment of attachments) {
        if (isLive(attachment.scope) || !deleted.includes(attachment.datasetId)) continue;
        await this.dropChartRowsFor(transaction, attachment.scope);
        transaction.objectStore('attachment').delete(attachment.scope);
      }
    }
    await finished(transaction);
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
    const db = await this.open();
    const transaction = db.transaction('dataset', 'readonly');
    const all = (await request(
      transaction.objectStore('dataset').getAll(),
    )) as DatasetRecord[];
    return all.sort((a, b) => b.importedAt - a.importedAt || a.id.localeCompare(b.id));
  }

  async getDataset(id: string): Promise<DatasetRecord | null> {
    return this.getDatasetIn(this.openGeneration, id);
  }

  private async getDatasetIn(generation: number, id: string): Promise<DatasetRecord | null> {
    const db = await this.openIn(generation);
    const transaction = db.transaction('dataset', 'readonly');
    return ((await request(transaction.objectStore('dataset').get(id))) as
      | DatasetRecord
      | undefined) ?? null;
  }

  async exportLibraryForBackup(
    onProgress?: (progress: BackupProgress) => void,
  ): Promise<LibraryBackupSection> {
    const records = await this.listDatasets();
    const datasets: LibraryDatasetBackup[] = [];
    for (let index = 0; index < records.length; index += 1) {
      const record = at(records, index);
      const db = await this.open();
      const transaction = db.transaction(
        ['datasetCalls', 'datasetMarkers', 'calls', 'markers'],
        'readonly',
      );
      const masterCalls = (await request(
        transaction
          .objectStore('datasetCalls')
          .index('datasetId')
          .getAll(IDBKeyRange.only(record.id)),
      )) as (GenotypeCall & { datasetId?: string })[];
      const masterMarkers = (await request(
        transaction
          .objectStore('datasetMarkers')
          .index('datasetId')
          .getAll(IDBKeyRange.only(record.id)),
      )) as (Marker & { markerId?: string; datasetId?: string; scope?: string })[];
      let chartRows: LibraryChartRowsBackup | undefined;
      // A pre-library record has no master copy: its chart's scoped rows are
      // the only one, and without them a restore would produce an empty dataset.
      if (masterCalls.length === 0 && record.callCount > 0) {
        const scope = record.scope ?? '';
        const chartCalls = await this.callsForScope(
          transaction,
          scope,
          scope === LEGACY_SCOPE,
        );
        const chartMarkers = await this.markersForScope(transaction, scope);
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
        calls: masterCalls.map(plainMasterCall),
        markers: masterMarkers.map(plainMasterMarker),
        ...(chartRows ? { chartRows } : {}),
      });
      onProgress?.({
        label: `Reading “${record.name}”`,
        done: index + 1,
        total: records.length,
      });
      await yieldToUi();
    }
    const db = await this.open();
    const transaction = db.transaction('attachment', 'readonly');
    const attachments = (await request(
      transaction.objectStore('attachment').getAll(),
    )) as DatasetAttachment[];
    attachments.sort((a, b) => a.scope.localeCompare(b.scope));
    return { datasets, attachments };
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
      const db = await this.open();
      const read = db.transaction('dataset', 'readonly');
      const existing = await request(read.objectStore('dataset').get(entry.record.id));
      if (existing) {
        result.datasetsKept += 1;
      } else {
        // Master rows first, in batches with a paint between them, and the
        // record last: if the restore is interrupted, the library does not
        // claim a dataset it only half wrote, and a retry overwrites the same
        // keys. One transaction of 250k puts would block the page.
        for (let start = 0; start < entry.calls.length; start += WRITE_BATCH) {
          const transaction = db.transaction('datasetCalls', 'readwrite');
          const callStore = transaction.objectStore('datasetCalls');
          for (const call of entry.calls.slice(start, start + WRITE_BATCH)) {
            callStore.put(masterCallRow(entry.record.id, call));
          }
          await finished(transaction);
          await yieldToUi();
        }
        for (let start = 0; start < entry.markers.length; start += WRITE_BATCH) {
          const transaction = db.transaction('datasetMarkers', 'readwrite');
          const markerStore = transaction.objectStore('datasetMarkers');
          for (const marker of entry.markers.slice(start, start + WRITE_BATCH)) {
            markerStore.put(masterMarkerRow(entry.record.id, marker));
          }
          await finished(transaction);
          await yieldToUi();
        }
        const transaction = db.transaction(
          ['dataset', 'calls', 'markers'],
          'readwrite',
        );
        if (entry.chartRows) await this.restoreChartRows(transaction, entry.chartRows);
        transaction.objectStore('dataset').put(entry.record);
        await finished(transaction);
        result.datasetsAdded += 1;
      }
      done += 1;
      onProgress?.({ label: `Restoring “${entry.record.name}”`, done, total });
      await yieldToUi();
    }
    for (const attachment of section.attachments) {
      const db = await this.open();
      const read = db.transaction('attachment', 'readonly');
      const existing = await request(read.objectStore('attachment').get(attachment.scope));
      if (existing) {
        result.attachmentsKept += 1;
      } else {
        const transaction = db.transaction(
          ['dataset', 'attachment', 'datasetCalls', 'datasetMarkers', 'calls', 'markers'],
          'readwrite',
        );
        const record = await request(
          transaction.objectStore('dataset').get(attachment.datasetId),
        );
        if (!record) {
          result.attachmentsSkipped += 1;
        } else if (await this.materialiseAttachmentRows(transaction, attachment)) {
          transaction.objectStore('attachment').put(attachment);
          result.attachmentsAdded += 1;
        } else {
          // The chart already holds rows but no attachment: reconnecting it
          // here would pair those rows with another dataset's provenance, so
          // both sides are left alone.
          result.attachmentsKept += 1;
        }
        await finished(transaction);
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

  /** Write one chart's scoped rows from a restored attachment's dataset. */
  private async materialiseAttachmentRows(
    transaction: IDBTransaction,
    attachment: DatasetAttachment,
  ): Promise<boolean> {
    const scope = attachment.scope;
    const callStore = transaction.objectStore('calls');
    const markerStore = transaction.objectStore('markers');
    const hasCalls =
      (await request(callStore.index('scope').count(IDBKeyRange.only(scope)))) > 0;
    const hasMarkers =
      (await request(markerStore.count(markerRange(scope)))) +
        (await request(markerStore.count(legacyMarkerRange(scope)))) >
      0;
    // A chart that already has rows keeps them: a restore is a merge.
    if (hasCalls || hasMarkers) return false;
    const masterCalls = (await request(
      transaction
        .objectStore('datasetCalls')
        .index('datasetId')
        .getAll(IDBKeyRange.only(attachment.datasetId)),
    )) as (GenotypeCall & { datasetId?: string })[];
    const masterMarkers = (await request(
      transaction
        .objectStore('datasetMarkers')
        .index('datasetId')
        .getAll(IDBKeyRange.only(attachment.datasetId)),
    )) as (Marker & { markerId?: string; datasetId?: string; scope?: string })[];
    for (const row of masterMarkers) {
      markerStore.put(chartMarkerRow(scope, plainMasterMarker(row)));
    }
    for (const row of masterCalls) {
      const person = personForSample(row.individualId, attachment.sampleMap);
      if (!person) continue;
      callStore.put(chartCall(plainMasterCall(row), person, scope));
    }
    return true;
  }

  /** Write a pre-library record's only copy of its chart rows back. */
  private async restoreChartRows(
    transaction: IDBTransaction,
    chartRows: LibraryChartRowsBackup,
  ): Promise<void> {
    const scope = chartRows.scope;
    const callStore = transaction.objectStore('calls');
    const markerStore = transaction.objectStore('markers');
    const hasCalls =
      (await request(callStore.index('scope').count(IDBKeyRange.only(scope)))) > 0;
    const hasMarkers =
      (await request(markerStore.count(markerRange(scope)))) +
        (await request(markerStore.count(legacyMarkerRange(scope)))) >
      0;
    if (hasCalls || hasMarkers) return;
    for (const call of chartRows.calls) callStore.put(scoped(call, scope));
    for (const marker of chartRows.markers) markerStore.put(chartMarkerRow(scope, marker));
  }

  async attachDataset(
    id: string,
    mapping: Record<string, string>,
  ): Promise<LoadedGenomics> {
    const generation = this.openGeneration;
    const record = await this.getDatasetIn(generation, id);
    if (!record) throw new Error(`Dataset ${id} is not in the library.`);
    const db = await this.openIn(generation);
    const transaction = db.transaction(
      ['datasetCalls', 'datasetMarkers', 'calls', 'markers', 'attachment'],
      'readwrite',
    );
    const masterCallStore = transaction.objectStore('datasetCalls');
    const masterMarkerStore = transaction.objectStore('datasetMarkers');
    let masterCalls = (await request(
      masterCallStore.index('datasetId').getAll(IDBKeyRange.only(id)),
    )) as (GenotypeCall & { datasetId?: string })[];
    let masterMarkers = (await request(
      masterMarkerStore.index('datasetId').getAll(IDBKeyRange.only(id)),
    )) as (StoredMarker & { markerId?: string; datasetId?: string })[];
    if (masterCalls.length === 0 && record.callCount > 0) {
      // A record written before the library split: its chart rows are the
      // only copy, so they seed the library one.
      const seeded = await this.seedMasterRows(transaction, id, record);
      masterCalls = seeded.calls;
      masterMarkers = seeded.markers;
    }
    if (masterCalls.length === 0 && record.callCount > 0) {
      throw new Error(`Dataset ${id} has no stored calls to attach.`);
    }
    await this.dropChartRows(transaction);
    const markerStore = transaction.objectStore('markers');
    for (const row of masterMarkers) {
      const { datasetId: _datasetId, markerId, ...marker } = row;
      const plainId = markerId ?? row.id;
      markerStore.put({
        ...marker,
        id: markerKey(this.scope, plainId),
        markerId: plainId,
        scope: this.scope,
      });
    }
    const callStore = transaction.objectStore('calls');
    for (const call of masterCalls) {
      const person = personForSample(call.individualId, mapping);
      if (!person) continue;
      const { datasetId: _datasetId, ...plain } = call;
      callStore.put(chartCall(plain, person, this.scope));
    }
    transaction.objectStore('attachment').put({
      scope: this.scope,
      datasetId: id,
      sampleMap: mapping,
      attachedAt: Date.now(),
    } satisfies DatasetAttachment);
    await finished(transaction);
    return this.loadIn(generation);
  }

  async legacy(): Promise<{ dataset: DatasetRecord; calls: number } | null> {
    if (this.scope === LEGACY_SCOPE) return null;
    const db = await this.open();
    const transaction = db.transaction(['dataset', 'calls'], 'readonly');
    const dataset = (await request(
      transaction.objectStore('dataset').get(datasetKey(LEGACY_SCOPE)),
    )) as DatasetRecord | undefined;
    if (!dataset) return null;
    const calls = await request(
      transaction.objectStore('calls').index('scope').count(IDBKeyRange.only(LEGACY_SCOPE)),
    );
    return { dataset, calls };
  }

  async adoptLegacy(): Promise<number> {
    if (this.scope === LEGACY_SCOPE) return 0;
    const db = await this.open();
    const transaction = db.transaction(
      ['markers', 'calls', 'dataset', 'datasetCalls', 'datasetMarkers', 'attachment'],
      'readwrite',
    );
    const callStore = transaction.objectStore('calls');
    const markerStore = transaction.objectStore('markers');
    const datasetStore = transaction.objectStore('dataset');
    const legacyDataset = (await request(
      datasetStore.get(datasetKey(LEGACY_SCOPE)),
    )) as DatasetRecord | undefined;
    // Count only rows the adoption can actually re-key, and drop rows it
    // never can: a bucket of mangled rows alone must neither wipe the chart's
    // dataset nor be offered for adoption forever.
    let adoptableCalls = 0;
    await new Promise<void>((resolve, reject) => {
      const cursorRequest = callStore.index('scope').openCursor(IDBKeyRange.only(LEGACY_SCOPE));
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return resolve();
        const row = cursor.value as GenotypeCall;
        if (!row.markerId || !row.individualId) cursor.delete();
        else adoptableCalls += 1;
        cursor.continue();
      };
      cursorRequest.onerror = () => reject(cursorRequest.error ?? new Error('Cursor failed'));
    });
    const legacyMarkers =
      (await request(markerStore.count(markerRange(LEGACY_SCOPE)))) +
      (await request(markerStore.count(legacyMarkerRange(LEGACY_SCOPE))));
    // Nothing left to adopt. Clicking a stale "attach" offer (another chart
    // adopted it first) must not wipe the dataset this chart already has.
    if (!legacyDataset && adoptableCalls === 0 && legacyMarkers === 0) {
      // The deletions above still have to land before the caller reads.
      await finished(transaction);
      return 0;
    }
    // Replacing, not merging: drop whatever this chart already holds first.
    await this.dropScope(transaction);
    // The chart's old dataset goes with its rows: the adoption replaces it.
    // Without a legacy record there is nothing to attach instead, and a stale
    // attachment would keep naming a dataset the chart no longer holds.
    transaction.objectStore('attachment').delete(this.scope);
    // The adopted calls read their markers through this scope now, so the
    // legacy marker rows move with them.
    for (const range of [markerRange(LEGACY_SCOPE), legacyMarkerRange(LEGACY_SCOPE)]) {
      await new Promise<void>((resolve, reject) => {
        const cursor = markerStore.openCursor(range);
        cursor.onsuccess = () => {
          const position = cursor.result;
          if (!position) return resolve();
          const row = position.value as StoredMarker & { markerId?: string };
          const id = markerPlainId(row, LEGACY_SCOPE);
          position.delete();
          markerStore.put({ ...row, id: markerKey(this.scope, id), markerId: id, scope: this.scope });
          position.continue();
        };
        cursor.onerror = () => reject(cursor.error ?? new Error('Cursor failed'));
      });
    }
    let moved = 0;
    await new Promise<void>((resolve, reject) => {
      const cursor = callStore.index('scope').openCursor(IDBKeyRange.only(LEGACY_SCOPE));
      cursor.onsuccess = () => {
        const position = cursor.result;
        if (!position) return resolve();
        const row = position.value as GenotypeCall;
        // Re-key through delete + put: the scope is part of the primary key, so
        // an update would leave the old row in place.
        callStore.delete(position.primaryKey);
        // A mangled row with no marker or person cannot be re-keyed. Skipping
        // it (rather than throwing inside onsuccess, which left the promise
        // pending forever) lets the rest of the adoption finish.
        if (!row.markerId || !row.individualId) {
          position.continue();
          return;
        }
        // Rebuild the canonical scoped key from the row's fields, so a row
        // written under any older key format keeps its marker and person.
        callStore.put(scoped(row, this.scope));
        moved += 1;
        position.continue();
      };
      cursor.onerror = () => reject(cursor.error ?? new Error('Cursor failed'));
    });
    if (legacyDataset) {
      datasetStore.delete(datasetKey(LEGACY_SCOPE));
      // The adopted rows become a library dataset too, so another chart can
      // attach them later without a second import.
      const id = newDatasetId();
      datasetStore.put({ ...legacyDataset, id });
      const byPerson = sampleByPerson(legacyDataset.sampleMap ?? Object.create(null));
      const masterCallStore = transaction.objectStore('datasetCalls');
      for (const call of await this.callsForScope(transaction, this.scope)) {
        const sample = sampleOf(call, byPerson);
        const rest = withoutSample(call);
        masterCallStore.put({
          ...rest,
          scope: datasetScope(id),
          individualId: sample,
          id: callKey(datasetScope(id), call.markerId, sample),
          datasetId: id,
        });
      }
      const masterMarkerStore = transaction.objectStore('datasetMarkers');
      for (const row of await this.markersForScope(transaction, this.scope)) {
        const { scope: _scope, markerId, ...marker } = row;
        const plainId = markerId ?? marker.id;
        masterMarkerStore.put({
          ...marker,
          id: markerKey(id, plainId),
          markerId: plainId,
          datasetId: id,
          scope: datasetScope(id),
        });
      }
      transaction.objectStore('attachment').put({
        scope: this.scope,
        datasetId: id,
        sampleMap: legacyDataset.sampleMap ?? Object.create(null),
        attachedAt: Date.now(),
      } satisfies DatasetAttachment);
    }
    await finished(transaction);
    return moved;
  }

  private async indexFor(filter: GenomicFilter): Promise<{ name: string | null; key: IDBValidKey | null }> {
    if (filter.individualId) return { name: 'individualId', key: filter.individualId };
    if (filter.markerId) return { name: 'markerId', key: filter.markerId };
    if (filter.chromosome) return { name: 'chromosome', key: filter.chromosome };
    return { name: null, key: null };
  }

  /**
   * `generation` is internal plumbing for window(): a chain that began before
   * a close must not reopen the store. Public callers omit it.
   */
  async collect(
    filter: GenomicFilter,
    collectCap = MAX_COLLECT,
    generation = this.openGeneration,
  ) {
    requireIndexedDb();
    const db = await this.openIn(generation);
    const transaction = db.transaction('calls', 'readonly');
    const store = transaction.objectStore('calls');
    const typed = await this.indexFor(filter);
    // Unfiltered reads walk this scope's index, so another chart's calls are
    // never scanned, let alone shown.
    const source = typed.name && typed.key !== null ? store.index(typed.name) : store.index('scope');

    const calls: GenotypeCall[] = [];
    let total = 0;
    let scanned = 0;

    await new Promise<void>((resolve, reject) => {
      const cursorRequest =
        typed.key !== null
          ? source.openCursor(IDBKeyRange.only(typed.key))
          : source.openCursor(IDBKeyRange.only(this.scope));
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
          resolve();
          return;
        }
        scanned += 1;
        const call = cursor.value as GenotypeCall;
        if (call.scope !== this.scope) {
          cursor.continue();
          return;
        }
        if (matchesCall(call, null, filter)) {
          total += 1;
          if (calls.length < collectCap) calls.push(call);
        }
        cursor.continue();
      };
      cursorRequest.onerror = () => reject(cursorRequest.error ?? new Error('Cursor failed'));
    });

    return { calls, total, scanned };
  }

  async window(
    filter: GenomicFilter,
    w: { offset: number; limit: number; sortKey: SortKey; sortDir: SortDir },
  ): Promise<{ calls: GenotypeCall[]; total: number; truncated: boolean }> {
    requireIndexedDb();
    const generation = this.openGeneration;
    const db = await this.openIn(generation);
    const typed = await this.indexFor(filter);

    if (isKeyOnlyFilter(filter)) {
      const transaction = db.transaction('calls', 'readonly');
      const store = transaction.objectStore('calls');

      // Ascending position: the index is already the requested order, so a
      // page is one count plus one advancing cursor, not a collect and sort of
      // every matching call. Marker id is deliberately not walked: the index
      // orders raw strings (`rs10` before `rs2`) while sortRows compares
      // numerically, so the same query would page in two different orders.
      // Descending is not walked either: a `prev` cursor reverses the
      // primary-key order inside equal positions, while the stable sort keeps
      // it ascending, so the slices would differ at ties.
      if (!typed.name && w.sortKey === 'position' && w.sortDir === 'asc') {
        const ordered = store.index('position');
        // Key-only counts: no values are read and nothing is sorted.
        // `total` is the ordered index's own count - the page's source of
        // truth. The other two prove it holds exactly this chart's rows (the
        // index spans every chart), so an offset into it is an offset into
        // this chart's matches. Otherwise fall through to the scoped collect
        // below instead of scanning another chart's rows.
        const total = await request(ordered.count());
        const stored = await request(store.count());
        const mine = await request(store.index('scope').count(IDBKeyRange.only(this.scope)));
        if (total === stored && total === mine) {
          return {
            calls: await indexPage(ordered, w.offset, w.limit),
            total,
            truncated: false,
          };
        }
      }

      // Keyed filter: the key already bounds the match set, so sort that subset.
      // The total must be the scoped one from the cursor: a plain index count
      // would span every chart's scope and inflate the pager.
      const keyed = await this.collect(filter, MAX_COLLECT, generation);
      return {
        calls: sortAndSlice(keyed.calls, w),
        total: keyed.total,
        truncated: keyed.total > keyed.calls.length,
      };
    }

    const collected = await this.collect(filter, MAX_COLLECT, generation);
    return {
      calls: sortAndSlice(collected.calls, w),
      total: collected.total,
      truncated: collected.total > collected.calls.length,
    };
  }

  async markersByIds(ids: string[]): Promise<Map<string, Marker>> {
    const found = new Map<string, Marker>();
    if (ids.length === 0) return found;
    const db = await this.open();
    const transaction = db.transaction('markers', 'readonly');
    const store = transaction.objectStore('markers');
    await Promise.all(
      ids.map(async (id) => {
        // This chart's own record first; a row under the old `::` key and
        // then the pre-scope shared row are fallbacks for existing databases.
        const row =
          ((await request(store.get(markerKey(this.scope, id)))) as StoredMarker | undefined) ??
          ((await request(store.get(legacyMarkerKey(this.scope, id)))) as
            | StoredMarker
            | undefined) ??
          ((await request(store.get(id))) as StoredMarker | undefined);
        if (!row) return;
        // Normalise through markerPlainId: a row under the old `::` key keeps
        // the composite storage key in `id` and has no markerId, and returning
        // that key would make the marker unjoinable by its real id.
        const { markerId: _markerId, ...marker } = row as StoredMarker & { markerId?: string };
        found.set(id, { ...marker, id: markerPlainId(row, this.scope) });
      }),
    );
    return found;
  }

  async searchMarkerIds(text: string, limit = 5000): Promise<MarkerSearchResult> {
    const query = text.trim();
    if (!query) return { ids: [], truncated: false };
    const db = await this.open();
    const transaction = db.transaction('markers', 'readonly');
    const store = transaction.objectStore('markers');
    const ids: string[] = [];
    // Membership is checked once per marker, so it cannot be a scan of `ids`.
    const seen = new Set<string>();
    const lower = query.toLowerCase();
    const chromosome = normaliseChromosome(query).toLowerCase();
    let truncated = false;

    /** Take one row if it is visible here and new. False means the cap was hit. */
    const take = (row: StoredMarker & { markerId?: string }): boolean => {
      const id = markerPlainId(row, this.scope);
      if (!markerVisibleTo(row, this.scope) || seen.has(id)) return true;
      if (ids.length >= limit) {
        truncated = true;
        return false;
      }
      seen.add(id);
      ids.push(id);
      return true;
    };

    const fromIndex = async (indexName: string, key: IDBValidKey): Promise<void> => {
      if (truncated) return;
      await new Promise<void>((resolve) => {
        const cursorRequest = store.index(indexName).openCursor(IDBKeyRange.only(key));
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor || !take(cursor.value as StoredMarker & { markerId?: string })) {
            resolve();
            return;
          }
          cursor.continue();
        };
        // A cursor error mid-scan is an incomplete search, not a complete one:
        // the ids found so far are still usable, but the result must say it
        // was cut short instead of resolving as if every marker was checked.
        cursorRequest.onerror = () => {
          truncated = true;
          resolve();
        };
      });
    };

    // Exact keys first; the cheap indexes answer the common searches.
    if (RSID.test(query)) await fromIndex('rsid', lower);
    await fromIndex('gene', query);
    await fromIndex('chromosome', normaliseChromosome(query));

    if (truncated) return { ids, truncated };

    // Fall through to a bounded scan for substring, position and id matches.
    await new Promise<void>((resolve) => {
      const cursorRequest = store.openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
          resolve();
          return;
        }
        const row = cursor.value as StoredMarker & { markerId?: string };
        const id = markerPlainId(row, this.scope);
        const already = seen.has(id);
        const hit =
          !already &&
          markerVisibleTo(row, this.scope) &&
          (id.toLowerCase().includes(lower) ||
            (row.rsid ?? '').toLowerCase().includes(lower) ||
            (row.gene ?? '').toLowerCase().includes(lower) ||
            row.chromosome.toLowerCase() === chromosome ||
            String(row.position).startsWith(query));
        if (hit && !take(row)) {
          resolve();
          return;
        }
        cursor.continue();
      };
      // Same honesty as the index cursors above: a failed scan is truncated,
      // never a silent complete result over a partial match set.
      cursorRequest.onerror = () => {
        truncated = true;
        resolve();
      };
    });

    return { ids, truncated };
  }

  async genotypes(): Promise<string[]> {
    const db = await this.open();
    const transaction = db.transaction('calls', 'readonly');
    const store = transaction.objectStore('calls');
    const seen = new Set<string>();
    await new Promise<void>((resolve, reject) => {
      const cursorRequest = store.openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
          resolve();
          return;
        }
        const call = cursor.value as GenotypeCall;
        if (call.scope === this.scope && isObservedCall(call)) seen.add(call.genotype);
        cursor.continue();
      };
      // This shape is a bare string[] - there is no truncated flag to carry
      // a partial scan honestly in (searchMarkerIds has one; the sibling
      // collect cursors reject outright). A failed scan must reject too,
      // not hand back the genotypes seen so far as if complete: the
      // filter dropdown would then quietly offer a subset as the dataset.
      cursorRequest.onerror = () =>
        reject(cursorRequest.error ?? new Error('Cursor failed'));
    });
    return [...seen].sort();
  }

  /**
   * Close this chart's connection.
   *
   * IndexedDB waits for the connection's running transactions before closing,
   * so a read or write already in flight still completes. The cached open is
   * cleared with it, so a later call would reopen rather than reuse a dead
   * handle.
   */
  close(): void {
    // Invalidate an in-flight open too: its resolution must close the handle
    // it obtained instead of installing it after the caller released us.
    this.openGeneration += 1;
    const db = this.db;
    this.db = null;
    this.dbPromise = null;
    db?.close();
  }
}

/** IndexedDB when the browser offers it, otherwise the array backend. */
/** A store bound to one chart workbench. */
export function openGenomicStore(scope: string = LEGACY_SCOPE): GenomicStore {
  return hasIndexedDb() ? new IndexedDbGenomicStore(scope) : new MemoryGenomicStore(scope);
}

/** Resolve a search, then page the calls it matches. */
export async function runQuery(
  store: GenomicStore,
  filter: GenomicFilter,
  options: QueryOptions = {},
): Promise<QueryPage> {
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, options.limit ?? 50);
  const sortKey = options.sortKey ?? 'position';
  const sortDir = options.sortDir ?? 'asc';

  const text = filter.search.trim();
  let resolved = filter;
  let searchTruncated = false;
  if (text) {
    const search = await store.searchMarkerIds(text);
    if (search.ids.length === 0) return { rows: [], total: 0, offset, limit, truncated: false };
    searchTruncated = search.truncated;
    resolved = { ...filter, markerIds: search.ids };
  }

  const { calls, total, truncated } = await store.window(resolved, {
    offset,
    limit,
    sortKey,
    sortDir,
  });
  const markers = await store.markersByIds([...new Set(calls.map((call) => call.markerId))]);
  return {
    rows: calls.map((call) => ({ call, marker: markers.get(call.markerId) ?? null })),
    total,
    offset,
    limit,
    truncated: searchTruncated || truncated,
  };
}
