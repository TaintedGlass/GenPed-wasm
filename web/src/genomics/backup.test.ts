/**
 * The genomic half of a workspace backup: shape validation and counts.
 *
 * A backup is untrusted JSON from another browser (or a hand-edited file), so
 * the reader must refuse anything a restore could not write safely, and say
 * why in a sentence the user can act on.
 */
import { describe, expect, it } from 'vitest';
import {
  libraryBackupCounts,
  readLibraryBackup,
  type LibraryBackupSection,
} from './backup';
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

function section(patch: Partial<LibraryBackupSection> = {}): LibraryBackupSection {
  return {
    datasets: [{ record: RECORD, calls: [CALL], markers: [MARKER] }],
    attachments: [ATTACHMENT],
    ...patch,
  };
}

describe('the genomic backup section', () => {
  it('accepts a complete section', () => {
    const read = readLibraryBackup(section());
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    expect(read.warnings).toEqual([]);
    expect(read.section.datasets[0]?.record.id).toBe('ds-1');
    expect(read.section.attachments[0]?.scope).toBe('wb-1');
  });

  it('counts chart-rows fallbacks as calls and markers too', () => {
    const counts = libraryBackupCounts(
      section({
        datasets: [
          {
            record: { ...RECORD, callCount: 2 },
            calls: [CALL],
            markers: [MARKER],
            chartRows: { scope: '', calls: [CALL], markers: [MARKER] },
          },
        ],
      }),
    );
    expect(counts).toEqual({ datasets: 1, calls: 2, markers: 2, attachments: 1 });
  });

  it('refuses a section with no dataset or attachment list', () => {
    expect(readLibraryBackup({})).toEqual({
      status: 'error',
      error: 'The backup’s genomic library has no dataset list.',
    });
    expect(readLibraryBackup({ datasets: [] })).toEqual({
      status: 'error',
      error: 'The backup’s genomic library has no attachment list.',
    });
  });

  it('refuses a dataset whose record is missing fields', () => {
    const read = readLibraryBackup(
      section({
        datasets: [
          {
            record: { ...RECORD, format: 'nonsense' as never },
            calls: [],
            markers: [],
          },
        ],
      }),
    );
    expect(read.status).toBe('error');
    if (read.status !== 'error') return;
    expect(read.error).toMatch(/unknown format/);
  });

  it('names the dataset and the row when a call is damaged', () => {
    const read = readLibraryBackup(
      section({
        datasets: [
          {
            record: RECORD,
            calls: [{ ...CALL, status: 'Bogus' } as never],
            markers: [MARKER],
          },
        ],
      }),
    );
    expect(read.status).toBe('error');
    if (read.status !== 'error') return;
    expect(read.error).toMatch(/fixture\.csv/);
    expect(read.error).toMatch(/call 1 has an unknown status/);
  });

  it('refuses a called row with no genotype', () => {
    const { genotype: _genotype, ...withoutGenotype } = CALL as GenotypeCall & {
      genotype?: string;
    };
    const read = readLibraryBackup(
      section({
        datasets: [
          { record: RECORD, calls: [withoutGenotype as GenotypeCall], markers: [MARKER] },
        ],
      }),
    );
    expect(read.status).toBe('error');
    if (read.status !== 'error') return;
    expect(read.error).toMatch(/called but has no genotype/);
  });

  it('refuses duplicate dataset ids and duplicate attachment scopes', () => {
    const duplicateDataset = readLibraryBackup(
      section({
        datasets: [
          { record: RECORD, calls: [CALL], markers: [MARKER] },
          { record: RECORD, calls: [CALL], markers: [MARKER] },
        ],
      }),
    );
    expect(duplicateDataset.status).toBe('error');
    if (duplicateDataset.status === 'error') {
      expect(duplicateDataset.error).toMatch(/repeats id/);
    }
    const duplicateScope = readLibraryBackup(
      section({ attachments: [ATTACHMENT, ATTACHMENT] }),
    );
    expect(duplicateScope.status).toBe('error');
    if (duplicateScope.status === 'error') {
      expect(duplicateScope.error).toMatch(/repeats chart scope/);
    }
  });

  it('warns, but restores, an attachment whose dataset lives outside the backup', () => {
    const read = readLibraryBackup(
      section({ attachments: [{ ...ATTACHMENT, datasetId: 'ds-elsewhere' }] }),
    );
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    expect(read.warnings[0]).toMatch(/outside this backup/);
  });

  it('warns when a record claims more calls than it carries', () => {
    const read = readLibraryBackup(
      section({
        datasets: [{ record: { ...RECORD, callCount: 5 }, calls: [CALL], markers: [MARKER] }],
      }),
    );
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    expect(read.warnings[0]).toMatch(/says 5 calls but carries 1/);
  });
});
