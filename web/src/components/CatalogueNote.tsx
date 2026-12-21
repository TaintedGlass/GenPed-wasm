/**
 * What the curated catalogue says about one marker.
 *
 * Clinical significance, the mode of inheritance the linked diseases carry,
 * and the diseases themselves. The panel states where each fact came from and
 * that none of it is a diagnosis: a variant listed in ClinVar says a disease
 * is associated with it, not that anyone here carries it.
 */
import { useEffect, useState } from 'react';
import {
  INHERITANCE_LABEL,
  lookupCuratedMarker,
  significanceLabel,
  type CuratedMarker,
} from '../genomics/catalogue';
import { plural } from '../utils/plural';

interface Props {
  /** The rsID being looked at. */
  rs: string | null;
}

/**
 * One lookup's outcome, tagged with the rsID it answers for.
 *
 * Keying the state by rs means a changed marker never renders the previous
 * marker's note, even for the render before the effect runs.
 */
interface CatalogueNoteState {
  rs: string;
  marker: CuratedMarker | null;
  /** The catalogue chunk could not be read, so null is not "no entry". */
  failed: boolean;
}

export function CatalogueNote({ rs }: Props) {
  const [note, setNote] = useState<CatalogueNoteState | null>(null);

  useEffect(() => {
    if (!rs) {
      setNote(null);
      return;
    }
    let cancelled = false;
    void lookupCuratedMarker(rs).then((result) => {
      if (cancelled) return;
      // A failed shard read is not an empty catalogue: saying "no recorded
      // association" for it would turn a read error into a clinical claim.
      setNote({ rs, marker: result.marker, failed: !result.ok });
    });
    return () => {
      cancelled = true;
    };
  }, [rs]);

  if (!rs) return null;
  const answered = note && note.rs === rs ? note : null;
  const marker = answered && !answered.failed ? answered.marker : null;
  // One live region across every state. The "reading" line used to be the
  // live region and it unmounted when the answer arrived, so the result was
  // never announced: this node stays mounted and only its text changes.
  const status = !answered
    ? 'Reading the curated catalogue'
    : answered.failed
      ? 'The curated catalogue could not be read'
      : marker
        ? `Curated catalogue: ${significanceLabel(marker.significance)}`
        : 'No curated catalogue entry for this marker';
  const live = (
    <p className="visually-hidden" aria-live="polite">
      {status}
    </p>
  );

  if (!answered) {
    return (
      <>
        {live}
        <p className="gx-muted gx-small">Reading the curated catalogue…</p>
      </>
    );
  }
  if (answered.failed) {
    return (
      <>
        {live}
        <p className="gx-muted gx-small">
          The curated catalogue could not be read, so it says nothing about {rs}. That is a failed
          lookup, not a missing association.
        </p>
      </>
    );
  }
  if (!marker) {
    return (
      <>
        {live}
        <p className="gx-muted gx-small">
          The curated catalogue holds no entry for {rs}. That means it has no recorded association
          with a disease — not that the variant is harmless.
        </p>
      </>
    );
  }

  const modes = [...new Set(marker.inheritance)];
  return (
    <>
      {live}
      <div className="gx-catalogue">
        <h4 className="gx-catalogue-head">Curated catalogue</h4>
        <dl className="gx-catalogue-list">
          <dt>Clinical significance</dt>
          <dd>
            {significanceLabel(marker.significance)}
            {marker.reviewStatus ? (
              <span className="gx-muted"> · {marker.reviewStatus}</span>
            ) : null}
            {marker.submitters ? (
              <span className="gx-muted"> · {plural(marker.submitters, 'submitter')}</span>
            ) : null}
          </dd>
          <dt>Mode of inheritance</dt>
          <dd>
            {modes.length > 0
              ? modes.map((mode) => INHERITANCE_LABEL[mode]).join(', ')
              : 'Not stated for the linked diseases'}
          </dd>
          {marker.diseases.length > 0 && (
            <>
              <dt>Linked diseases</dt>
              <dd>
                <ul className="gx-catalogue-diseases">
                  {marker.diseases.map((disease) => (
                    <li key={disease.omim}>
                      {disease.name}
                      <span className="gx-muted"> · OMIM {disease.omim}</span>
                    </li>
                  ))}
                </ul>
              </dd>
            </>
          )}
          {marker.coordinates && (
            <>
              <dt>Position</dt>
              <dd className="gx-mono">
                chr {marker.coordinates.chromosome}:{marker.coordinates.position.toLocaleString()}{' '}
                {marker.coordinates.ref}&gt;{marker.coordinates.alt}{' '}
                <span className="gx-muted">({marker.coordinates.assembly})</span>
              </dd>
            </>
          )}
        </dl>
        <p className="gx-muted gx-small">
          An association is not a diagnosis, and this catalogue says nothing about who in the chart
          carries the variant. It is a reading aid: ClinVar for significance, MedGen and Orphanet for
          the disease and its inheritance.
        </p>
      </div>
    </>
  );
}
