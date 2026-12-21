/**
 * Whole-workspace backup: every saved chart, every open tab, and the genomic
 * library, in one versioned JSON file.
 *
 * Per-chart JSON export already exists, but the workspace itself lives only in
 * this browser (charts and tabs in localStorage, genomic datasets in
 * IndexedDB). Clearing site data loses all of it, so this file is the
 * durability story: one artifact the user can keep somewhere else and merge
 * back later.
 *
 * The restore policy is merge, never replace: nothing already in the browser
 * is deleted. The rules are the ones the cross-window stores already use -
 * saved charts by id with the newer `updatedAt` winning, a tab with unsaved
 * edits never overwritten, an existing genomic record or chart attachment kept
 * as it is. The confirmation dialog spells out the counts before anything is
 * written.
 */
import { at } from './at';
import {
  mergeFamilyStores,
  readFamilyStore,
  type FamilyStore,
  type SavedFamily,
} from './families';
import {
  isTabDirty,
  mergeTabsForPersist,
  readTabs,
  type FamilyTab,
} from './tabs';
import {
  libraryBackupCounts,
  readLibraryBackup,
  type BackupProgress,
  type LibraryBackupCounts,
  type LibraryBackupSection,
  type LibraryDatasetBackup,
} from '../genomics/backup';
import { MAX_IMPORT_TEXT_BYTES, formatImportBytes } from './importSize';

export const WORKSPACE_BACKUP_KIND = 'genped-workspace-backup';
export const WORKSPACE_BACKUP_VERSION = 1;

/** Largest backup file read in one restore (the same ceiling as an import). */
export const MAX_BACKUP_BYTES = MAX_IMPORT_TEXT_BYTES;

/** Rows stringified between yields, so a big dataset does not freeze the page. */
const CHUNK_ROWS = 2_000;

export interface WorkspaceBackupCounts extends LibraryBackupCounts {
  families: number;
  tabs: number;
}

export interface WorkspaceBackup {
  kind: typeof WORKSPACE_BACKUP_KIND;
  version: number;
  exportedAt: number;
  counts: WorkspaceBackupCounts;
  workspace: {
    families: SavedFamily[];
    tabs: FamilyTab[];
    activeTabId: string | null;
  };
  genomics: LibraryBackupSection;
}

export interface WorkspaceBackupInput {
  families: SavedFamily[];
  tabs: FamilyTab[];
  activeTabId: string | null;
  genomics: LibraryBackupSection;
  now?: number;
}

export type WorkspaceBackupRead =
  | { status: 'ok'; backup: WorkspaceBackup; warnings: string[] }
  | { status: 'error'; error: string };

export function createWorkspaceBackup(input: WorkspaceBackupInput): WorkspaceBackup {
  const genomics = input.genomics;
  const counts: WorkspaceBackupCounts = {
    families: input.families.length,
    tabs: input.tabs.length,
    ...libraryBackupCounts(genomics),
  };
  return {
    kind: WORKSPACE_BACKUP_KIND,
    version: WORKSPACE_BACKUP_VERSION,
    exportedAt: input.now ?? Date.now(),
    counts,
    workspace: {
      families: input.families,
      tabs: input.tabs,
      activeTabId: input.activeTabId,
    },
    genomics,
  };
}

/** The counts a backup actually holds, recomputed from its content. */
export function workspaceBackupCounts(backup: {
  workspace: { families: unknown[]; tabs: unknown[] };
  genomics: LibraryBackupSection;
}): WorkspaceBackupCounts {
  return {
    families: backup.workspace.families.length,
    tabs: backup.workspace.tabs.length,
    ...libraryBackupCounts(backup.genomics),
  };
}

/** The name a backup downloads as: the format plus the day it was made. */
export function workspaceBackupFileName(now: number = Date.now()): string {
  return `genped-workspace-backup-${new Date(now).toISOString().slice(0, 10)}.json`;
}

/** The sentence refusing an oversized backup file, or null when it fits. */
export function backupTooLarge(
  name: string,
  size: number,
  limit: number = MAX_BACKUP_BYTES,
): string | null {
  if (size <= limit) return null;
  return `“${name}” is ${formatImportBytes(size)}, larger than the ${formatImportBytes(
    limit,
  )} a workspace backup may be. Restore fewer datasets at a time.`;
}

/** A paint between chunks: a macrotask, so the browser can actually render. */
export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export interface SerializeBackupOptions {
  chunkSize?: number;
  yieldToUi?: () => Promise<void>;
  onProgress?: (progress: BackupProgress) => void;
}

async function stringifyRows<T>(
  rows: readonly T[],
  chunkSize: number,
  yieldToUi: () => Promise<void>,
): Promise<string> {
  if (rows.length <= chunkSize) {
    return rows.map((row) => JSON.stringify(row)).join(',');
  }
  const parts: string[] = [];
  for (let index = 0; index < rows.length; index += chunkSize) {
    const end = Math.min(rows.length, index + chunkSize);
    for (let cursor = index; cursor < end; cursor += 1) {
      parts.push(JSON.stringify(at(rows, cursor)));
    }
    await yieldToUi();
  }
  return parts.join(',');
}

async function serializeDataset(
  dataset: LibraryDatasetBackup,
  chunkSize: number,
  yieldToUi: () => Promise<void>,
): Promise<string> {
  const parts = [
    '{"record":',
    JSON.stringify(dataset.record),
    ',"calls":[',
    await stringifyRows(dataset.calls, chunkSize, yieldToUi),
    '],"markers":[',
    await stringifyRows(dataset.markers, chunkSize, yieldToUi),
    ']',
  ];
  if (dataset.chartRows) {
    parts.push(
      ',"chartRows":{"scope":',
      JSON.stringify(dataset.chartRows.scope),
      ',"calls":[',
      await stringifyRows(dataset.chartRows.calls, chunkSize, yieldToUi),
      '],"markers":[',
      await stringifyRows(dataset.chartRows.markers, chunkSize, yieldToUi),
      ']}',
    );
  }
  parts.push('}');
  return parts.join('');
}

/**
 * Turn a backup into its JSON text in chunks.
 *
 * The genomic rows dominate the file, so they are stringified a chunk at a
 * time with a paint in between; one `JSON.stringify` of a 250k-call backup
 * would block the page for the whole write.
 */
export async function serializeWorkspaceBackup(
  backup: WorkspaceBackup,
  options: SerializeBackupOptions = {},
): Promise<string> {
  const chunkSize = Math.max(1, options.chunkSize ?? CHUNK_ROWS);
  const paint = options.yieldToUi ?? yieldToUi;
  const parts: string[] = [
    '{"kind":',
    JSON.stringify(backup.kind),
    ',"version":',
    String(backup.version),
    ',"exportedAt":',
    String(backup.exportedAt),
    ',"counts":',
    JSON.stringify(backup.counts),
    ',"workspace":',
    JSON.stringify(backup.workspace),
    ',"genomics":{"datasets":[',
  ];
  const total = backup.genomics.datasets.length;
  for (let index = 0; index < total; index += 1) {
    const dataset = at(backup.genomics.datasets, index);
    if (index > 0) parts.push(',');
    parts.push(await serializeDataset(dataset, chunkSize, paint));
    options.onProgress?.({
      label: `Writing “${dataset.record.name}”`,
      done: index + 1,
      total,
    });
    if (index + 1 < total) await paint();
  }
  parts.push('],"attachments":', JSON.stringify(backup.genomics.attachments), '}}');
  return parts.join('');
}

function error(error: string): WorkspaceBackupRead {
  return { status: 'error', error };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate one parsed backup.
 *
 * The workspace sections run through the same readers storage uses
 * (`readFamilyStore`, `readTabs`), so a backup is held to exactly the rules a
 * stored workspace is: over-cap charts and entries this build cannot read are
 * refused rather than silently dropped. The genomic section has its own
 * reader. Counts are checked last: a truncated or edited file that still
 * parses is caught by the mismatch.
 */
export function readWorkspaceBackup(raw: unknown): WorkspaceBackupRead {
  if (!isRecord(raw)) return error('This file is not a GenPed workspace backup.');
  if (raw.kind !== WORKSPACE_BACKUP_KIND) {
    return error(
      typeof raw.kind === 'string'
        ? `This file is a “${raw.kind}” file, not a GenPed workspace backup.`
        : 'This file is not a GenPed workspace backup.',
    );
  }
  if (raw.version !== WORKSPACE_BACKUP_VERSION) {
    if (typeof raw.version !== 'number') {
      return error('The backup has no readable format version.');
    }
    if (raw.version > WORKSPACE_BACKUP_VERSION) {
      return error(
        `This backup uses format v${raw.version}, but this GenPed reads v${WORKSPACE_BACKUP_VERSION}. Update GenPed to restore it.`,
      );
    }
    return error(
      `This backup uses format v${raw.version}, which this GenPed no longer reads (it reads v${WORKSPACE_BACKUP_VERSION}).`,
    );
  }
  if (!isRecord(raw.workspace)) return error('The backup has no workspace section.');
  const workspace = raw.workspace;
  if (!Array.isArray(workspace.families)) {
    return error('The backup’s saved-charts section is missing.');
  }
  if (!Array.isArray(workspace.tabs)) {
    return error('The backup’s open-tabs section is missing.');
  }
  const familyIds = new Set<string>();
  for (const entry of workspace.families) {
    if (!isRecord(entry) || typeof entry.id !== 'string') continue;
    if (familyIds.has(entry.id)) {
      return error(`The backup repeats saved chart id “${entry.id}”. Nothing was restored.`);
    }
    familyIds.add(entry.id);
  }
  const familyRead = readFamilyStore(
    JSON.stringify({ version: 1, families: workspace.families }),
  );
  if (familyRead.status !== 'ok') {
    return error('The backup’s saved-charts section is damaged. Nothing was restored.');
  }
  if (familyRead.tooMany || familyRead.dropped) {
    return error(
      'The backup holds saved charts this build cannot read (damaged, or past the person cap). Nothing was restored.',
    );
  }
  const tabIds = new Set<string>();
  for (const entry of workspace.tabs) {
    if (!isRecord(entry) || typeof entry.id !== 'string') continue;
    if (tabIds.has(entry.id)) {
      return error(`The backup repeats open tab id “${entry.id}”. Nothing was restored.`);
    }
    tabIds.add(entry.id);
  }
  const tabsRead = readTabs(JSON.stringify(workspace.tabs));
  if (tabsRead.status !== 'ok') {
    return error('The backup’s open-tabs section is damaged. Nothing was restored.');
  }
  if (tabsRead.tooMany || tabsRead.dropped) {
    return error(
      'The backup holds open tabs this build cannot read (damaged, or past the person cap). Nothing was restored.',
    );
  }
  const library = readLibraryBackup(raw.genomics);
  if (library.status === 'error') return error(library.error);
  const warnings = [...library.warnings];
  let activeTabId =
    typeof workspace.activeTabId === 'string' ? workspace.activeTabId : null;
  if (activeTabId && !tabsRead.tabs.some((tab) => tab.id === activeTabId)) {
    warnings.push('The backup’s active tab is not among its tabs; the current tab stays active.');
    activeTabId = null;
  }
  if (!isRecord(raw.counts)) {
    return error('The backup declares no counts, so it cannot be checked for completeness.');
  }
  const backup: WorkspaceBackup = {
    kind: WORKSPACE_BACKUP_KIND,
    version: WORKSPACE_BACKUP_VERSION,
    exportedAt:
      typeof raw.exportedAt === 'number' && Number.isFinite(raw.exportedAt)
        ? raw.exportedAt
        : 0,
    counts: raw.counts as unknown as WorkspaceBackupCounts,
    workspace: {
      families: familyRead.store.families,
      tabs: tabsRead.tabs,
      activeTabId,
    },
    genomics: library.section,
  };
  const counts = workspaceBackupCounts(backup);
  for (const key of Object.keys(counts) as (keyof WorkspaceBackupCounts)[]) {
    const declared = raw.counts[key];
    if (declared !== counts[key]) {
      return error(
        `The backup is incomplete: it declares ${String(declared)} ${key} but holds ${counts[key]}. Nothing was restored.`,
      );
    }
  }
  return { status: 'ok', backup, warnings };
}

/** Validate backup text, with a sentence for anything that is not one. */
export function parseWorkspaceBackup(text: string): WorkspaceBackupRead {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return error('This file is not valid JSON, so it is not a GenPed workspace backup.');
  }
  return readWorkspaceBackup(raw);
}

/** The saved-chart library a backup carries, as the merge expects it. */
export function backupFamilyStore(backup: WorkspaceBackup): FamilyStore {
  return { version: 1, families: backup.workspace.families, activeId: null };
}

/**
 * Merge a backup's saved charts into the current library.
 *
 * Same rule as every other library write: last writer wins by `updatedAt`,
 * and a tombstone (a chart deleted here) still suppresses a copy that is not
 * newer than the deletion. Nothing is removed.
 */
export function mergeWorkspaceFamilies(
  current: FamilyStore,
  backup: WorkspaceBackup,
): FamilyStore {
  return mergeFamilyStores(current, backupFamilyStore(backup));
}

export interface TabMergeResult {
  tabs: FamilyTab[];
  added: number;
  /** Same tab id, replaced because the local copy had no unsaved edits. */
  replaced: number;
  /** Same tab id kept: the local copy is dirty, or already matches. */
  kept: number;
}

/**
 * Merge a backup's open tabs.
 *
 * The cross-window write-path rule, reused: a tab with unsaved edits is never
 * overwritten, a clean tab adopts the backup's copy, local-only tabs stay, and
 * backup-only tabs are appended. A backup tab whose id is dirty locally is
 * skipped, which the confirmation reports as kept.
 */
export function mergeWorkspaceTabs(
  current: FamilyTab[],
  backup: WorkspaceBackup,
): TabMergeResult {
  const tabs = mergeTabsForPersist(current, backup.workspace.tabs);
  const currentById = new Map(current.map((tab) => [tab.id, tab]));
  const mergedById = new Map(tabs.map((tab) => [tab.id, tab]));
  let added = 0;
  let replaced = 0;
  let kept = 0;
  for (const incoming of backup.workspace.tabs) {
    const mine = currentById.get(incoming.id);
    if (!mine) {
      added += 1;
      continue;
    }
    const merged = mergedById.get(incoming.id);
    if (merged !== undefined && merged !== mine && !isTabDirty(mine)) replaced += 1;
    else kept += 1;
  }
  return { tabs, added, replaced, kept };
}

export interface WorkspaceRestorePreview {
  families: { added: number; updated: number; kept: number };
  tabs: TabMergeResult;
  library: LibraryBackupCounts;
}

/**
 * What a restore would do, computed the same way the restore itself does, so
 * the confirmation cannot promise one thing and the write do another.
 */
export function previewWorkspaceRestore(
  current: FamilyStore,
  currentTabs: FamilyTab[],
  backup: WorkspaceBackup,
): WorkspaceRestorePreview {
  const currentById = new Map(current.families.map((family) => [family.id, family]));
  const merged = mergeWorkspaceFamilies(current, backup);
  const mergedById = new Map(merged.families.map((family) => [family.id, family]));
  let added = 0;
  let updated = 0;
  let kept = 0;
  for (const incoming of backup.workspace.families) {
    const mine = currentById.get(incoming.id);
    if (!mine) {
      // A tombstone may still suppress it, in which case nothing comes back.
      if (mergedById.has(incoming.id)) added += 1;
      continue;
    }
    if (incoming.updatedAt > mine.updatedAt && mergedById.has(incoming.id)) updated += 1;
    else kept += 1;
  }
  return {
    families: { added, updated, kept },
    tabs: mergeWorkspaceTabs(currentTabs, backup),
    library: libraryBackupCounts(backup.genomics),
  };
}
