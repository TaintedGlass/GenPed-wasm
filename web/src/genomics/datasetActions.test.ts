/**
 * The pure decisions behind the library's lifecycle controls: what a size
 * reads as, when a delete may proceed, and which records count as unused.
 */
import { describe, expect, it } from 'vitest';
import type { DatasetAttachment, DatasetRecord } from '../types/genomics';
import { liveWorkbenchScopes, renewWorkbenchLeases } from '../utils/workbench';
import {
  attachedTo,
  canConfirmDelete,
  chartLabel,
  formatBytes,
  holdersLine,
  storageLine,
  storedTotal,
  storedTotalLabel,
  unusedRecords,
} from './datasetActions';

function record(id: string, storedBytes?: number): DatasetRecord {
  return {
    id,
    name: `${id}.csv`,
    format: 'wide',
    assembly: null,
    importedAt: 1,
    markerCount: 1,
    callCount: 1,
    individuals: ['A'],
    chromosomeCounts: [],
    genes: [],
    warnings: [],
    ...(storedBytes === undefined ? {} : { storedBytes }),
  };
}

function attachment(datasetId: string, scope: string): DatasetAttachment {
  return { scope, datasetId, sampleMap: {}, attachedAt: 1 };
}

describe('formatBytes', () => {
  it('reads a recorded size in the largest sensible unit', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(10 * 1024 * 1024)).toBe('10 MB');
  });

  it('says a size was not recorded instead of inventing one', () => {
    expect(formatBytes(undefined)).toBe('size not recorded');
    expect(formatBytes(null)).toBe('size not recorded');
    expect(formatBytes(Number.NaN)).toBe('size not recorded');
  });
});

describe('storageLine', () => {
  it('is silent when the browser said nothing', () => {
    expect(storageLine({ usage: null, quota: null, persisted: null })).toBeNull();
  });

  it('prints what is known, and only what is known', () => {
    expect(storageLine({ usage: 1024, quota: 2048, persisted: false })).toBe(
      '1.0 KB of 2.0 KB used',
    );
    expect(storageLine({ usage: 1024, quota: null, persisted: null })).toBe('1.0 KB used');
    expect(storageLine({ usage: null, quota: 2048, persisted: null })).toBe('2.0 KB available');
  });
});

describe('the attached-delete decision', () => {
  const held = [attachment('ds1', 'chart-a'), attachment('ds1', 'chart-b')];

  it('allows an unattached delete without a detach tick', () => {
    expect(canConfirmDelete([], false)).toBe(true);
  });

  it('refuses an attached delete until detaching is confirmed', () => {
    expect(canConfirmDelete(held, false)).toBe(false);
    expect(canConfirmDelete(held, true)).toBe(true);
  });

  it('names the charts, preferring their titles', () => {
    expect(attachedTo(held, { 'chart-a': 'Family A' })).toBe('2 charts: Family A, chart-b');
    expect(chartLabel('chart-a', { 'chart-a': '  ' })).toBe('chart-a');
  });

  it('does not read inherited keys as chart titles', () => {
    // A plain object would answer titles['constructor'] with a function and
    // throw on .trim(); titles['__proto__'] would answer the prototype.
    expect(chartLabel('constructor', {})).toBe('constructor');
    expect(chartLabel('toString', {})).toBe('toString');
    expect(chartLabel('__proto__', JSON.parse('{"__proto__":"Named"}'))).toBe('Named');
  });

  it('says "also" only when this chart holds the dataset', () => {
    expect(holdersLine(held, { 'chart-a': 'Family A' }, 'chart-a')).toBe(
      'Also attached to 1 chart: chart-b',
    );
    expect(holdersLine(held, { 'chart-a': 'Family A' }, null)).toBe(
      'Attached to 2 charts: Family A, chart-b',
    );
    expect(holdersLine(held, {}, 'chart-a')).toBe('Also attached to 1 chart: chart-b');
    expect(holdersLine([], {}, null)).toBeNull();
  });
});

describe('unused records and their total', () => {
  const records = [record('used', 100), record('unused', 200), record('old')];
  const attachments = { used: [attachment('used', 'chart-a')] };

  it('keeps only records no chart holds', () => {
    expect(unusedRecords(records, attachments).map((entry) => entry.id)).toEqual([
      'unused',
      'old',
    ]);
  });

  it('treats an attachment to a chart nobody holds as orphaned', () => {
    // `used` is attached to chart-a, which no tab or saved family holds any
    // more: the record is collectable once the live holder list is known.
    expect(
      unusedRecords(records, attachments, ['chart-live']).map((entry) => entry.id),
    ).toEqual(['used', 'unused', 'old']);
    expect(
      unusedRecords(records, attachments, ['chart-a']).map((entry) => entry.id),
    ).toEqual(['unused', 'old']);
  });

  it('keeps a dataset attached to a chart open in another window', () => {
    // This window's lists know only its own chart, but the other window's
    // lease says chart-b is open. The merged scopes must protect the record.
    const now = 10_000;
    const leases = renewWorkbenchLeases({}, ['chart-b'], 'window-b', now);
    const crossWindow = { used: [attachment('used', 'chart-b')] };
    expect(
      unusedRecords(records, crossWindow, ['chart-local']).map((entry) => entry.id),
    ).toContain('used');
    expect(
      unusedRecords(records, crossWindow, liveWorkbenchScopes(['chart-local'], leases, now)).map(
        (entry) => entry.id,
      ),
    ).toEqual(['unused', 'old']);
  });

  it('sums recorded sizes and admits when one is missing', () => {
    const total = storedTotal(unusedRecords(records, attachments));
    expect(total).toEqual({ bytes: 200, complete: false });
    expect(storedTotalLabel(total)).toBe('200 B + unrecorded');
    expect(storedTotalLabel(storedTotal([record('a', 2048)]))).toBe('2.0 KB');
  });
});
