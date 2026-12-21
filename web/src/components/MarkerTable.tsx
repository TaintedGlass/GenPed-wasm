/**
 * The marker table.
 *
 * One page of rows at a time, so the DOM never holds more than `limit` rows no
 * matter how many records the dataset carries. The header stays put, the footer
 * always states how many records match, and the sort is applied by the store
 * before the window is sliced.
 */
import { callGenotype, isObservedCall, type CallRow } from '../types/genomics';
import type { SortDir, SortKey } from '../genomics/filters';
import { statusChip, CountFooter, GxEmpty } from './GenomicControls';
import { IconChevronDown, IconChevronUp, IconSort } from './icons';

interface Props {
  rows: CallRow[];
  total: number;
  offset: number;
  limit: number;
  sortKey: SortKey;
  sortDir: SortDir;
  onSort: (key: SortKey) => void;
  onPage: (nextOffset: number) => void;
  onSelectMarker: (markerId: string) => void;
  selectedMarkerId: string | null;
  loading: boolean;
  /** The store hit a cap, so `total` is a floor, not the whole match set. */
  truncated?: boolean;
  emptyTitle: string;
  emptyHint: string;
  /** Label for the individual column, when the table is not scoped to one person. */
  individualLabel?: (id: string) => string;
  showIndividual: boolean;
  rowNotes?: Record<string, string>;
  caption: string;
}

const COLUMNS: { key: SortKey; label: string; numeric?: boolean }[] = [
  { key: 'markerId', label: 'Marker' },
  { key: 'gene', label: 'Gene' },
  { key: 'position', label: 'Position', numeric: true },
  { key: 'genotype', label: 'Observed genotype' },
  { key: 'status', label: 'Call status' },
  { key: 'quality', label: 'Quality', numeric: true },
];

function SortButton({
  column,
  sortKey,
  sortDir,
  onSort,
}: {
  column: { key: SortKey; label: string; numeric?: boolean };
  sortKey: SortKey;
  sortDir: SortDir;
  onSort: (key: SortKey) => void;
}) {
  const active = sortKey === column.key;
  return (
    <th
      scope="col"
      aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={`gx-col-${column.key} ${column.numeric ? 'is-numeric' : ''}`.trim()}
    >
      <button type="button" className="gx-sort" onClick={() => onSort(column.key)}>
        {column.label}
        <span className="gx-sort-mark" aria-hidden>
          {active ? sortDir === 'asc' ? <IconChevronUp /> : <IconChevronDown /> : <IconSort />}
        </span>
      </button>
    </th>
  );
}

export function MarkerTable({
  rows,
  total,
  offset,
  limit,
  sortKey,
  sortDir,
  onSort,
  onPage,
  onSelectMarker,
  selectedMarkerId,
  loading,
  truncated,
  emptyTitle,
  emptyHint,
  individualLabel,
  showIndividual,
  rowNotes,
  caption,
}: Props) {
  const pageCount = Math.max(1, Math.ceil(total / limit));
  const pageIndex = Math.floor(offset / limit);

  if (!loading && rows.length === 0) {
    return (
      <div className="gx-table-wrap">
        <GxEmpty title={emptyTitle} hint={emptyHint} />
        <div className="gx-foot">
          <CountFooter shown={0} total={total} loading={loading} />
          {/* An offset past a total that shrank would otherwise be a dead
              end: the empty page has no rows and no pager, so this is the
              only way back to the records. */}
          {offset > 0 && (
            <div className="gx-pager">
              <button type="button" className="small-button" onClick={() => onPage(0)}>
                First page
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="gx-table-wrap">
      <div className="gx-table-scroll gx-marker-scroll">
        <table className="gx-table gx-marker-table">
          <caption className="visually-hidden">{caption}</caption>
          <thead>
            <tr>
              {showIndividual && <th scope="col" className="gx-col-individual">Person</th>}
              {COLUMNS.map((column) => (
                <SortButton
                  key={column.key}
                  column={column}
                  sortKey={sortKey}
                  sortDir={sortDir}
                  onSort={onSort}
                />
              ))}
              <th scope="col" className="gx-col-phased">Phased</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const note = rowNotes?.[row.call.markerId];
              return (
                <tr
                  key={row.call.id}
                  className={selectedMarkerId === row.call.markerId ? 'is-selected' : undefined}
                  onClick={() => onSelectMarker(row.call.markerId)}
                >
                  {showIndividual && (
                    <td className="gx-nowrap gx-col-individual">
                      {individualLabel?.(row.call.individualId) ?? row.call.individualId}
                    </td>
                  )}
                  <td className="gx-nowrap gx-col-marker">
                    {/* The row is a pointer shortcut; this button is the one
                        keyboard stop, so a 48-row page is not 48 tab stops. */}
                    <button
                      type="button"
                      className="gx-marker-id gx-row-select"
                      aria-pressed={selectedMarkerId === row.call.markerId}
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelectMarker(row.call.markerId);
                      }}
                    >
                      {row.marker?.rsid ?? row.call.markerId}
                    </button>
                    {row.marker?.rsid && row.marker.id !== row.marker.rsid && (
                      <span className="gx-marker-alias">{row.marker.id}</span>
                    )}
                  </td>
                  <td className="gx-col-gene">
                    {row.call.gene ?? <span className="gx-muted">unannotated</span>}
                  </td>
                  <td className="is-numeric gx-mono gx-col-position">
                    <span className="gx-chrom">{row.call.chromosome}</span>:
                    {row.call.position.toLocaleString()}
                  </td>
                  <td className="gx-col-genotype">
                    {callGenotype(row.call) ?? <span className="gx-muted">—</span>}
                  </td>
                  <td className="gx-col-status">
                    {statusChip(row.call.status, null)}
                    {note && <span className="gx-row-note">{note}</span>}
                  </td>
                  {/* One decimal, the same format as the mean quality in the QC table. */}
                  <td className="is-numeric gx-col-quality">
                    {row.call.quality === null ? (
                      <span className="gx-muted">—</span>
                    ) : (
                      row.call.quality.toFixed(1)
                    )}
                  </td>
                  <td className="gx-nowrap gx-muted gx-col-phased">
                    {isObservedCall(row.call) && row.call.phased
                      ? 'phased (order not kept)'
                      : row.call.status === 'Called'
                        ? ''
                        : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {truncated && (
        <p className="gx-muted gx-small">
          More calls match than the store can list at once; narrow the filters to see the rest.
        </p>
      )}
      <div className="gx-foot">
        <CountFooter
          shown={rows.length}
          total={total}
          loading={loading}
          extra={pageCount > 1 ? `page ${pageIndex + 1} of ${pageCount}` : undefined}
        />
        {pageCount > 1 && (
          <div className="gx-pager">
            <button
              type="button"
              className="small-button"
              disabled={offset === 0 || loading}
              onClick={() => onPage(Math.max(0, offset - limit))}
            >
              Previous
            </button>
            <button
              type="button"
              className="small-button"
              disabled={offset + limit >= total || loading}
              onClick={() => onPage(offset + limit)}
            >
              Next
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
