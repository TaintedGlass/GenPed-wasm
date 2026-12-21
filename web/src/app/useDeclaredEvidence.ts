import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import {
  collectDeclaredEvidence,
  EMPTY_EVIDENCE,
  type DeclaredEvidence,
  type DeclaredMarker,
} from '../genomics/declaredEvidence';
import type { DosageTable } from '../genomics/markerEvidence';
import type { GenomicsApi } from '../genomics/useGenomics';
import type { Person } from '../types/genetics';
import { DECLARED_EVIDENCE_READ_FAILED } from './report';
import type { Notice } from './notice';

interface Options {
  genomics: GenomicsApi;
  persons: Person[];
  /** Markers declared as evidence for this chart, in the order they were added. */
  declaredMarkers: DeclaredMarker[];
  /** Weigh every call by the quality it was reported with, not one batch rate. */
  weighByQuality: boolean;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
}

/**
 * Declared marker calls, read as evidence, kept with the question they answer.
 *
 * Reading the calls is asynchronous, so a result can outlive the chart that
 * asked for it. Storing the key it was read for lets the app ignore a result
 * that no longer matches the active chart, instead of applying one family's
 * calls to another's people.
 *
 * Kept separate from the solver so a slow store read cannot block the
 * pedigree from painting.
 */
export function useDeclaredEvidence({
  genomics,
  persons,
  declaredMarkers,
  weighByQuality,
  setNotice,
}: Options) {
  const [declaredEvidence, setDeclaredEvidence] = useState<{
    key: string;
    evidence: DeclaredEvidence;
  }>({ key: '', evidence: EMPTY_EVIDENCE });
  const declaredEvidenceKey = useMemo(
    () =>
      JSON.stringify({
        scope: genomics.scope,
        markers: declaredMarkers,
        weighByQuality,
      }),
    [genomics.scope, declaredMarkers, weighByQuality],
  );
  /** The collected evidence only while it still describes this chart. */
  const evidence = declaredEvidence.key === declaredEvidenceKey
    ? declaredEvidence.evidence
    : EMPTY_EVIDENCE;

  useEffect(() => {
    const key = declaredEvidenceKey;
    // The same result under the same key is not a change: without this, an
    // empty chart (whose marker list is a fresh [] each render) would store a
    // new object every time and the effect would re-run forever.
    const keep = (next: DeclaredEvidence) =>
      setDeclaredEvidence((current) =>
        current.key === key && current.evidence === next ? current : { key, evidence: next },
      );
    if (declaredMarkers.length === 0) {
      keep(EMPTY_EVIDENCE);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const collected = await collectDeclaredEvidence(genomics.store, declaredMarkers, {
          weighByQuality,
          // The chart knows each person's sex; without it a homozygous female
          // X call in a haplotype group is read as a hemizygous male's.
          sexOf: (personId) => persons.find((person) => person.id === personId)?.sex,
        });
        if (!cancelled) {
          keep(collected);
          // A transient failure followed by a good read must not leave its
          // error notice up: clear only the sentence this effect posted.
          setNotice((current) =>
            current?.text === DECLARED_EVIDENCE_READ_FAILED ? null : current,
          );
        }
      } catch (error) {
        if (cancelled) return;
        console.warn('A declared marker could not be read as evidence.', error);
        // Keep the previous entry instead of storing EMPTY_EVIDENCE under this
        // key: empty is a solved answer ("no marker evidence"), the failed read
        // is unknown. The old entry stays gated by its own key, so it cannot
        // leak into this chart; the notice says the calls were not used.
        setNotice({ text: DECLARED_EVIDENCE_READ_FAILED, kind: 'error' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [declaredEvidenceKey, declaredMarkers, weighByQuality, genomics.store, genomics.dataset, persons]);

  /**
   * Dosage tables keyed by marker id.
   *
   * The declared list and the tables are read at different times, so position
   * is not an identity: a marker must only ever show the table read for it.
   */
  const dosageByMarker = useMemo(() => {
    const byMarker = new Map<string, DosageTable>();
    evidence.requests.forEach((request, at) => {
      const table = evidence.tables[at];
      if (table) byMarker.set(request.markerId, table);
    });
    return byMarker;
  }, [evidence]);

  return { evidence, dosageByMarker };
}
