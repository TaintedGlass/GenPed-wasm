/**
 * The source step: search the dataset's markers and pick the ones this
 * declaration is about.
 */
import type { RefObject } from 'react';
import type { Marker } from '../../types/genomics';
import { IconX } from '../icons';
import { labelOf } from './model';

interface Props {
  datasetName?: string;
  search: string;
  setSearch: (value: string) => void;
  selected: string[];
  markers: Map<string, Marker>;
  toggleMarker: (id: string) => void;
  sourceRows: { id: string; marker: Marker | null }[];
  sourceLoading: boolean;
  readError: string | null;
  sourceSettled: string | null;
  sourceTruncated: boolean;
  stepBodyRef: RefObject<HTMLElement | null>;
}

export function EvidenceSourceStep({
  datasetName,
  search,
  setSearch,
  selected,
  markers,
  toggleMarker,
  sourceRows,
  sourceLoading,
  readError,
  sourceSettled,
  sourceTruncated,
  stepBodyRef,
}: Props) {
  return (
    <section className="ev-section" aria-label="Source markers" ref={stepBodyRef} tabIndex={-1}>
      <p className="gx-muted gx-small">
        Pick one or more markers from {datasetName ?? 'the loaded dataset'}. Only the
        calls of a marker you pick are read as evidence.
      </p>
      <label className="gx-field">
        <span>Search markers</span>
        <input
          type="search"
          value={search}
          placeholder="rsID, gene, chromosome or position"
          onChange={(event) => setSearch(event.target.value)}
        />
      </label>
      {selected.length > 0 && (
        <ul className="ev-chips" aria-label="Selected markers">
          {selected.map((id) => (
            <li key={id} className="ev-chip">
              <span className="ev-marker">{labelOf(markers.get(id) ?? null, id)}</span>
              <button
                type="button"
                className="ev-chip-remove"
                aria-label={`Remove ${labelOf(markers.get(id) ?? null, id)}`}
                onClick={() => toggleMarker(id)}
              >
                <IconX />
              </button>
            </li>
          ))}
        </ul>
      )}
      <ul className="ev-source-list" aria-label="Markers in the dataset">
        {sourceRows.map((row) => {
          const checked = selected.includes(row.id);
          return (
            <li key={row.id}>
              <label className="ev-source-option">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleMarker(row.id)}
                />
                <span className="ev-marker">{labelOf(row.marker, row.id)}</span>
                <span className="gx-muted gx-small">
                  {row.marker?.gene ? `${row.marker.gene} · ` : ''}
                  {row.marker
                    ? `${row.marker.chromosome}:${row.marker.position.toLocaleString()}`
                    : 'no marker record'}
                  {row.marker?.ref && row.marker?.alt
                    ? ` · ${row.marker.ref}>${row.marker.alt}`
                    : ''}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {sourceLoading && <p className="gx-muted gx-small">Reading markers…</p>}
      {readError && (
        <p className="gx-error" role="alert">
          {readError}
        </p>
      )}
      {!sourceLoading && !readError && sourceRows.length === 0 && sourceSettled === search.trim() && (
        <p className="gx-muted gx-small">
          {search
            ? `No marker matches “${search}”.`
            : 'The marker table has no rows to start from. Search by rsID, gene, chromosome or position.'}
        </p>
      )}
      {sourceTruncated && (
        <p className="gx-muted gx-small">
          More markers match than are listed; narrow the search to see the rest.
        </p>
      )}
    </section>
  );
}
