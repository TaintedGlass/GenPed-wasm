/**
 * The Genomics workspace: genome → chromosome → region → gene → marker.
 *
 * The five levels are one filter chain rather than five screens: a chromosome
 * click, a coordinate window and a gene group all narrow the same query, and the
 * breadcrumb always shows where you are so stepping back is one action.
 */
import { useEffect, useRef, useState } from 'react';
import { EMPTY_FILTER, filterPath, genotypeDistribution, type GenomicFilter } from '../genomics/filters';
import { runQuery } from '../genomics/store';
import { EXPORT_LIMIT, viewToCsv } from '../genomics/csv';
import { PAGE_SIZE, type GenomicsApi } from '../genomics/useGenomics';
import { downloadText, slug } from '../utils/export';
import { plural } from '../utils/plural';
import { WorkspaceInfo } from './WorkspaceInfo';
import { IconX } from './icons';
import type { Person } from '../types/genetics';
import { callGenotype, isObservedCall } from '../types/genomics';
import { GenomicFilterBar, GenomicLegend, MarkerDetail, GxEmpty } from './GenomicControls';
import { MarkerTable } from './MarkerTable';
import { useMarkerRead } from './useMarkerRead';
import { QcPanel } from './QcPanel';
import { MendelianPanel } from './MendelianPanel';
import { CatalogueGenes } from './CatalogueGenes';
import { DatasetLibrary } from './DatasetLibrary';
import { checkQuality, EMPTY_QC, type QcReport } from '../genomics/qc';
import { checkMendel, EMPTY_MENDELIAN, type MendelianReport } from '../genomics/mendelian';
import { queueImportIntent } from './importIntent';

/**
 * How many rows the quality checks read. Wide enough for a whole exome on one
 * chromosome, small enough to stay synchronous; past this the panel says it saw
 * part of the dataset instead of pretending otherwise.
 * ponytail: raise only with a streamed sweep — a bigger cap here just stalls the tab.
 */
const QC_LIMIT = 20_000;

interface Props {
  api: GenomicsApi;
  persons: Person[];
  onOpenImport: () => void;
  /** Chart titles by workbench id, so the library can name an attachment. */
  chartTitles?: Record<string, string>;
  /** Workbench ids still held by an open tab or saved family. */
  liveScopes?: string[];
}

export function GenomeWorkspace({
  api,
  persons,
  onOpenImport,
  chartTitles,
  liveScopes,
}: Props) {
  const [openMarker, setOpenMarker] = useState<string | null>(null);
  const [qc, setQc] = useState<QcReport>(EMPTY_QC);
  const [qcError, setQcError] = useState<string | null>(null);
  const [mendel, setMendel] = useState<MendelianReport>(EMPTY_MENDELIAN);
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoError, setDemoError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  /** The chart this workspace is showing now, readable from an in-flight callback. */
  const scopeRef = useRef(api.scope);
  scopeRef.current = api.scope;

  /**
   * The two effects below are keyed on what they actually read, not on the
   * identity of the objects that carry it.
   *
   * The parent hands down a fresh persons array on every render, and a dataset
   * record can be rebuilt with the same content. Keyed on those objects, every
   * unrelated render re-ran a sweep of up to QC_LIMIT rows on the main thread.
   * These strings change only when a check would compute something different:
   * the person fields the checks read (id, sex, parent links) and the dataset
   * the rows came from.
   */
  const personsKey = persons
    .map(
      (person) =>
        `${person.id}:${person.label}:${person.sex}:${person.mother_id ?? ''}:${person.father_id ?? ''}`,
    )
    .join('|');
  const datasetKey = api.dataset
    ? `${api.dataset.id}:${api.dataset.importedAt}:${api.dataset.markerCount}:${api.dataset.callCount}:${api.dataset.assembly ?? ''}`
    : '';
  const labelOf = (id: string) => persons.find((person) => person.id === id)?.label ?? id;

  // A marker id belongs to one dataset: after a chart or dataset switch the
  // old id names nothing, and its detail would sit under a new table. Keyed
  // on the scope too: two charts can attach the same dataset (same key), but
  // the marker detail belongs to the chart that opened it.
  useEffect(() => {
    setOpenMarker(null);
  }, [datasetKey, api.scope]);

  // The checks below are synchronous-on-arrival per dataset and chart: clear
  // the previous chart's reports before the new query resolves, or they sit
  // under the new dataset's heading (and a chart with no dataset would keep
  // them forever).
  useEffect(() => {
    setQc(EMPTY_QC);
    setMendel(EMPTY_MENDELIAN);
    setQcError(null);
  }, [datasetKey, api.scope]);

  // The bundled-sample read and the export belong to the chart that started
  // them. This component stays mounted across chart switches, so their busy
  // and failure state must not be shown under the next chart (C9-6).
  useEffect(() => {
    setDemoBusy(false);
    setDemoError(null);
    setExportError(null);
  }, [api.scope]);

  // Quality checks over the whole dataset, not the current filter: a sample's
  // heterozygosity is not a property of the chromosome you happen to be viewing.
  useEffect(() => {
    let cancelled = false;
    void runQuery(api.store, EMPTY_FILTER, { limit: QC_LIMIT })
      .then((result) => {
        if (cancelled) return;
        const partial = result.truncated || result.total > result.rows.length;
        setQcError(null);
        setQc(
          checkQuality(result.rows, persons, {
            truncated: partial,
            assembly: api.dataset?.assembly ?? null,
            labelOf,
          }),
        );
        setMendel(checkMendel(result.rows, persons, { partial }));
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setQc(EMPTY_QC);
        setMendel(EMPTY_MENDELIAN);
        setQcError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
    // Keyed on personsKey/datasetKey: the objects themselves are rebuilt often
    // without changing anything the checks read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api.store, datasetKey, personsKey]);

  // A marker switch must never show the previous marker's rows: the hook ties
  // the reply to the marker it answered for.
  const markerRead = useMarkerRead(api.store, openMarker, datasetKey);
  const markerRows = markerRead.rows;
  const markerTotal = markerRead.total;
  const markerError = markerRead.error;

  /**
   * The bundled sample goes through the same parser and sample mapping as a
   * user's file. It is a way in, not a separate, privileged data path.
   */
  const exploreSample = async () => {
    // The read and the import are chart-scoped: a switch while they run must
    // not show their outcome on the chart now in front.
    const askedFor = api.scope;
    setDemoBusy(true);
    setDemoError(null);
    try {
      const response = await fetch(`${import.meta.env.BASE_URL}demo/genomics-sample.csv`);
      if (!response.ok) {
        throw new Error(`The bundled sample could not be read (${response.status}).`);
      }
      const text = await response.text();
      const file = new File([text], 'genomics-sample.csv', { type: 'text/csv' });
      const report = await api.beginImport(file);
      if (scopeRef.current !== askedFor) return;
      if (!report.ok) {
        setDemoError(report.message);
        return;
      }
      queueImportIntent({ step: 4, mapSamplesToFirstPeople: true });
      onOpenImport();
    } catch (cause) {
      if (scopeRef.current !== askedFor) return;
      setDemoError(cause instanceof Error ? cause.message : 'The bundled sample could not be read.');
    } finally {
      // This component's own flag: always cleared, whichever chart is shown.
      setDemoBusy(false);
    }
  };

  /**
   * An import made before charts had their own workbench. It has to be offered
   * in the empty state too: a chart with no dataset of its own is exactly the
   * chart that could want it.
   */
  const legacyNotice = api.legacy ? (
    <div className="gx-notice" role="status">
      <div>
        <strong>An earlier import belongs to no chart yet</strong>
        <ul>
          <li>
            {api.legacy.dataset.name}: {plural(api.legacy.calls, 'call')} for{' '}
            {plural(api.legacy.dataset.individuals.length, 'person', 'people')}, imported before each chart kept its
            own genomic workbench.
          </li>
          <li>
            Attaching it makes this chart read those calls, and leaves every other chart alone. They
            were mapped to the person ids of whichever chart imported them, so check the sample
            mapping before you rely on them.
          </li>
        </ul>
      </div>
      <button type="button" className="small-button" onClick={() => void api.adoptLegacy()}>
        Attach to this chart
      </button>
    </div>
  ) : null;

  if (!api.dataset) {
    // A chart switch and the first read leave `dataset` null while the stored
    // calls are read back, and a failed read leaves it null for good. `loadMs`
    // is only set by a completed read, so it separates "still reading" from
    // "nothing stored": neither may render as "no dataset" (C9-1).
    const metaPending = api.loadMs === null && !api.error;
    const emptyTitle = metaPending
      ? 'Reading this chart’s genomic dataset…'
      : api.error
        ? 'The genomic dataset could not be read'
        : api.library.length > 0
          ? 'No dataset is attached to this chart'
          : 'No genomic dataset is loaded';
    const emptyHint = metaPending
      ? 'The stored calls for this chart are being read back.'
      : api.error
        ? 'The read failed, so whether a dataset is attached is unknown. Retry, or import a dataset.'
        : api.library.length > 0
          ? 'Attach a stored dataset above with this chart’s own sample mapping, or import a new one. The pedigree keeps working exactly as it does now.'
          : 'Start from a template or the bundled sample, or import genotype data. The pedigree keeps working exactly as it does now.';
    return (
      <section className="gx-workspace" aria-label="Genomics">
        <header className="gx-workspace-head">
          <div className="gx-workspace-title">
            <h2>Genomics</h2>
            <WorkspaceInfo kind="genomics" />
          </div>
        </header>
        {api.error && (
          <p className="gx-error" role="alert">
            The genomic dataset could not be read: {api.error}{' '}
            <button type="button" className="text-button" onClick={() => void api.refresh()}>
              Retry
            </button>
          </p>
        )}
        {api.libraryError && (
          <p className="gx-error" role="alert">
            The dataset library could not be read: {api.libraryError}{' '}
            <button type="button" className="text-button" onClick={() => void api.refreshLibrary()}>
              Retry
            </button>
          </p>
        )}
        {legacyNotice}
        {api.library.length > 0 && (
          <DatasetLibrary
            api={api}
            onOpenImport={onOpenImport}
            chartTitles={chartTitles}
            liveScopes={liveScopes}
          />
        )}
        <GxEmpty
          title={emptyTitle}
          hint={emptyHint}
          action={
            <div className="gx-empty-actions">
              <button type="button" className="primary-button" onClick={onOpenImport}>
                Import genotype data
              </button>
              <button
                type="button"
                className="small-button"
                onClick={() => {
                  queueImportIntent({ step: 2, template: 'wide' });
                  onOpenImport();
                }}
              >
                Use a template
              </button>
              <button
                type="button"
                className="small-button"
                onClick={() => void exploreSample()}
                disabled={demoBusy}
              >
                {demoBusy ? 'Reading sample…' : 'Explore sample data'}
              </button>
              {demoError && <p className="gx-error gx-empty-error">{demoError}</p>}
            </div>
          }
        />
      </section>
    );
  }

  const filter: GenomicFilter = { ...api.filter, individualId: null };
  const path = filterPath(filter);

  /**
   * Write the view as it stands: the same filter, the same sort, the same
   * columns. The query is re-run at a larger page size rather than reading the
   * rows already on screen, so the file holds the matching calls and not just
   * the page the user happened to be on. The header lines say how many matched,
   * because a CSV outlives the screen that produced it.
   */
  const exportView = async () => {
    setExportError(null);
    try {
      const result = await runQuery(api.store, filter, {
        limit: EXPORT_LIMIT,
        sortKey: api.sort.key,
        sortDir: api.sort.dir,
      });
      const csv = viewToCsv({
        rows: result.rows,
        filter,
        total: result.total,
        datasetName: api.dataset?.name ?? null,
        sort: `${api.sort.key} ${api.sort.dir}`,
        labelOf,
      });
      const base = (api.dataset?.name ?? 'genped').replace(/\.[a-z0-9]+$/i, '');
      downloadText(`${slug(base)}-view.csv`, csv, 'text/csv');
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error));
    }
  };
  const totalMarkers = api.dataset.markerCount;
  // VCF is an acronym and stays upper-case; wide/long are ordinary words, and
  // the import wizard already calls them "wide layout"/"long layout".
  const formatLabel = api.dataset.format === 'vcf' ? 'VCF' : `${api.dataset.format} layout`;
  const largestChromosome = Math.max(...api.dataset.chromosomeCounts.map((entry) => entry.count), 1);
  const activeFilterNames: string[] = [];
  if (filter.chromosome) activeFilterNames.push(`chromosome ${filter.chromosome}`);
  if (filter.gene) activeFilterNames.push(`gene ${filter.gene}`);
  if (filter.positionFrom !== null || filter.positionTo !== null) activeFilterNames.push('position range');
  if (filter.genotype) activeFilterNames.push(`genotype ${filter.genotype}`);
  if (filter.status !== 'Any') activeFilterNames.push(`call status ${filter.status}`);
  if (filter.search.trim()) activeFilterNames.push(`search “${filter.search.trim()}”`);
  const emptyHint =
    activeFilterNames.length > 0
      ? `Widen or clear the active filter${activeFilterNames.length === 1 ? '' : 's'}: ${activeFilterNames.join(', ')}.`
      : 'No records match the current view.';
  // A re-import of the same file still produces diff lines (0 added, 0 removed,
  // …): the heading must not claim a change the counts do not show. A truncated
  // comparison cannot prove nothing changed, so it keeps the plain heading.
  const importDiff = api.lastImport?.diff;
  const importUnchanged =
    importDiff !== undefined &&
    !importDiff.truncated &&
    importDiff.callsBefore > 0 &&
    importDiff.callsGained === 0 &&
    importDiff.callsLost === 0 &&
    importDiff.callsChanged === 0 &&
    importDiff.markersGained === 0 &&
    importDiff.markersLost === 0;

  return (
    <section className="gx-workspace" aria-label="Genomics">
      <header className="gx-workspace-head">
        <div>
          <div className="gx-workspace-title">
            <h2>Genomics</h2>
            <WorkspaceInfo kind="genomics" />
          </div>
          <p className="gx-muted">
            {api.dataset.name} · {formatLabel} ·{' '}
            {totalMarkers.toLocaleString()} marker{totalMarkers === 1 ? '' : 's'} ·{' '}
            {api.dataset.callCount.toLocaleString()} call{api.dataset.callCount === 1 ? '' : 's'} ·{' '}
            {api.dataset.assembly ?? 'assembly not stated'}
          </p>
        </div>
        <div className="gx-workspace-actions">
          <button type="button" className="small-button" onClick={onOpenImport}>
            Import genotype data
          </button>
          <button
            type="button"
            className="small-button"
            onClick={() => void exportView()}
            title="Writes every call matching the filters above, in the sort order shown"
          >
            Export view (CSV)
          </button>
          <button
            type="button"
            className="text-button"
            onClick={() => {
              if (
                window.confirm(
                  'Remove the genomic dataset from this chart? The stored copy is only deleted when no other chart uses it.',
                )
              ) {
                void api.clearDataset();
              }
            }}
          >
            Remove dataset
          </button>
        </div>
      </header>

      {exportError && (
        <p className="gx-error" role="alert">
          The view could not be written: {exportError}
        </p>
      )}

      {path.length > 1 && (
        <nav className="gx-breadcrumb" aria-label="Genomic location">
          {path.map((crumb, index) => (
            <span
              key={`${crumb}-${index}`}
              className={index === path.length - 1 ? 'is-current' : undefined}
              aria-current={index === path.length - 1 ? 'location' : undefined}
            >
              {crumb}
              {index < path.length - 1 && <span className="gx-crumb-sep" aria-hidden> / </span>}
            </span>
          ))}
        </nav>
      )}

      {legacyNotice}

      {api.importNotice.length > 0 && (
        <div className="gx-notice" role="status">
          <div>
            <strong>{importUnchanged ? 'Re-imported: no changes' : 'This import changed the dataset'}</strong>
            <ul>
              {api.importNotice.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
          <button type="button" className="text-button" onClick={api.dismissImportNotice}>
            Dismiss
          </button>
        </div>
      )}

      <GenomicFilterBar
        filter={filter}
        chromosomes={api.dataset.chromosomeCounts}
        genes={api.dataset.genes}
        genotypes={api.genotypes}
        onChange={(patch) => api.setFilter(patch)}
        onReset={() => api.resetFilter()}
        showIndividualControls={false}
      />

      {api.dataset.genes.length === 0 && (
        <p className="gx-note">
          This dataset carries no gene annotations, so the gene view is empty. Records stay reachable
          by chromosome and position.
        </p>
      )}

      {/* An unread page is loading, not empty: the query starts only after
          the debounce, and `setPage(null)` follows every dataset change. */}
      <MarkerTable
        rows={api.page?.rows ?? []}
        total={api.page?.total ?? 0}
        offset={api.offset}
        limit={PAGE_SIZE}
        sortKey={api.sort.key}
        sortDir={api.sort.dir}
        onSort={api.setSortKey}
        onPage={api.setOffset}
        onSelectMarker={setOpenMarker}
        selectedMarkerId={openMarker}
        loading={api.loading || api.page === null}
        truncated={Boolean(api.page?.truncated)}
        caption="Marker records across every individual"
        emptyTitle="No record matches these filters"
        emptyHint={emptyHint}
        showIndividual
        individualLabel={labelOf}
      />

      {api.error && <p className="gx-error">{api.error}</p>}

      <GenomicLegend />

      {openMarker && markerError ? (
        // The detail query failed. Showing the normal panel here would read as
        // "no record for this marker", so the error replaces it.
        <section className="gx-marker-detail" aria-label={`Marker ${openMarker}`}>
          <header className="gx-marker-head">
            <h3>{openMarker}</h3>
            <button
              type="button"
              className="icon-button"
              onClick={() => setOpenMarker(null)}
              aria-label="Close marker detail"
            >
              <IconX />
            </button>
          </header>
          <p className="gx-error" role="alert">
            The marker detail could not be read: {markerError}
          </p>
        </section>
      ) : (
        <MarkerDetail
          markerId={openMarker ?? ''}
          rows={markerRows.map((row) => ({
            individualId: row.call.individualId,
            label: labelOf(row.call.individualId),
            genotype: callGenotype(row.call),
            status: row.call.status,
          }))}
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
          slices={genotypeDistribution(markerRows)}
          hasMarkerData={markerRows.length > 0}
          loading={markerRead.loading}
          overlayActive={api.overlay?.markerId === openMarker}
          onHighlight={() => {
            if (openMarker) void api.showMarkerOnPedigree(openMarker);
          }}
          onClearOverlay={api.clearOverlay}
          onClose={() => setOpenMarker(null)}
        />
      )}

      {openMarker && !markerError && markerTotal > markerRows.length && (
        <p className="gx-note" role="status">
          The detail lists only the first {markerRows.length.toLocaleString()} of{' '}
          {markerTotal.toLocaleString()} records for this marker.
        </p>
      )}

      <DatasetLibrary
        api={api}
        onOpenImport={onOpenImport}
        chartTitles={chartTitles}
        liveScopes={liveScopes}
      />

      <details className="gx-checks gx-fold" open>
        <summary className="gx-checks-head">
          <h3>Checks</h3>
          <span className="gx-small gx-muted">sample and pair checks, Mendelian consistency, genes</span>
        </summary>
        {qcError && (
          <p className="gx-error" role="alert">
            The sample and pair checks could not be read: {qcError}
          </p>
        )}
        <QcPanel report={qc} labelOf={labelOf} sites={qc.sites} />
        <MendelianPanel report={mendel} labelOf={labelOf} />

        <CatalogueGenes
          genes={api.dataset.genes}
          onSelectGene={(gene) => api.setFilter({ gene, chromosome: null })}
        />

        <section className="gx-genome" aria-label="Chromosome summary">
          <h3>
            Whole genome <span className="gx-muted">— markers per chromosome</span>
          </h3>
          <ul className="gx-chrom-list">
            {api.dataset.chromosomeCounts.map((entry) => {
              const active = filter.chromosome === entry.chromosome;
              return (
                <li key={entry.chromosome}>
                  <button
                    type="button"
                    className={`gx-chrom-row ${active ? 'is-active' : ''}`}
                    aria-pressed={active}
                    onClick={() =>
                      api.setFilter({ chromosome: active ? null : entry.chromosome, gene: null })
                    }
                  >
                    <span className="gx-chrom-name" title={`Chr ${entry.chromosome}`}>
                      Chr {entry.chromosome}
                    </span>
                    <span
                      className="gx-chrom-bar"
                      style={{ width: `${Math.max(2, (entry.count / largestChromosome) * 100)}%` }}
                      aria-hidden
                    />
                    <span className="gx-chrom-count">{entry.count.toLocaleString()}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      </details>

      {api.dataset.warnings.length > 0 && (
        <details className="gx-warnings">
          <summary>
            {api.dataset.warnings.length} import warning
            {api.dataset.warnings.length === 1 ? '' : 's'}
          </summary>
          <ul>
            {api.dataset.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
