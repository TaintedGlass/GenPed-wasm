import { at } from '../utils/at';
import { describe, expect, it } from 'vitest';
import { csvCell, csvLine, rawCell, viewToCsv, VIEW_COLUMNS } from './csv';
import { EMPTY_FILTER } from './filters';
import { parseGenomicFile, unescapeFormulaGuard } from './import';
import { callGenotype, type CallRow, type GenotypeCall, type Marker, type ObservedGenotypeCall, type UnobservedGenotypeCall } from '../types/genomics';

const identity = {
  id: 'c1',
  scope: 'chart-a',
  individualId: 'p1',
  markerId: 'rs334',
  chromosome: '11',
  position: 5227002,
  gene: 'HBB',
};

const called = (over: Partial<ObservedGenotypeCall> = {}): GenotypeCall => ({
  ...identity,
  status: 'Called',
  genotype: 'AT',
  phased: false,
  quality: 55,
  ...over,
});

const notCalled = (over: Partial<UnobservedGenotypeCall> = {}): GenotypeCall => ({
  ...identity,
  status: 'NoCall',
  quality: null,
  ...over,
});

const row = (call: GenotypeCall = called(), marker: Partial<Marker> = {}): CallRow => ({
  call,
  marker: {
    id: 'rs334',
    rsid: 'rs334',
    chromosome: '11',
    position: 5227002,
    gene: 'HBB',
    ref: 'T',
    alt: 'A',
    assembly: 'GRCh38',
    ...marker,
  },
});

const base = {
  filter: EMPTY_FILTER,
  total: 1,
  datasetName: 'trio.csv',
  sort: 'position asc',
  labelOf: (id: string) => (id === 'p1' ? 'I-1' : id),
};

describe('csvCell', () => {
  it('quotes only what has to be quoted', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
  });

  it('quotes a leading #, so the row is not read back as a comment', () => {
    // rawLine feeds the mapping projection, which is re-parsed by
    // splitRecords: an unquoted `#rs1` first cell made the whole row a comment.
    expect(rawCell('#rs1')).toBe('"#rs1"');
    expect(rawCell('rs#1')).toBe('rs#1');
    expect(rawCell('a,b')).toBe('"a,b"');
  });

  it('round-trips apostrophes written before a guarded leader', () => {
    // A literal `'=x` is written `''=x`, and `''=x` as `'''=x`: unescaping
    // must remove exactly the one apostrophe the guard added.
    for (const value of ["'=x", "''=x", "'@y", "''|z", '=x', '@SUM(A1)']) {
      expect(unescapeFormulaGuard(csvCell(value))).toBe(value);
    }
  });

  it('round-trips apostrophes through the raw projection writer too', () => {
    // The projection written with rawCell is re-parsed by the importer, which
    // strips one apostrophe from a guarded leader. Without the same doubling,
    // a value `'=x` came back as `=x`.
    for (const value of ["'=x", "''=x", "'@y", " '|z", '=x']) {
      expect(unescapeFormulaGuard(rawCell(value))).toBe(value);
    }
  });

  it('neutralises spreadsheet formulas in text but not negative numbers', () => {
    expect(csvCell('=2+5')).toBe("'=2+5");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('|cmd')).toBe("'|cmd");
    expect(csvCell('%cmd')).toBe("'%cmd");
    expect(csvCell(-1)).toBe('-1');
  });

  it('neutralises formulas hidden behind leading blanks or tabs', () => {
    // The guard sits after the blanks (Excel ignores them), and a cell with
    // leading whitespace is quoted so the padding survives a round trip.
    expect(csvCell(' =2+5')).toBe('" \'=2+5"');
    expect(csvCell('\t=cmd')).toBe('"\t\'=cmd"');
  });

  it('keeps header comments on one line', () => {
    const csv = viewToCsv({
      ...base,
      rows: [row()],
      datasetName: 'evil\n# injected,row.csv',
    });
    const lines = csv.split('\n');
    expect(lines[0]).toContain('GenPed genotype view');
    expect(lines[1]).toContain('dataset: evil # injected,row.csv');
    expect(at(lines, 2).startsWith('# filter:')).toBe(true);
  });

  it('writes nothing for a missing value, not the word null', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(0)).toBe('0');
  });

  it('joins cells without a trailing comma', () => {
    expect(csvLine(['a', 'b', 1])).toBe('a,b,1');
  });
});

describe('viewToCsv', () => {
  it('records the filter, the sort and the row counts above the table', () => {
    const csv = viewToCsv({ ...base, rows: [row()], filter: { ...EMPTY_FILTER, gene: 'HBB' } });
    const header = csv.split('\n').slice(0, 6).join('\n');
    expect(header).toContain('# dataset: trio.csv');
    expect(header).toContain('# filter: gene=HBB');
    expect(header).toContain('# sort: position asc');
    expect(header).toContain('# rows: 1 of 1 matching');
  });

  it('writes a column for every column the table shows', () => {
    const csv = viewToCsv({ ...base, rows: [row()] });
    const lines = csv.trimEnd().split('\n');
    expect(lines[lines.length - 2]).toBe(VIEW_COLUMNS.join(','));
    expect(lines[lines.length - 1]).toBe(
      'p1,I-1,rs334,rs334,HBB,11,5227002,T,A,GRCh38,Called,AT,55',
    );
  });

  it('leaves a blank cell when a call has no genotype, and says so in the header', () => {
    const csv = viewToCsv({
      ...base,
      rows: [row(notCalled())],
    });
    expect(csv.trimEnd().split('\n').pop()).toBe(
      'p1,I-1,rs334,rs334,HBB,11,5227002,T,A,GRCh38,NoCall,,',
    );
    expect(csv).toContain('the absence of a call is not the absence of a variant');
  });

  it('says when the file holds only part of what matched', () => {
    const csv = viewToCsv({ ...base, rows: [row()], total: 60_000 });
    expect(csv).toContain('# rows: 1 of 60000 matching');
    expect(csv).toContain('not all of them');
  });

  it('names the dataset when nothing has been imported', () => {
    const csv = viewToCsv({ ...base, rows: [], total: 0, datasetName: null, labelOf: undefined });
    expect(csv).toContain('# dataset: unsaved');
    // No rows, but the header and the columns are still there.
    expect(csv.trimEnd().split('\n').pop()).toBe(VIEW_COLUMNS.join(','));
  });

  it('falls back to the person id when the view has no label for them', () => {
    const csv = viewToCsv({ ...base, rows: [row()], labelOf: undefined });
    expect(csv.trimEnd().split('\n').pop()?.startsWith('p1,p1,rs334')).toBe(true);
  });

  it('round-trips a gene that looks like a spreadsheet formula', () => {
    const csv = viewToCsv({ ...base, rows: [row(called({ gene: '-AS1' }), { gene: '-AS1' })] });
    // The export neutralises it…
    expect(csv).toContain("'-AS1");
    // …and the import must not keep the guard as part of the name.
    const outcome = parseGenomicFile(csv);
    if (!outcome.ok) throw new Error(outcome.error);
    expect(at(outcome.result.markers, 0).gene).toBe('-AS1');
  });

  it('round-trips every guarded leader, not only = + - @', () => {
    // `csvCell` also guards the DDE leaders `|` and `%`; the import must
    // undo those too, or the apostrophe comes back as part of the name.
    for (const gene of ['|AS1', '%AS1', '=AS1', '+AS1', '@AS1']) {
      const csv = viewToCsv({ ...base, rows: [row(called({ gene }), { gene })] });
      expect(csv).toContain(`'${gene}`);
      const outcome = parseGenomicFile(csv);
      if (!outcome.ok) throw new Error(outcome.error);
      expect(at(outcome.result.markers, 0).gene).toBe(gene);
    }
  });

  it('round-trips quotes, LF and CRLF inside a value through the importer', () => {
    // The writer's contract is that its output re-imports unchanged, not just
    // that the written string looks right: an embedded quote and both line
    // endings must survive the quoted field.
    const tricky = 'say "hi"\nsecond line\r\nthird';
    const csv = viewToCsv({ ...base, rows: [row(called({ gene: tricky }), { gene: tricky })] });
    const outcome = parseGenomicFile(csv);
    if (!outcome.ok) throw new Error(outcome.error);
    expect(at(outcome.result.markers, 0).gene).toBe(tricky);
  });

  it('reads back a BOM-prefixed file and a CRLF file', () => {
    const csv = viewToCsv({ ...base, rows: [row()] });
    for (const text of [`\uFEFF${csv}`, csv.replace(/\n/g, '\r\n')]) {
      const outcome = parseGenomicFile(text);
      if (!outcome.ok) throw new Error(outcome.error);
      expect(at(outcome.result.markers, 0).rsid).toBe('rs334');
      expect(callGenotype(at(outcome.result.calls, 0))).toBe('AT');
    }
  });

  it('round-trips the canonical genotype form without doubling it', () => {
    const csv = viewToCsv({ ...base, rows: [row(called({ genotype: 'A/AT' }), { ref: 'A', alt: 'AT' })] });
    const outcome = parseGenomicFile(csv);
    if (!outcome.ok) throw new Error(outcome.error);
    expect(callGenotype(at(outcome.result.calls, 0))).toBe('A/AT');
    // A legacy unseparated two-character call is read as before, not doubled.
    const legacy = parseGenomicFile(
      viewToCsv({ ...base, rows: [row(called({ genotype: 'AG' }), { ref: 'A', alt: 'G' })] }),
    );
    if (!legacy.ok) throw new Error(legacy.error);
    expect(callGenotype(at(legacy.result.calls, 0))).toBe('AG');
  });
});
