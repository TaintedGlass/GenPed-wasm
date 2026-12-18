/**
 * One marker's calls, tied to the marker they answer for.
 *
 * The read is asynchronous, so switching from marker A to B renders once with
 * B's heading before B's query resolves. Keeping the rows next to the marker id
 * they were read for means that render shows an empty (loading) detail, never
 * A's locus, distribution and people under B's name. A failed read is an error,
 * not "no record".
 */
import { useEffect, useState } from 'react';
import type { CallRow } from '../types/genomics';
import { EMPTY_FILTER } from '../genomics/filters';
import { runQuery, type GenomicStore } from '../genomics/store';

export interface MarkerRead {
  /** The marker these rows answer for; null before any reply. */
  markerId: string | null;
  rows: CallRow[];
  total: number;
  error: string | null;
  loading: boolean;
}

const EMPTY: MarkerRead = {
  markerId: null,
  rows: [],
  total: 0,
  error: null,
  loading: false,
};

/**
 * The read to render for `markerId`.
 *
 * During the render before the effect runs, state still answers for the
 * previous marker: return an empty loading read for the new one instead.
 */
export function markerReadFor(read: MarkerRead, markerId: string | null): MarkerRead {
  if (read.markerId === markerId) return read;
  return { ...EMPTY, markerId, loading: markerId !== null };
}

export interface MarkerReply {
  rows: CallRow[];
  total: number;
  error: string | null;
}

/**
 * Apply a query reply to the read.
 *
 * A reply for a marker the reader has already moved past is ignored. The
 * effect's cleanup also cancels it, but this guard covers a reply that lands
 * between the render and the cleanup, and it is testable without a DOM.
 */
export function applyMarkerReply(
  read: MarkerRead,
  markerId: string,
  reply: MarkerReply,
): MarkerRead {
  if (read.markerId !== markerId) return read;
  return { markerId, ...reply, loading: false };
}

export function useMarkerRead(
  store: GenomicStore,
  markerId: string | null,
  /** Anything that changes the stored calls (the dataset object, its key). */
  revision: unknown,
): MarkerRead {
  const [read, setRead] = useState<MarkerRead>(EMPTY);

  useEffect(() => {
    if (!markerId) {
      setRead(EMPTY);
      return;
    }
    let cancelled = false;
    setRead({ markerId, rows: [], total: 0, error: null, loading: true });
    void runQuery(store, { ...EMPTY_FILTER, markerId }, { limit: 500 })
      .then((result) => {
        if (cancelled) return;
        setRead((current) =>
          applyMarkerReply(current, markerId, {
            rows: result.rows,
            total: result.total,
            error: null,
          }),
        );
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        // Keep the rows empty but say why: an error must not read as no data.
        setRead((current) =>
          applyMarkerReply(current, markerId, {
            rows: [],
            total: 0,
            error: cause instanceof Error ? cause.message : String(cause),
          }),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [store, markerId, revision]);

  // Before the effect above runs, the state still holds the previous marker:
  // answer for the new one with an empty read rather than its rows.
  return markerReadFor(read, markerId);
}
