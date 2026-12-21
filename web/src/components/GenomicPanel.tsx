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
import type { Person } from '../types/genetics';
import { callGenotype, isObservedCall } from '../types/genomics';
import { formatPercent } from '../utils/percent';
import { GenomicFilterBar, GenomicLegend, MarkerDetail } from './GenomicControls';
import { MarkerTable } from './MarkerTable';
import { useMarkerRead } from './useMarkerRead';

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
  /** The last completed page, tagged with the query inputs it answers for. */
  const [page, setPage] = useState<{ key: string; result: QueryPage } | null>(null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openMarker, setOpenMarker] = useState<string | null>(null);

  // The inputs a page was read for. A page renders only under the query it
  // answered, so a pending or failed query is never shown as its result.
  const queryKey = JSON.stringify([api.dataset?.id ?? null, filter, offset, sort.key, sort.dir]);

  // A different person means a different filter, and a different chart means a
  // different dataset even when the same person id is selected (person ids are
  // local to a chart). Either starts clean rather than carrying one person's or
  // one chart's filters, page and marker detail onto the other.
  useEffect(() => {
    setFilterState({ ...EMPTY_FILTER, individualId: person.id });
    setOffset(0);
    setOpenMarker(null);
    // The previous person's page must not stay under the new heading while
    // the debounced query runs.
    setPage(null);
    setError(null);
    setPending(true);
  }, [person.id, api.scope]);

  useEffect(() => {
    let cancelled = false;
    // Pending is set before the debounce, not after it: the previous page is
    // stale the moment the inputs change, and the first open has no page yet.
    setPending(true);
    const handle = window.setTimeout(() => {
      runQuery(api.store, filter, {
        offset,
        limit: PAGE_SIZE,
        sortKey: sort.key,
        sortDir: sort.dir,
      })
        .then((result) => {
          if (cancelled) return;
          setPage({ key: queryKey, result });
          setError(null);
        })
        .catch((cause: unknown) => {
          if (cancelled) return;
          // A failed query has no page: keeping the last one would leave old
          // rows on screen under the error as if they answered it.
          setPage(null);
          setError(cause instanceof Error ? cause.message : 'The query failed.');
        })
        .finally(() => {
          if (!cancelled) setPending(false);
        });
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [api.store, api.dataset, filter, offset, sort, queryKey]);

  const markerRead = useMarkerRead(api.store, openMarker, api.dataset);
  const markerRows = markerRead.rows;
  const markerError = markerRead.error;

  const labelOf = (id: string) => api.persons.find((candidate) => candidate.id === id)?.label ?? id;

  const setFilter = (patch: Partial<GenomicFilter>) => {
    setOffset(0);
    setFilterState((current) => ({ ...current, ...patch }));
  };

  const setSortKey = (key: SortKey) => {
    // A new order means a new first page: keeping the offset would show page N
    // of a different ordering.
    setOffset(0);
    setSort((current) =>
      current.key === key
        ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: 'asc' },
    );
  };

  if (!api.dataset) {
    return (
      <section className="panel gx-panel" aria-label="Genomic data">
        <div className="panel-head">
          <h2>Genomic data</h2>
        </div>
        <p className="gx-muted">
          No dataset is loaded. Import genotype data to see {person.label}&apos;s observed calls
          beside the pedigree.
        </p>
        <button type="button" className="small-button" onClick={onOpenImport}>
          Import genotype data
        </button>
      </section>
    );
  }

  const current = page && page.key === queryKey ? page.result : null;
  const rows = current?.rows ?? [];
  const total = current?.total ?? 0;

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
          <dd>{summary ? summary.markers.toLocaleString() : 'No records'}</dd>
        </div>
        <div>
          <dt>Matching the current filters</dt>
          <dd>{pending ? 'Reading…' : current ? total.toLocaleString() : '—'}</dd>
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

      {(!summary || summary.markers === 0) && (
        <p className="gx-note">
          This person has no records in the dataset. That is a missing record, not a negative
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
        loading={pending}
        caption={`Markers with data for ${person.label}`}
        emptyTitle={
          error
            ? 'The query failed'
            : api.dataset.markerCount === 0
              ? 'The dataset has no marker records'
              : summary?.markers === 0
                ? 'No records for this person in the dataset'
                : 'No record matches these filters'
        }
        emptyHint={
          error
            ? 'The error below says why. Change a filter or try again.'
            : api.dataset.markerCount === 0
              ? 'Import a table, or choose another dataset.'
              : summary?.markers === 0
                ? 'The dataset holds no calls for this person. A missing record is not a negative result.'
                : 'Widen the filters. A missing record is not a negative result.'
        }
        showIndividual={false}
      />

      {error && <p className="gx-error">{error}</p>}

      <GenomicLegend />

      <MarkerDetail
        markerId={openMarker ?? ''}
        rows={markerRows.map((row) => ({
          individualId: row.call.individualId,
          label: labelOf(row.call.individualId),
          genotype: callGenotype(row.call),
          status: row.call.status,
        }))}
        slices={genotypeDistribution(markerRows)}
        hasMarkerData={markerRows.length > 0}
        total={markerRead.total}
        loading={markerRead.loading}
        error={markerError}
        locus={
          markerRows[0]?.call
            ? {
                chromosome: markerRows[0].call.chromosome,
                position: markerRows[0].call.position,
                gene: markerRows[0].call.gene,
                phased: isObservedCall(markerRows[0].call) && markerRows[0].call.phased,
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
