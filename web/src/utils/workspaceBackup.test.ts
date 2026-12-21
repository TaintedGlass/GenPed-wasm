/**
 * The whole-workspace backup format: round-trip, refusal, and merge rules.
 *
 * These are the promises the restore dialog makes to the user - what merges,
 * what is kept, and what never comes back - so they are pinned without a
 * browser or a React render.
 */
import { describe, expect, it } from 'vitest';
import {
  createFamily,
  mergeFamilyStores,
  type FamilyStore,
  type SavedFamily,
} from './families';
import { emptyChartState, makeTab, type FamilyTab } from './tabs';
import {
  WORKSPACE_BACKUP_KIND,
  WORKSPACE_BACKUP_VERSION,
  backupTooLarge,
  createWorkspaceBackup,
  mergeWorkspaceFamilies,
  mergeWorkspaceTabs,
  parseWorkspaceBackup,
  previewWorkspaceRestore,
  readWorkspaceBackup,
  serializeWorkspaceBackup,
  workspaceBackupFileName,
  type WorkspaceBackup,
} from './workspaceBackup';
import type { LibraryBackupSection } from '../genomics/backup';
import type {
  DatasetAttachment,
  DatasetRecord,
  GenotypeCall,
  Marker,
} from '../types/genomics';

const RECORD: DatasetRecord = {
  id: 'ds-1',
  name: 'fixture.csv',
  format: 'wide',
  assembly: 'GRCh38',
  importedAt: 1_000,
  markerCount: 1,
  callCount: 1,
  individuals: ['A'],
  chromosomeCounts: [{ chromosome: '17', count: 1 }],
  genes: ['BRCA1'],
  warnings: [],
};

const CALL: GenotypeCall = {
  id: 'call-1',
  scope: 'ds:ds-1',
  markerId: 'rs1',
  individualId: 'A',
  quality: 30,
  chromosome: '17',
  position: 43_044_295,
  gene: 'BRCA1',
  status: 'Called',
  genotype: 'AG',
  phased: false,
};

const MARKER: Marker = {
  id: 'rs1',
  rsid: 'rs1',
  chromosome: '17',
  position: 43_044_295,
  ref: 'A',
  alt: 'G',
  gene: 'BRCA1',
  assembly: 'GRCh38',
};

const ATTACHMENT: DatasetAttachment = {
  scope: 'wb-1',
  datasetId: 'ds-1',
  sampleMap: { A: 'n1' },
  attachedAt: 2_000,
};

function family(name: string, patch: Partial<SavedFamily> = {}): SavedFamily {
  return { ...createFamily({ name, persons: [] }), ...patch };
}

function tab(title: string, patch: Partial<FamilyTab> = {}): FamilyTab {
  return { ...makeTab(emptyChartState(), { title }), ...patch };
}

function library(patch: Partial<LibraryBackupSection> = {}): LibraryBackupSection {
  return {
    datasets: [{ record: RECORD, calls: [CALL], markers: [MARKER] }],
    attachments: [ATTACHMENT],
    ...patch,
  };
}

function backup(
  patch: {
    families?: SavedFamily[];
    tabs?: FamilyTab[];
    genomics?: LibraryBackupSection;
    now?: number;
  } = {},
): WorkspaceBackup {
  return createWorkspaceBackup({
    families: patch.families ?? [family('One')],
    tabs: patch.tabs ?? [tab('One')],
    activeTabId: null,
    genomics: patch.genomics ?? library(),
    now: patch.now ?? 1_000,
  });
}

describe('workspace backup serialization', () => {
  it('round-trips every section through JSON text, chunked', async () => {
    const original = backup();
    const text = await serializeWorkspaceBackup(original, {
      // One row per chunk exercises the chunked writer that a large dataset
      // takes, without a large dataset.
      chunkSize: 1,
      yieldToUi: async () => {},
    });
    const read = parseWorkspaceBackup(text);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    expect(read.backup.kind).toBe(WORKSPACE_BACKUP_KIND);
    expect(read.backup.version).toBe(WORKSPACE_BACKUP_VERSION);
    expect(read.backup.counts).toEqual(original.counts);
    expect(read.backup.workspace.families.map((entry) => entry.id)).toEqual(
      original.workspace.families.map((entry) => entry.id),
    );
    expect(read.backup.workspace.tabs.map((entry) => entry.id)).toEqual(
      original.workspace.tabs.map((entry) => entry.id),
    );
    expect(read.backup.genomics.datasets[0]?.calls).toEqual([CALL]);
    expect(read.backup.genomics.datasets[0]?.markers).toEqual([MARKER]);
    expect(read.backup.genomics.attachments).toEqual([ATTACHMENT]);
  });

  it('reports progress per dataset while writing', async () => {
    const seen: string[] = [];
    await serializeWorkspaceBackup(backup(), {
      chunkSize: 1,
      yieldToUi: async () => {},
      onProgress: (progress) => seen.push(`${progress.done}/${progress.total}`),
    });
    expect(seen).toEqual(['1/1']);
  });

  it('names the file by format and day', () => {
    expect(workspaceBackupFileName(Date.UTC(2026, 11, 22))).toBe(
      'genped-workspace-backup-2026-12-22.json',
    );
  });

  it('refuses a file past the byte cap', () => {
    expect(backupTooLarge('small.json', 10)).toBeNull();
    expect(backupTooLarge('huge.json', 300 * 1024 * 1024)).toMatch(/larger than/);
  });
});

describe('workspace backup validation', () => {
  it('refuses text that is not JSON', () => {
    const read = parseWorkspaceBackup('not a backup');
    expect(read.status).toBe('error');
    if (read.status !== 'error') return;
    expect(read.error).toMatch(/not valid JSON/);
  });

  it('refuses a foreign JSON file', () => {
    const read = readWorkspaceBackup({ hello: 'world' });
    expect(read.status).toBe('error');
    if (read.status !== 'error') return;
    expect(read.error).toMatch(/not a GenPed workspace backup/);
  });

  it('refuses another tool’s backup by name', () => {
    const read = readWorkspaceBackup({ kind: 'other-tool-backup', version: 1 });
    expect(read.status).toBe('error');
    if (read.status !== 'error') return;
    expect(read.error).toMatch(/other-tool-backup/);
  });

  it('refuses a backup written by a newer format', () => {
    const read = readWorkspaceBackup({ ...backup(), version: 2 });
    expect(read.status).toBe('error');
    if (read.status !== 'error') return;
    expect(read.error).toMatch(/format v2/);
    expect(read.error).toMatch(/reads v1/);
  });

  it('refuses a backup with no readable version', () => {
    const read = readWorkspaceBackup({ ...backup(), version: 'one' });
    expect(read.status).toBe('error');
    if (read.status !== 'error') return;
    expect(read.error).toMatch(/no readable format version/);
  });

  it('refuses missing sections', () => {
    expect(readWorkspaceBackup({ ...backup(), workspace: undefined })).toMatchObject({
      status: 'error',
    });
    const noFamilies = backup();
    const read = readWorkspaceBackup({
      ...noFamilies,
      workspace: { ...noFamilies.workspace, families: undefined },
    });
    expect(read.status).toBe('error');
    if (read.status !== 'error') return;
    expect(read.error).toMatch(/saved-charts section is missing/);
  });

  it('refuses saved charts and tabs this build cannot read', () => {
    const badFamily = backup();
    const familyRead = readWorkspaceBackup({
      ...badFamily,
      workspace: { ...badFamily.workspace, families: [42] },
    });
    expect(familyRead.status).toBe('error');
    if (familyRead.status !== 'error') return;
    expect(familyRead.error).toMatch(/saved charts this build cannot read/);

    const badTab = backup();
    const tabRead = readWorkspaceBackup({
      ...badTab,
      workspace: { ...badTab.workspace, tabs: [{ id: 't1', persons: 'nope' }] },
    });
    expect(tabRead.status).toBe('error');
    if (tabRead.status !== 'error') return;
    expect(tabRead.error).toMatch(/open tabs this build cannot read/);
  });

  it('refuses a backup carrying a damaged genomic row', () => {
    const raw = structuredClone(backup());
    raw.genomics.datasets[0]!.calls[0] = { ...CALL, status: 'Bogus' } as never;
    const read = readWorkspaceBackup(raw);
    expect(read.status).toBe('error');
    if (read.status !== 'error') return;
    expect(read.error).toMatch(/unknown status/);
  });

  it('refuses a file whose counts no longer match its content', () => {
    const raw = backup();
    raw.counts.families += 1;
    const read = readWorkspaceBackup(raw);
    expect(read.status).toBe('error');
    if (read.status !== 'error') return;
    expect(read.error).toMatch(/incomplete/);
  });

  it('warns, but loads, when the active tab is not in the backup', () => {
    const raw = backup();
    raw.workspace.activeTabId = 'tab-gone';
    const read = readWorkspaceBackup(raw);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    expect(read.backup.workspace.activeTabId).toBeNull();
    expect(read.warnings.join(' ')).toMatch(/active tab/);
  });
});

describe('workspace restore merge rules', () => {
  const currentStore = (families: SavedFamily[], deleted?: Record<string, number>): FamilyStore => ({
    version: 1,
    families,
    activeId: families[0]?.id ?? null,
    ...(deleted ? { deleted } : {}),
  });

  it('adds new saved charts and updates only a newer copy of an existing one', () => {
    const current = currentStore([
      family('Keep', { id: 'keep' }),
      family('Old', { id: 'old', updatedAt: 100 }),
    ]);
    const incoming = backup({
      families: [
        family('Old, newer', { id: 'old', updatedAt: 200 }),
        family('New', { id: 'new' }),
      ],
    });
    const merged = mergeWorkspaceFamilies(current, incoming);
    expect(merged.families.map((entry) => entry.id).sort()).toEqual(['keep', 'new', 'old']);
    expect(merged.families.find((entry) => entry.id === 'old')?.name).toBe('Old, newer');
    // The active chart stays the one this window had.
    expect(merged.activeId).toBe('keep');
  });

  it('does not resurrect a chart deleted here with a tombstone newer than the backup', () => {
    const current = currentStore([], { old: 500 });
    const merged = mergeWorkspaceFamilies(
      current,
      backup({ families: [family('Old', { id: 'old', updatedAt: 100 })] }),
    );
    expect(merged.families).toEqual([]);
  });

  it('replaces a clean tab, keeps a dirty one, appends new ones and keeps local-only tabs', () => {
    const clean = tab('Clean', { id: 't-clean' });
    // A title edited after opening is an unsaved edit, like any other.
    const dirty = { ...tab('Dirty', { id: 't-dirty' }), title: 'Dirty edited' };
    const localOnly = tab('Local only', { id: 't-local' });
    const incoming = backup({
      tabs: [
        tab('Clean restored', { id: 't-clean' }),
        tab('Dirty restored', { id: 't-dirty' }),
        tab('New', { id: 't-new' }),
      ],
    });
    const result = mergeWorkspaceTabs([clean, dirty, localOnly], incoming);
    expect(result.tabs.map((entry) => entry.id)).toEqual([
      't-clean',
      't-dirty',
      't-local',
      't-new',
    ]);
    expect(result.tabs.find((entry) => entry.id === 't-clean')?.title).toBe('Clean restored');
    expect(result.tabs.find((entry) => entry.id === 't-dirty')?.title).toBe('Dirty edited');
    expect(result).toMatchObject({ added: 1, replaced: 1, kept: 1 });
  });

  it('previews the same counts the restore applies', () => {
    const current = currentStore([
      family('Keep', { id: 'keep' }),
      family('Old', { id: 'old', updatedAt: 100 }),
    ]);
    const currentTabs = [tab('Clean', { id: 't-clean' })];
    const incoming = backup({
      families: [
        family('Old, newer', { id: 'old', updatedAt: 200 }),
        family('New', { id: 'new' }),
      ],
      tabs: [tab('Clean restored', { id: 't-clean' }), tab('New tab', { id: 't-new' })],
    });
    const preview = previewWorkspaceRestore(current, currentTabs, incoming);
    expect(preview.families).toEqual({ added: 1, updated: 1, kept: 0 });
    expect(preview.tabs).toMatchObject({ added: 1, replaced: 1, kept: 0 });
    expect(preview.library).toEqual({
      datasets: 1,
      calls: 1,
      markers: 1,
      attachments: 1,
    });
    // The preview is not a second implementation: the merge agrees with it.
    expect(
      mergeFamilyStores(current, {
        version: 1,
        families: incoming.workspace.families,
        activeId: null,
      }).families,
    ).toHaveLength(3);
  });
});
