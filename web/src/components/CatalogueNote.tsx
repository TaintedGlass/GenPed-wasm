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
  curatedMarker,
  loadMarkerCatalogue,
  significanceLabel,
  type CuratedMarker,
} from '../genomics/catalogue';

interface Props {
  /** The rsID being looked at. */
  rs: string | null;
}

export function CatalogueNote({ rs }: Props) {
  const [marker, setMarker] = useState<CuratedMarker | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!rs) {
      setMarker(null);
      setReady(false);
      return;
    }
    let cancelled = false;
    setReady(false);
    void loadMarkerCatalogue().then(() => {
      if (cancelled) return;
      setMarker(curatedMarker(rs));
      setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [rs]);

  if (!rs) return null;
  if (!ready) {
    return (
      <p className="gx-muted gx-small" aria-live="polite">
        Reading the curated catalogue…
      </p>
    );
  }
  if (!marker) {
    return (
      <p className="gx-muted gx-small">
        The curated catalogue holds no entry for {rs}. That means it has no recorded association
        with a disease — not that the variant is harmless.
      </p>
    );
  }

  const modes = [...new Set(marker.inheritance)];
  return (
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
            <span className="gx-muted"> · {marker.submitters} submitter(s)</span>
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
  );
}
