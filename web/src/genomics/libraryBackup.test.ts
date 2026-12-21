/**
 * Workspace-library backup and restore on both store backends.
 *
 * The export must carry everything a restore needs (library records, master
 * rows, chart attachments, and the only copy of a pre-library dataset), and
 * the restore must be additive: a second restore keeps what is already there
 * instead of duplicating or overwriting it.
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { applySampleMap, parseGenomicFile } from './import';
import {
  DB_NAME,
  IndexedDbGenomicStore,
  LEGACY_SCOPE,
  MemoryDatabase,
  MemoryGenomicStore,
  runQuery,
} from './store';
import { EMPTY_FILTER } from './filters';
import { at } from '../utils/at';

const CSV = `rsid,chromosome,position,gene,ref,alt,assembly,A,B
rs1,17,43044295,BRCA1,A,G,GRCh38,AG,AA
rs2,13,32340300,BRCA2,C,T,GRCh38,CC,TT`;

async function imported() {
  const outcome = parseGenomicFile(CSV);
  if (!outcome.ok) throw new Error(outcome.error);
  return applySampleMap(outcome.result, { A: 'n1', B: 'n2' }).applied;
}

const META = { name: 'fixture.csv', sampleMap: { A: 'n1', B: 'n2' } };

function deleteDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('delete failed'));
    request.onblocked = () => reject(new Error('delete blocked by an open connection'));
  });
}

describe('the genomic library backup', () => {
  it('restores records, master rows and attachments into a fresh memory store', async () => {
    const source = new MemoryGenomicStore('chart-a', new MemoryDatabase());
    await source.replace(await imported(), META);
    const record = at(await source.listDatasets(), 0);

    const section = await source.exportLibraryForBackup();
    expect(section.datasets).toHaveLength(1);
    expect(section.datasets[0]?.record.id).toBe(record.id);
    expect(section.datasets[0]?.calls).toHaveLength(4);
    expect(section.attachments).toEqual([
      expect.objectContaining({ scope: 'chart-a', datasetId: record.id }),
    ]);

    const target = new MemoryGenomicStore('chart-a', new MemoryDatabase());
    const result = await target.restoreLibraryFromBackup(section);
    expect(result).toEqual({
      datasetsAdded: 1,
      datasetsKept: 0,
      attachmentsAdded: 1,
      attachmentsKept: 0,
      attachmentsSkipped: 0,
    });

    const loaded = await target.load();
    expect(loaded.dataset?.name).toBe('fixture.csv');
    expect(loaded.attachment?.datasetId).toBe(record.id);
    expect(loaded.summaries['n1']?.markers).toBe(2);
    const page = await runQuery(target, EMPTY_FILTER, { limit: 10 });
    expect(page.total).toBe(4);
    const markers = await target.markersByIds(['rs1', 'rs2']);
    expect(markers.get('rs1')?.gene).toBe('BRCA1');
    expect(markers.get('rs2')?.gene).toBe('BRCA2');
  });

  it('keeps existing records and attachments when the same backup is restored twice', async () => {
    const source = new MemoryGenomicStore('chart-a', new MemoryDatabase());
    await source.replace(await imported(), META);
    const section = await source.exportLibraryForBackup();

    const target = new MemoryGenomicStore('chart-a', new MemoryDatabase());
    await target.restoreLibraryFromBackup(section);
    const second = await target.restoreLibraryFromBackup(section);
    expect(second).toEqual({
      datasetsAdded: 0,
      datasetsKept: 1,
      attachmentsAdded: 0,
      attachmentsKept: 1,
      attachmentsSkipped: 0,
    });
    expect(await target.listDatasets()).toHaveLength(1);
    const page = await runQuery(target, EMPTY_FILTER, { limit: 10 });
    expect(page.total).toBe(4);
  });

  it('skips an attachment whose dataset exists nowhere', async () => {
    const section = {
      datasets: [],
      attachments: [
        {
          scope: 'chart-orphan',
          datasetId: 'ds-missing',
          sampleMap: {},
          attachedAt: 1,
        },
      ],
    };
    const target = new MemoryGenomicStore('chart-orphan', new MemoryDatabase());
    const result = await target.restoreLibraryFromBackup(section);
    expect(result.attachmentsSkipped).toBe(1);
    expect(await target.attachmentsFor('ds-missing')).toEqual([]);
  });

  it('restores every chart attachment of one shared dataset', async () => {
    const db = new MemoryDatabase();
    const chartA = new MemoryGenomicStore('chart-a', db);
    await chartA.replace(await imported(), META);
    const record = at(await chartA.listDatasets(), 0);
    const chartB = new MemoryGenomicStore('chart-b', db);
    await chartB.attachDataset(record.id, { A: 'alice', B: 'bob' });

    const section = await chartA.exportLibraryForBackup();
    expect(section.attachments.map((entry) => entry.scope).sort()).toEqual([
      'chart-a',
      'chart-b',
    ]);

    const targetDb = new MemoryDatabase();
    const restoredA = new MemoryGenomicStore('chart-a', targetDb);
    const result = await restoredA.restoreLibraryFromBackup(section);
    expect(result.datasetsAdded).toBe(1);
    expect(result.attachmentsAdded).toBe(2);

    const restoredB = new MemoryGenomicStore('chart-b', targetDb);
    const loadedB = await restoredB.load();
    expect(loadedB.attachment?.datasetId).toBe(record.id);
    expect(loadedB.summaries['alice']?.markers).toBe(2);
    const pageB = await runQuery(restoredB, EMPTY_FILTER, { limit: 10 });
    expect(pageB.total).toBe(4);
  });

  it('carries the only copy of a pre-library dataset', async () => {
    const source = new MemoryGenomicStore(LEGACY_SCOPE, new MemoryDatabase());
    await source.replace(await imported(), META);
    const section = await source.exportLibraryForBackup();
    expect(section.datasets[0]?.chartRows?.scope).toBe(LEGACY_SCOPE);
    expect(section.datasets[0]?.calls).toEqual([]);

    const target = new MemoryGenomicStore(LEGACY_SCOPE, new MemoryDatabase());
    await target.restoreLibraryFromBackup(section);
    const loaded = await target.load();
    expect(loaded.dataset?.name).toBe('fixture.csv');
    const page = await runQuery(target, EMPTY_FILTER, { limit: 10 });
    expect(page.total).toBe(4);
  });

  it('round-trips through IndexedDB', async () => {
    const source = new IndexedDbGenomicStore('chart-idb');
    await source.replace(await imported(), META);
    const record = at(await source.listDatasets(), 0);
    const section = await source.exportLibraryForBackup();
    expect(section.datasets[0]?.markers).toHaveLength(2);
    source.close();
    await deleteDatabase();

    const target = new IndexedDbGenomicStore('chart-idb');
    const result = await target.restoreLibraryFromBackup(section);
    expect(result.datasetsAdded).toBe(1);
    expect(result.attachmentsAdded).toBe(1);
    const loaded = await target.load();
    expect(loaded.dataset?.id).toBe(record.id);
    expect(loaded.attachment?.datasetId).toBe(record.id);
    expect(loaded.summaries['n1']?.markers).toBe(2);
    const page = await runQuery(target, EMPTY_FILTER, { limit: 10 });
    expect(page.total).toBe(4);
    const markers = await target.markersByIds(['rs1']);
    expect(markers.get('rs1')?.gene).toBe('BRCA1');
    const second = await target.restoreLibraryFromBackup(section);
    expect(second).toMatchObject({ datasetsKept: 1, attachmentsKept: 1 });
    target.close();
    await deleteDatabase();
  });
});
