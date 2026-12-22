/**
 * Genomic controls shared by the inspector panel and the genomics workspace.
 *
 * Every state is spelled out with a letter as well as a colour, so the legend
 * still reads in greyscale or to a colour-blind eye.
 */
import type { ReactNode } from 'react';
import {
  CALL_STATUSES,
  CALL_STATUS_CODE,
  CALL_STATUS_LABEL,
  type CallStatus,
} from '../types/genomics';
import type { GenomicFilter } from '../genomics/filters';
import { formatGenotype, type GenotypeSlice } from '../genomics/filters';
import { CatalogueNote } from './CatalogueNote';
import { IconCheck, IconReset, IconX } from './icons';

interface FilterBarProps {
  filter: GenomicFilter;
  chromosomes: { chromosome: string; count: number }[];
  genes: string[];
  genotypes: string[];
  onChange: (patch: Partial<GenomicFilter>) => void;
  onReset: () => void;
  showIndividualControls: boolean;
}

export function GenomicFilterBar({
  filter,
  chromosomes,
  genes,
  genotypes,
  onChange,
  onReset,
  showIndividualControls,
}: FilterBarProps) {
  return (
    <div className="gx-filters">
      <label className="gx-field gx-search">
        <span>Search</span>
        <input
          type="search"
          value={filter.search}
          placeholder="rsID, gene, chromosome or position"
          onChange={(event) => onChange({ search: event.target.value })}
        />
      </label>
      <label className="gx-field">
        <span>Chromosome</span>
        <select
          value={filter.chromosome ?? ''}
          onChange={(event) => onChange({ chromosome: event.target.value || null })}
        >
          <option value="">Any</option>
          {chromosomes.map((entry) => (
            <option key={entry.chromosome} value={entry.chromosome}>
              {entry.chromosome} ({entry.count})
            </option>
          ))}
        </select>
      </label>
      <label className="gx-field">
        <span>Gene</span>
        <select
          value={filter.gene ?? ''}
          onChange={(event) => onChange({ gene: event.target.value || null })}
          disabled={genes.length === 0}
        >
          <option value="">Any</option>
          {genes.map((gene) => (
            <option key={gene} value={gene}>
              {gene}
            </option>
          ))}
        </select>
      </label>
      {showIndividualControls && (
        <label className="gx-field">
          <span>Genotype</span>
          <select
            value={filter.genotype ?? ''}
            onChange={(event) => onChange({ genotype: event.target.value || null })}
            disabled={genotypes.length === 0}
          >
            <option value="">Any</option>
            {genotypes.map((genotype) => (
              <option key={genotype} value={genotype}>
                {formatGenotype(genotype)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="gx-field">
        <span>Call status</span>
        <select
          value={filter.status}
          onChange={(event) =>
            onChange({ status: event.target.value as CallStatus | 'Any' })
          }
        >
          <option value="Any">Any</option>
          {CALL_STATUSES.map((status) => (
            <option key={status} value={status}>
              {CALL_STATUS_LABEL[status]}
            </option>
          ))}
        </select>
      </label>
      <div className="gx-field gx-range">
        <span>Position</span>
        <div className="gx-range-row">
          <input
            type="number"
            inputMode="numeric"
            aria-label="Position from"
            placeholder="from"
            value={filter.positionFrom ?? ''}
            onChange={(event) =>
              onChange({
                positionFrom: event.target.value === '' ? null : Number(event.target.value),
              })
            }
          />
          <input
            type="number"
            inputMode="numeric"
            aria-label="Position to"
            placeholder="to"
            value={filter.positionTo ?? ''}
            onChange={(event) =>
              onChange({
                positionTo: event.target.value === '' ? null : Number(event.target.value),
              })
            }
          />
        </div>
      </div>
      <button type="button" className="small-button gx-reset" onClick={onReset}>
        <IconReset />
        Reset filters
      </button>
    </div>
  );
}

export function GenomicLegend({ children }: { children?: ReactNode }) {
  return (
    <div className="gx-legend" role="note" aria-label="Genotype legend">
      <span className="gx-legend-title">Legend</span>
      {CALL_STATUSES.map((status) => (
        <span key={status} className={`gx-legend-item gx-status-${status}`}>
          <span className="gx-code" aria-hidden>
            {CALL_STATUS_CODE[status]}
          </span>
          {CALL_STATUS_LABEL[status]}
        </span>
      ))}
      <span className="gx-legend-note">A shared genotype is evidence, not a diagnosis.</span>
      {children}
    </div>
  );
}

export function statusChip(status: CallStatus, genotype: string | null): ReactNode {
  return (
    <span className={`gx-chip gx-status-${status}`} title={CALL_STATUS_LABEL[status]}>
      <span className="gx-code" aria-hidden>
        {status === 'Called' ? <IconCheck width={12} height={12} /> : CALL_STATUS_CODE[status]}
      </span>
      <span className="gx-chip-text">{genotype ? formatGenotype(genotype) : CALL_STATUS_LABEL[status]}</span>
    </span>
  );
}

interface MarkerDetailProps {
  markerId: string;
  rows: { individualId: string; label: string; genotype: string | null; status: CallStatus }[];
  slices: GenotypeSlice[];
  hasMarkerData: boolean;
  /** Every matching record, when the read was capped: `rows` is the first slice. */
  total?: number;
  /** The marker read is still running: the rows are not the answer yet. */
  loading?: boolean;
  /** The read failed. This is an error, not an empty marker. */
  error?: string | null;
  /**
   * Where the marker sits. The table can hide Position, Gene and Phased on a
   * narrow screen, so the detail repeats them when it is opened.
   */
  locus?: { chromosome: string; position: number; gene: string | null; phased: boolean } | null;
  onHighlight: () => void;
  onClearOverlay: () => void;
  overlayActive: boolean;
  onClose: () => void;
}

export function MarkerDetail({
  markerId,
  rows,
  slices,
  hasMarkerData,
  total,
  loading = false,
  error = null,
  locus,
  onHighlight,
  onClearOverlay,
  overlayActive,
  onClose,
}: MarkerDetailProps) {
  // Nothing selected: the panel is absent, not an empty card with a close button.
  if (!markerId) return null;
  return (
    <section className="gx-marker-detail" aria-label={`Marker ${markerId}`}>
      <header className="gx-marker-head">
        <h3>{markerId}</h3>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Close marker detail">
          <IconX />
        </button>
      </header>
      {locus && (
        <p className="gx-marker-locus gx-small gx-muted">
          <span className="gx-chrom">{locus.chromosome}</span>:{locus.position.toLocaleString()}
          {locus.gene ? ` · ${locus.gene}` : ''}
          {locus.phased ? ' · phased (order not kept)' : ''}
        </p>
      )}
      {error ? (
        <p className="gx-error" role="alert">
          The calls for this marker could not be read: {error}
        </p>
      ) : loading ? (
        <p className="gx-muted" role="status">
          Reading the calls for this marker…
        </p>
      ) : !hasMarkerData ? (
        <p className="gx-muted">No record for this marker in the loaded dataset.</p>
      ) : (
        <>
          <p className="gx-muted">
            {(total ?? rows.length) > rows.length
              ? `Showing the first ${rows.length} of ${(total ?? rows.length).toLocaleString()} person records.`
              : `${rows.length} person record${rows.length === 1 ? '' : 's'}.`}
            {slices.length > 0
              ? ` Called genotypes: ${slices.map((slice) => `${slice.label} ×${slice.count}`).join(', ')}.`
              : ' No called genotype.'}
          </p>
          <ul className="gx-marker-people">
            {rows.map((row) => (
              <li key={row.individualId}>
                <span className="gx-person">{row.label}</span>
                {statusChip(row.status, row.genotype)}
              </li>
            ))}
          </ul>
          <div className="gx-marker-actions">
            <button type="button" className="small-button" onClick={onHighlight}>
              Highlight in pedigree
            </button>
            {overlayActive && (
              <button type="button" className="text-button" onClick={onClearOverlay}>
                Clear overlay
              </button>
            )}
          </div>
          <CatalogueNote rs={markerId} />
        </>
      )}
    </section>
  );
}

export function CountFooter({
  shown,
  total,
  loading,
  extra,
}: {
  shown: number;
  total: number;
  loading: boolean;
  extra?: string;
}) {
  return (
    <div className="gx-count" role="status" aria-live="polite">
      {loading ? (
        <span>Reading records…</span>
      ) : total === 0 ? (
        // Nothing is being hidden by a count: "0 of 0" reads like a filter
        // result even when the individual simply has no records.
        <span>No records to show</span>
      ) : (
        <span>
          Showing {shown} of {total.toLocaleString()} matching record{total === 1 ? '' : 's'}
        </span>
      )}
      {extra && <span className="gx-count-extra">· {extra}</span>}
    </div>
  );
}

/** `action` sits inside the panel it belongs to: an empty state that explains
 *  itself should not need a second, wider control below it. */
export function GxEmpty({
  title,
  hint,
  action,
}: {
  title: string;
  hint: string;
  action?: ReactNode;
}) {
  return (
    <div className="gx-empty">
      <p className="gx-empty-title">{title}</p>
      <p className="gx-empty-hint">{hint}</p>
      {action ? <div className="gx-empty-action">{action}</div> : null}
    </div>
  );
}
