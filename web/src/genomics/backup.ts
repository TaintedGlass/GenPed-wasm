/**
 * The genomic half of a workspace backup.
 *
 * A backup is a JSON file the user moves between browsers, so everything here
 * is validated on the way back in: a foreign or hand-edited file must be
 * refused with a sentence, never written into the store half-checked.
 *
 * The section holds the library, not one chart's view of it: every dataset
 * record with its master calls and markers, plus the sample→person attachment
 * of each chart. Chart rows are materialised from those on restore, except for
 * pre-library records whose chart rows are the only copy (`chartRows`).
 */
import {
  CALL_STATUSES,
  isObservedStatus,
  type CallStatus,
  type DatasetAttachment,
  type DatasetRecord,
  type GenotypeCall,
  type Marker,
} from '../types/genomics';

/** Chart-scoped rows that are the only copy of a pre-library record. */
export interface LibraryChartRowsBackup {
  scope: string;
  calls: GenotypeCall[];
  markers: Marker[];
}

/** One library dataset and the rows a restore needs to rebuild it. */
export interface LibraryDatasetBackup {
  record: DatasetRecord;
  /** Master calls: `individualId` is the sample label from the source file. */
  calls: GenotypeCall[];
  /** Master markers, keyed by their plain marker id. */
  markers: Marker[];
  /**
   * Chart rows kept only when the record has no master rows: an import from
   * before the library split lives in its chart's scope alone.
   */
  chartRows?: LibraryChartRowsBackup;
}

/** Everything the genomic library contributes to a workspace backup. */
export interface LibraryBackupSection {
  datasets: LibraryDatasetBackup[];
  attachments: DatasetAttachment[];
}

export interface LibraryBackupCounts {
  datasets: number;
  calls: number;
  markers: number;
  attachments: number;
}

/** Progress of a long backup or restore step, for the busy line. */
export interface BackupProgress {
  /** What the step is doing, in the user's words. */
  label: string;
  done: number;
  total: number;
}

/** What a restore actually merged in. */
export interface LibraryRestoreResult {
  datasetsAdded: number;
  datasetsKept: number;
  attachmentsAdded: number;
  attachmentsKept: number;
  /** Attachments whose dataset is neither in the backup nor already stored. */
  attachmentsSkipped: number;
}

export type LibraryBackupRead =
  | { status: 'ok'; section: LibraryBackupSection; warnings: string[] }
  | { status: 'error'; error: string };

/**
 * The record as the backup format writes it: every list present.
 *
 * A library can hold records written by older builds, before some fields
 * existed. A backup that this app could write but not restore would defeat
 * its own purpose, so missing metadata is filled honestly - empty, or null -
 * and never invented.
 */
export function backupRecord(record: DatasetRecord): DatasetRecord {
  return {
    ...record,
    assembly: record.assembly ?? null,
    markerCount: Number.isFinite(record.markerCount) ? record.markerCount : 0,
    callCount: Number.isFinite(record.callCount) ? record.callCount : 0,
    individuals: Array.isArray(record.individuals) ? record.individuals : [],
    chromosomeCounts: Array.isArray(record.chromosomeCounts) ? record.chromosomeCounts : [],
    genes: Array.isArray(record.genes) ? record.genes : [],
    warnings: Array.isArray(record.warnings) ? record.warnings : [],
  };
}

export function libraryBackupCounts(section: LibraryBackupSection): LibraryBackupCounts {  let calls = 0;
  let markers = 0;
  for (const dataset of section.datasets) {
    calls += dataset.calls.length + (dataset.chartRows?.calls.length ?? 0);
    markers += dataset.markers.length + (dataset.chartRows?.markers.length ?? 0);
  }
  return {
    datasets: section.datasets.length,
    calls,
    markers,
    attachments: section.attachments.length,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

/**
 * What is wrong with one stored call, or null.
 *
 * Deliberately terse: the caller prefixes the dataset and row, so a 250k-call
 * backup does not build a message string per row just to throw it away.
 */
function callProblem(raw: unknown, allowEmptyScope = false): string | null {
  if (!isRecord(raw)) return 'is not a call record';
  if (typeof raw.id !== 'string' || !raw.id) return 'has no id';
  if (typeof raw.scope !== 'string' || (!allowEmptyScope && !raw.scope)) return 'has no scope';
  if (typeof raw.markerId !== 'string' || !raw.markerId) return 'names no marker';
  if (typeof raw.individualId !== 'string' || !raw.individualId) return 'names no individual';
  if (typeof raw.chromosome !== 'string') return 'has no chromosome';
  if (!isFiniteNumber(raw.position)) return 'has no position';
  if (!CALL_STATUSES.includes(raw.status as CallStatus)) return 'has an unknown status';
  if (!isOptionalString(raw.gene)) return 'has a malformed gene';
  if (raw.quality !== null && raw.quality !== undefined && !isFiniteNumber(raw.quality)) {
    return 'has a malformed quality';
  }
  if (isObservedStatus(raw.status as CallStatus)) {
    if (typeof raw.genotype !== 'string' || !raw.genotype) return 'is called but has no genotype';
    if (typeof raw.phased !== 'boolean') return 'is called but has no phase flag';
  }
  return null;
}

function markerProblem(raw: unknown): string | null {
  if (!isRecord(raw)) return 'is not a marker record';
  if (typeof raw.id !== 'string' || !raw.id) return 'has no id';
  if (typeof raw.chromosome !== 'string') return 'has no chromosome';
  if (!isFiniteNumber(raw.position)) return 'has no position';
  for (const field of ['rsid', 'ref', 'alt', 'gene', 'assembly'] as const) {
    if (!isOptionalString(raw[field])) return `has a malformed ${field}`;
  }
  return null;
}

function rowsProblem(
  rows: unknown,
  kind: 'call' | 'marker',
  label: string,
  allowEmptyScope = false,
): string | null {
  if (!Array.isArray(rows)) return `${label} has no ${kind} rows`;
  const check = kind === 'call'
    ? (row: unknown) => callProblem(row, allowEmptyScope)
    : markerProblem;
  for (let index = 0; index < rows.length; index += 1) {
    const problem = check(rows[index]);
    if (problem) {
      return `${label}, ${kind} ${index + 1} ${problem}`;
    }
  }
  return null;
}

function recordProblem(raw: unknown): string | null {
  if (!isRecord(raw)) return 'has no dataset record';
  if (typeof raw.id !== 'string' || !raw.id) return 'has a record with no id';
  if (typeof raw.name !== 'string') return 'has a record with no name';
  if (raw.format !== 'wide' && raw.format !== 'long' && raw.format !== 'vcf') {
    return 'has a record with an unknown format';
  }
  if (!isFiniteNumber(raw.importedAt)) return 'has a record with no import date';
  if (!isFiniteNumber(raw.markerCount) || !isFiniteNumber(raw.callCount)) {
    return 'has a record with no counts';
  }
  if (!isStringArray(raw.individuals)) return 'has a record with no sample list';
  if (!isStringArray(raw.genes)) return 'has a record with a malformed gene list';
  if (!isStringArray(raw.warnings)) return 'has a record with malformed warnings';
  if (!Array.isArray(raw.chromosomeCounts)) {
    return 'has a record with no chromosome counts';
  }
  for (const entry of raw.chromosomeCounts) {
    if (
      !isRecord(entry) ||
      typeof entry.chromosome !== 'string' ||
      !isFiniteNumber(entry.count)
    ) {
      return 'has a record with malformed chromosome counts';
    }
  }
  if (!isOptionalString(raw.assembly)) return 'has a record with a malformed assembly';
  if (raw.sampleMap !== undefined) {
    if (
      !isRecord(raw.sampleMap) ||
      !Object.values(raw.sampleMap).every((value) => typeof value === 'string')
    ) {
      return 'has a record with a malformed sample map';
    }
  }
  if (raw.storedBytes !== undefined && !isFiniteNumber(raw.storedBytes)) {
    return 'has a record with a malformed size';
  }
  return null;
}

function datasetProblem(raw: unknown, index: number): string | null {
  const where = `Genomic dataset ${index + 1}`;
  if (!isRecord(raw)) return `${where} is not an object.`;
  const record = raw.record;
  const recordIssue = recordProblem(record);
  const name =
    isRecord(record) && typeof record.name === 'string' && record.name ? record.name : '';
  const label = name ? `${where} (“${name}”)` : where;
  if (recordIssue) return `${label} ${recordIssue}.`;
  const callsIssue = rowsProblem(raw.calls, 'call', label);
  if (callsIssue) return `${callsIssue}.`;
  const markersIssue = rowsProblem(raw.markers, 'marker', label);
  if (markersIssue) return `${markersIssue}.`;
  if (raw.chartRows !== undefined) {
    const chart = raw.chartRows;
    if (!isRecord(chart) || typeof chart.scope !== 'string') {
      return `${label} has malformed chart rows (no scope).`;
    }
    const chartCalls = rowsProblem(chart.calls, 'call', `${label}, chart rows`, true);
    if (chartCalls) return `${chartCalls}.`;
    const chartMarkers = rowsProblem(chart.markers, 'marker', `${label}, chart rows`);
    if (chartMarkers) return `${chartMarkers}.`;
  }
  return null;
}

function attachmentProblem(raw: unknown, index: number): string | null {
  const where = `Chart attachment ${index + 1}`;
  if (!isRecord(raw)) return `${where} is not an object.`;
  if (typeof raw.scope !== 'string' || !raw.scope) return `${where} has no chart scope.`;
  if (typeof raw.datasetId !== 'string' || !raw.datasetId) {
    return `${where} names no dataset.`;
  }
  if (!isFiniteNumber(raw.attachedAt)) return `${where} has no attach date.`;
  if (!isRecord(raw.sampleMap)) return `${where} has no sample map.`;
  if (!Object.values(raw.sampleMap).every((value) => typeof value === 'string')) {
    return `${where} has a malformed sample map.`;
  }
  return null;
}

/**
 * Validate a backup's genomic section.
 *
 * Shape only: it checks every field a restore writes into IndexedDB, so a
 * damaged file is refused whole instead of failing halfway through a write.
 * Rows are checked, not rewritten - the store re-keys them itself.
 */
export function readLibraryBackup(raw: unknown): LibraryBackupRead {
  if (!isRecord(raw)) {
    return { status: 'error', error: 'The backup has no genomic library section.' };
  }
  if (!Array.isArray(raw.datasets)) {
    return { status: 'error', error: 'The backup’s genomic library has no dataset list.' };
  }
  if (!Array.isArray(raw.attachments)) {
    return { status: 'error', error: 'The backup’s genomic library has no attachment list.' };
  }
  const datasets: LibraryDatasetBackup[] = [];
  const datasetIds = new Set<string>();
  for (let index = 0; index < raw.datasets.length; index += 1) {
    const entry = raw.datasets[index] as LibraryDatasetBackup;
    const problem = datasetProblem(raw.datasets[index], index);
    if (problem) return { status: 'error', error: `${problem} Nothing was restored.` };
    if (datasetIds.has(entry.record.id)) {
      return {
        status: 'error',
        error: `Genomic dataset ${index + 1} repeats id “${entry.record.id}”. Nothing was restored.`,
      };
    }
    datasetIds.add(entry.record.id);
    datasets.push(entry);
  }
  const attachments: DatasetAttachment[] = [];
  const scopes = new Set<string>();
  for (let index = 0; index < raw.attachments.length; index += 1) {
    const entry = raw.attachments[index] as DatasetAttachment;
    const problem = attachmentProblem(raw.attachments[index], index);
    if (problem) return { status: 'error', error: `${problem} Nothing was restored.` };
    if (scopes.has(entry.scope)) {
      return {
        status: 'error',
        error: `Chart attachment ${index + 1} repeats chart scope “${entry.scope}”. Nothing was restored.`,
      };
    }
    scopes.add(entry.scope);
    attachments.push(entry);
  }
  const warnings: string[] = [];
  const outside = attachments.filter((entry) => !datasetIds.has(entry.datasetId)).length;
  if (outside > 0) {
    warnings.push(
      `${outside} chart attachment${outside === 1 ? '' : 's'} name${
        outside === 1 ? 's' : ''
      } datasets outside this backup; ${
        outside === 1 ? 'it is' : 'they are'
      } restored only if ${outside === 1 ? 'that dataset is' : 'those datasets are'} already stored here.`,
    );
  }
  const section: LibraryBackupSection = { datasets, attachments };
  for (const dataset of datasets) {
    const carried =
      dataset.calls.length + (dataset.chartRows?.calls.length ?? 0);
    if (carried !== dataset.record.callCount) {
      warnings.push(
        `“${dataset.record.name}” says ${dataset.record.callCount.toLocaleString()} calls but carries ${carried.toLocaleString()}. Its chart may read fewer rows than the record describes.`,
      );
    }
  }
  return { status: 'ok', section, warnings };
}
