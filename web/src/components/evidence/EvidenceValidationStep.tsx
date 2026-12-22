/**
 * The validation step: what the store actually holds for each selected
 * marker, and the haplotype group's phase-based summary when that reading is
 * enabled.
 */
import type { RefObject } from 'react';
import type { CallStatus, Marker } from '../../types/genomics';
import type { Person } from '../../types/genetics';
import type { EvidenceValidation } from '../../genomics/evidenceWorkflow';
import { vectorSum, type HaplotypeGroupResult } from '../../genomics/haplotypeEvidence';
import { labelOf, plural } from './model';

interface Props {
  validating: boolean;
  selected: string[];
  readError: string | null;
  usableMarkers: number;
  totalUsable: number;
  totalUnusable: number;
  haplotypeMode: boolean;
  haplotypeGroup: HaplotypeGroupResult | null;
  persons: Person[];
  validations: Map<string, EvidenceValidation>;
  statusCounts: Map<string, Record<CallStatus, number>>;
  markers: Map<string, Marker>;
  stepBodyRef: RefObject<HTMLElement | null>;
}

export function EvidenceValidationStep({
  validating,
  selected,
  readError,
  usableMarkers,
  totalUsable,
  totalUnusable,
  haplotypeMode,
  haplotypeGroup,
  persons,
  validations,
  statusCounts,
  markers,
  stepBodyRef,
}: Props) {
  return (
    <section className="ev-section" aria-label="Validation" ref={stepBodyRef} tabIndex={-1}>
      {validating ? (
        <p className="gx-muted gx-small" role="status">
          Reading the calls for {plural(selected.length, 'marker')}…
        </p>
      ) : (
        <>
          {!readError && (
            <p className="gx-note" role="status">
              {usableMarkers === 0
                ? 'None of the selected markers has a usable call, so nothing can be applied.'
                : `${usableMarkers} of ${plural(selected.length, 'marker')} ${selected.length === 1 ? 'is' : 'are'} usable: ${plural(totalUsable, 'call')} read, ${plural(totalUnusable, 'call')} not used.`}
            </p>
          )}
          {readError && (
            <p className="gx-error" role="alert">
              Reading the calls failed: {readError}
            </p>
          )}
          {haplotypeMode && (
            <section className="ev-haplotype" aria-label="Haplotype group validation">
              <div className="ev-validation-head">
                <span className="ev-marker">Haplotype group</span>
                <span className="gx-muted gx-small">
                  {haplotypeGroup
                    ? `${plural(haplotypeGroup.markers.length, 'marker')} · ${plural(haplotypeGroup.persons.length, 'person', 'people')} read`
                    : 'not validated'}
                </span>
              </div>
              <p className="gx-muted gx-small">
                Each person's two haplotypes give a disease-allele burden; the vector is
                P(0), P(1), P(2) copies of the declared allele, read by the solver once for
                the group. This is a phase-based summary, not a linkage or recombination
                model.
              </p>
              {haplotypeGroup && haplotypeGroup.persons.length > 0 && (
                <ul className="ev-haplotype-people">
                  {haplotypeGroup.persons.map((personId) => {
                    const vector = haplotypeGroup.likelihoods[personId];
                    // A person with no likelihood entry is not shown a
                    // made-up vector; the group's warnings already name
                    // who could not be read.
                    if (vector === undefined) return null;
                    return (
                      <li key={personId}>
                        <span className="gx-person">
                          {persons.find((person) => person.id === personId)?.label ?? personId}
                        </span>
                        <span className="ev-haplotype-vector">
                          {vector.map((value) => value.toFixed(3)).join(' · ')}
                          <span className="gx-muted"> (Σ {vectorSum(vector).toFixed(3)})</span>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
              {haplotypeGroup && haplotypeGroup.warnings.length > 0 && (
                <details className="gx-details" open={!haplotypeGroup.viable}>
                  <summary>{plural(haplotypeGroup.warnings.length, 'note')}</summary>
                  <ul>
                    {haplotypeGroup.warnings.map((warning, index) => (
                      <li key={`${index}-${warning}`}>{warning}</li>
                    ))}
                  </ul>
                </details>
              )}
              {haplotypeGroup && !haplotypeGroup.viable && (
                <p className="ev-no-usable">
                  No person has a usable phased haplotype, so the group cannot be applied.
                </p>
              )}
            </section>
          )}
          <ul className="ev-validation-list">
            {selected.map((id) => {
              const marker = markers.get(id) ?? null;
              const result = validations.get(id);
              const statuses = statusCounts.get(id);
              const missingParts = statuses
                ? [
                    statuses.NoCall > 0 ? `no call ${statuses.NoCall}` : '',
                    statuses.NotTested > 0 ? `not tested ${statuses.NotTested}` : '',
                    statuses.Missing > 0 ? `missing ${statuses.Missing}` : '',
                  ].filter((part) => part !== '')
                : [];
              return (
                <li key={id} className="ev-validation">
                  <div className="ev-validation-head">
                    <span className="ev-marker">{labelOf(marker, id)}</span>
                    {result ? (
                      <span className="gx-muted gx-small">
                        {plural(result.usable, 'usable call')} · {plural(result.unusable, 'call')} not used
                      </span>
                    ) : (
                      <span className="gx-muted gx-small">not validated</span>
                    )}
                  </div>
                  {result?.notInDataset && (
                    <p className="ev-no-usable">
                      This marker is not in the loaded dataset, so no call can be read.
                    </p>
                  )}
                  {missingParts.length > 0 && (
                    <p className="gx-muted gx-small">
                      Not called: {missingParts.join(' · ')}.
                    </p>
                  )}
                  {result && result.usable === 0 && !result.notInDataset && (
                    <p className="ev-no-usable">No usable call for this marker.</p>
                  )}
                  {result && result.noUsableCall.length > 0 && (
                    <p className="gx-muted gx-small">
                      No usable call for:{' '}
                      {result.noUsableCall
                        .map((personId) => persons.find((person) => person.id === personId)?.label ?? personId)
                        .join(', ')}
                    </p>
                  )}
                  {result && result.warnings.length > 0 && (
                    <details className="gx-details">
                      <summary>
                        {result.unusable > 0
                          ? `${plural(result.unusable, 'call')} not used`
                          : `${plural(result.warnings.length, 'note')}`}
                      </summary>
                      <ul>
                        {result.warnings.map((warning, index) => (
                          <li key={`${index}-${warning}`}>{warning}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
