/**
 * The genomic inspector for one selected individual.
 *
 * Mounted inside the existing right-hand inspector, so selecting a person on the
 * chart and reading their markers is one motion. The filter and the page here are
 * local to this panel: switching person or narrowing their markers must never
 * change what the Genomics workspace is showing, and neither touches the solver.
 */
import { useEffect, useState } from 'react';
import { EMPTY_FILTER, genotypeDistribution, type GenomicFilter, type SortDir, type SortKey } from '../genomics/filters';
import { runQuery, type QueryPage } from '../genomics/store';
import { PAGE_SIZE, type GenomicsApi } from '../genomics/useGenomics';
import type { CallRow } from '../types/genomics';
import type { Person } from '../types/genetics';
import { formatPercent } from '../utils/percent';
import { GenomicFilterBar, GenomicLegend, MarkerDetail } from './GenomicControls';
import { MarkerTable } from './MarkerTable';

const DEBOUNCE_MS = 160;

interface Props {
  api: GenomicsApi;
  person: Person;
  onOpenImport: () => void;
}

export function GenomicPanel({ api, person, onOpenImport }: Props) {
  const summary = api.individualSummary(person.id);
  const [filter, setFilterState] = useState<GenomicFilter>({ ...EMPTY_FILTER, individualId: person.id });
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: 'position', dir: 'asc' });
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<QueryPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openMarker, setOpenMarker] = useState<string | null>(null);
  const [markerRows, setMarkerRows] = useState<CallRow[]>([]);
  const [markerError, setMarkerError] = useState<string | null>(null);

  // A different person means a different filter, and a different chart means a
  // different dataset even when the same person id is selected (person ids are
  // local to a chart). Either starts clean rather than carrying one person's or
  // one chart's filters, page and marker detail onto the other.
  useEffect(() => {
    setFilterState({ ...EMPTY_FILTER, individualId: person.id });
    setOffset(0);
    setOpenMarker(null);
    setMarkerRows([]);
    setMarkerError(null);
    // The previous person's page must not stay under the new heading while
    // the debounced query runs.
    setPage(null);
    setError(null);
    setLoading(false);
  }, [person.id, api.scope]);

  useEffect(() => {
    let cancelled = false;
    const handle = window.setTimeout(() => {
      setLoading(true);
      runQuery(api.store, filter, {
        offset,
        limit: PAGE_SIZE,
        sortKey: sort.key,
        sortDir: sort.dir,
      })
        .then((result) => {
          if (cancelled) return;
          setPage(result);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (cancelled) return;
          setError(cause instanceof Error ? cause.message : 'The query failed.');
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [api.store, api.dataset, filter, offset, sort]);

  useEffect(() => {
    if (!openMarker) {
      setMarkerRows([]);
      setMarkerError(null);
      return;
    }
    let cancelled = false;
    setMarkerError(null);
    void runQuery(api.store, { ...EMPTY_FILTER, markerId: openMarker }, { limit: 500 })
      .then((result) => {
        if (!cancelled) setMarkerRows(result.rows);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        // A failed read is not "no record": keep the rows empty but say why,
        // so the detail panel cannot pass an error off as no data.
        setMarkerRows([]);
        setMarkerError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [openMarker, api.store, api.dataset]);

  const labelOf = (id: string) => api.persons.find((candidate) => candidate.id === id)?.label ?? id;

  const setFilter = (patch: Partial<GenomicFilter>) => {
    setOffset(0);
    setFilterState((current) => ({ ...current, ...patch }));
  };

  const setSortKey = (key: SortKey) =>
    setSort((current) =>
      current.key === key
        ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: 'asc' },
    );

  if (!api.dataset) {
    return (
      <section className="panel gx-panel" aria-label="Genomic data">
        <div className="panel-head">
          <h2>Genomic data</h2>
        </div>
        <p className="gx-muted">
          No marker dataset is loaded. Import a genotype table to see {person.label}&apos;s observed
          calls beside the pedigree.
        </p>
        <button type="button" className="small-button" onClick={onOpenImport}>
          Import genotype table
        </button>
      </section>
    );
  }

  const rows = page?.rows ?? [];
  const total = page?.total ?? 0;

  return (
    <section className="panel gx-panel" aria-label={`Genomic data for ${person.label}`}>
      <div className="panel-head">
        <h2>Genomic data</h2>
        <span className="gx-source" title={api.dataset.name}>
          {api.dataset.name}
        </span>
      </div>

      <dl className="gx-summary">
        <div>
          <dt>Markers with data</dt>
          <dd>{summary?.markers.toLocaleString() ?? 0}</dd>
        </div>
        <div>
          <dt>Matching the current filters</dt>
          <dd>{total.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Genotype completeness</dt>
          <dd>{formatPercent(summary?.completeness ?? null, { indicateBelow: false })}</dd>
        </div>
        <div>
          <dt>Reference assembly</dt>
          <dd>{api.dataset.assembly ?? <span className="gx-warn">not stated by the source</span>}</dd>
        </div>
      </dl>

      {summary && summary.markers === 0 && (
        <p className="gx-note">
          This individual has no records in the dataset. That is a missing record, not a negative
          result.
        </p>
      )}

      <GenomicFilterBar
        filter={filter}
        chromosomes={api.dataset.chromosomeCounts}
        genes={api.dataset.genes}
        genotypes={api.genotypes}
        onChange={setFilter}
        onReset={() => {
          setOffset(0);
          setFilterState({ ...EMPTY_FILTER, individualId: person.id });
        }}
        showIndividualControls
      />

      <p className="gx-scope-note">
        Filters apply to {person.label}&apos;s records only; the same person stays selected when you
        switch views.
      </p>

      <MarkerTable
        rows={rows}
        total={total}
        offset={offset}
        limit={PAGE_SIZE}
        sortKey={sort.key}
        sortDir={sort.dir}
        onSort={setSortKey}
        onPage={setOffset}
        onSelectMarker={setOpenMarker}
        selectedMarkerId={openMarker}
        loading={loading}
        caption={`Markers with data for ${person.label}`}
        emptyTitle={
          api.dataset.markerCount === 0
            ? 'The dataset has no marker records'
            : 'No record matches these filters'
        }
        emptyHint={
          api.dataset.markerCount === 0
            ? 'Import a table, or choose another dataset.'
            : 'Widen the filters. A missing record is not a negative result.'
        }
        showIndividual={false}
      />

      {error && <p className="gx-error">{error}</p>}

      <GenomicLegend />

      {markerError && openMarker && (
        <p className="gx-error">
          The calls for this marker could not be read: {markerError}
        </p>
      )}

      <MarkerDetail
        markerId={openMarker ?? ''}
        rows={markerRows.map((row) => ({
          individualId: row.call.individualId,
          label: labelOf(row.call.individualId),
          genotype: row.call.genotype,
          status: row.call.status,
        }))}
        slices={genotypeDistribution(markerRows)}
        hasMarkerData={markerRows.length > 0}
        locus={
          markerRows[0]?.call
            ? {
                chromosome: markerRows[0].call.chromosome,
                position: markerRows[0].call.position,
                gene: markerRows[0].call.gene,
                phased: markerRows[0].call.phased,
              }
            : null
        }
        overlayActive={api.overlay?.markerId === openMarker}
        onHighlight={() => {
          if (openMarker) void api.showMarkerOnPedigree(openMarker);
        }}
        onClearOverlay={api.clearOverlay}
        onClose={() => setOpenMarker(null)}
      />
    </section>
  );
}
