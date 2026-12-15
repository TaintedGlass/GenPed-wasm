/**
 * The Genomics workspace: genome → chromosome → region → gene → marker.
 *
 * The five levels are one filter chain rather than five screens: a chromosome
 * click, a coordinate window and a gene group all narrow the same query, and the
 * breadcrumb always shows where you are so stepping back is one action.
 */
import { useEffect, useState } from 'react';
import { EMPTY_FILTER, filterPath, genotypeDistribution, type GenomicFilter } from '../genomics/filters';
import { runQuery } from '../genomics/store';
import { EXPORT_LIMIT, viewToCsv } from '../genomics/csv';
import { PAGE_SIZE, type GenomicsApi } from '../genomics/useGenomics';
import { downloadText, slug } from '../utils/export';
import { WorkspaceInfo } from './WorkspaceInfo';
import { IconX } from './icons';
import type { CallRow } from '../types/genomics';
import type { Person } from '../types/genetics';
import { GenomicFilterBar, GenomicLegend, MarkerDetail, GxEmpty } from './GenomicControls';
import { MarkerTable } from './MarkerTable';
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
  const [markerRows, setMarkerRows] = useState<CallRow[]>([]);
  const [markerTotal, setMarkerTotal] = useState(0);
  const [markerError, setMarkerError] = useState<string | null>(null);
  const [qc, setQc] = useState<QcReport>(EMPTY_QC);
  const [qcError, setQcError] = useState<string | null>(null);
  const [mendel, setMendel] = useState<MendelianReport>(EMPTY_MENDELIAN);
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoError, setDemoError] = useState<string | null>(null);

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
        `${person.id}:${person.sex}:${person.mother_id ?? ''}:${person.father_id ?? ''}`,
    )
    .join('|');
  const datasetKey = api.dataset
    ? `${api.dataset.id}:${api.dataset.importedAt}:${api.dataset.markerCount}:${api.dataset.callCount}:${api.dataset.assembly ?? ''}`
    : '';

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

  useEffect(() => {
    if (!openMarker) {
      setMarkerRows([]);
      setMarkerTotal(0);
      setMarkerError(null);
      return;
    }
    let cancelled = false;
    setMarkerError(null);
    void runQuery(api.store, { ...EMPTY_FILTER, markerId: openMarker }, { limit: 500 })
      .then((result) => {
        if (cancelled) return;
        setMarkerRows(result.rows);
        setMarkerTotal(result.total);
        setMarkerError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        // A failed read is not "no record": keep the rows and total empty but
        // say why, so the detail panel cannot pass an error off as no data.
        setMarkerRows([]);
        setMarkerTotal(0);
        setMarkerError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [openMarker, api.store, datasetKey]);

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

  const labelOf = (id: string) => persons.find((person) => person.id === id)?.label ?? id;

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
      if (api.scope !== askedFor) return;
      if (!report.ok) {
        setDemoError(report.message);
        return;
      }
      queueImportIntent({ step: 4, mapSamplesToFirstPeople: true });
      onOpenImport();
    } catch (cause) {
      if (api.scope !== askedFor) return;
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
            {api.legacy.dataset.name}: {api.legacy.calls.toLocaleString()} call(s) for{' '}
            {api.legacy.dataset.individuals.length} person(s), imported before each chart kept its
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
    return (
      <section className="gx-workspace" aria-label="Genomics">
        <header className="gx-workspace-head">
          <div className="gx-workspace-title">
            <h2>Genomics</h2>
            <WorkspaceInfo kind="genomics" />
          </div>
        </header>
        {legacyNotice}
        {/* With a stored dataset the way in is to attach it, so the library
            comes before the import actions rather than below them. */}
        <DatasetLibrary
          api={api}
          onOpenImport={onOpenImport}
          chartTitles={chartTitles}
          liveScopes={liveScopes}
        />
        <GxEmpty
          title={
            api.library.length > 0
              ? 'No dataset is attached to this chart'
              : 'No genomic dataset is loaded'
          }
          hint={
            api.library.length > 0
              ? 'Attach a stored dataset above with this chart’s own sample mapping, or import a new one. The pedigree keeps working exactly as it does now.'
              : 'Start from a template or the bundled sample, or import a genotype table with the button above. The pedigree keeps working exactly as it does now.'
          }
          action={
            <div className="gx-empty-actions">
              {api.library.length > 0 && (
                <button type="button" className="primary-button" onClick={onOpenImport}>
                  Import a new dataset
                </button>
              )}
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
      window.alert(
        `The view could not be written: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const totalMarkers = api.dataset.markerCount;
  const largestChromosome = Math.max(...api.dataset.chromosomeCounts.map((entry) => entry.count), 1);

  return (
    <section className="gx-workspace" aria-label="Genomics">
      <header className="gx-workspace-head">
        <div>
          <div className="gx-workspace-title">
            <h2>Genomics</h2>
            <WorkspaceInfo kind="genomics" />
          </div>
          <p className="gx-muted">
            {api.dataset.name} · {api.dataset.format.toUpperCase()} ·{' '}
            {totalMarkers.toLocaleString()} marker{totalMarkers === 1 ? '' : 's'} ·{' '}
            {api.dataset.callCount.toLocaleString()} call{api.dataset.callCount === 1 ? '' : 's'} ·{' '}
            {api.dataset.assembly ?? 'assembly not stated'}
            {api.loadMs === null ? '' : ` · read in ${Math.round(api.loadMs)} ms`}
          </p>
        </div>
        <div className="gx-workspace-actions">
          <button type="button" className="small-button" onClick={onOpenImport}>
            Import another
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
              if (window.confirm('Remove the loaded genomic dataset from this browser?')) {
                void api.clearDataset();
              }
            }}
          >
            Remove dataset
          </button>
        </div>
      </header>

      <nav className="gx-breadcrumb" aria-label="Genomic location">
        {path.map((crumb, index) => (
          <span key={`${crumb}-${index}`} className={index === path.length - 1 ? 'is-current' : undefined}>
            {crumb}
            {index < path.length - 1 && <span className="gx-crumb-sep" aria-hidden> / </span>}
          </span>
        ))}
      </nav>

      {legacyNotice}

      {api.importNotice.length > 0 && (
        <div className="gx-notice" role="status">
          <div>
            <strong>This import changed the dataset</strong>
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

      <DatasetLibrary
          api={api}
          onOpenImport={onOpenImport}
          chartTitles={chartTitles}
          liveScopes={liveScopes}
        />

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
        loading={api.loading}
        truncated={Boolean(api.page?.truncated)}
        caption="Marker records across every individual"
        emptyTitle="No record matches these filters"
        emptyHint="Widen the chromosome, region or gene filter."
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
            genotype: row.call.genotype,
            status: row.call.status,
          }))}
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
          slices={genotypeDistribution(markerRows)}
          hasMarkerData={markerRows.length > 0}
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
