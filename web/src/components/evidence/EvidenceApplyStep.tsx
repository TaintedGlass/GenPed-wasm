/**
 * The apply step: the declaration summary, before and after it is handed to
 * the solver.
 */
import type { RefObject } from 'react';
import type { Marker } from '../../types/genomics';
import type { EvidenceValidation } from '../../genomics/evidenceWorkflow';
import type { HaplotypeGroupResult } from '../../genomics/haplotypeEvidence';
import { labelOf, plural, type Draft } from './model';

interface Props {
  applied: boolean;
  haplotypeReady: boolean;
  haplotypeGroup: HaplotypeGroupResult | null;
  applicable: string[];
  totalUsable: number;
  selected: string[];
  markers: Map<string, Marker>;
  draftFor: (markerId: string) => Draft;
  validations: Map<string, EvidenceValidation>;
  stepBodyRef: RefObject<HTMLElement | null>;
}

export function EvidenceApplyStep({
  applied,
  haplotypeReady,
  haplotypeGroup,
  applicable,
  totalUsable,
  selected,
  markers,
  draftFor,
  validations,
  stepBodyRef,
}: Props) {
  return (
    <section className="ev-section" aria-label="Apply evidence" ref={stepBodyRef} tabIndex={-1}>
      {applied ? (
        <>
          <p className="gx-note">
            {haplotypeReady
              ? `Added one haplotype group (${plural(haplotypeGroup?.markers.length ?? 0, 'marker')}, ${plural(haplotypeGroup?.persons.length ?? 0, 'person', 'people')}) to the declared evidence. The model Bayes factors in the Inheritance workspace re-solve from the merged likelihood.`
              : `Added ${plural(applicable.length, 'marker')} with ${plural(totalUsable, 'usable call')} to the declared evidence. The model Bayes factors in the Inheritance workspace re-solve from the new calls.`}
            {!haplotypeReady && selected.length > applicable.length
              ? ` ${plural(selected.length - applicable.length, 'marker')} had no usable call and ${selected.length - applicable.length === 1 ? 'was' : 'were'} skipped.`
              : ''}
          </p>
          <ul className="ev-summary">
            {haplotypeReady && haplotypeGroup ? (
              <li>
                <span className="ev-marker">
                  haplotype: {haplotypeGroup.markers.join(', ')}
                </span>
                <span className="gx-muted gx-small">
                  {plural(haplotypeGroup.persons.length, 'person', 'people')} · phase-based
                  summary, not a linkage or recombination model
                </span>
              </li>
            ) : (
              selected.map((id) => {
                  const marker = markers.get(id) ?? null;
                  const draft = draftFor(id);
                  const result = validations.get(id);
                  return (
                    <li key={id}>
                      <span className="ev-marker">{labelOf(marker, id)}</span>
                      <span className="gx-muted gx-small">
                        {draft.diseaseAllele} allele · error rate {draft.errorRate}
                        {draft.minQuality > 0 ? ` · quality floor ${draft.minQuality}` : ''}
                        {result ? ` · ${plural(result.usable, 'usable call')}` : ''}
                      </span>
                    </li>
                  );
                })
            )}
          </ul>
        </>
      ) : (
        <>
          <p className="gx-note">
            {haplotypeReady
              ? `One haplotype record will be declared for ${plural(selected.length, 'marker')}, read from ${plural(haplotypeGroup?.persons.length ?? 0, 'person', 'people')}. A marker already declared is updated, not duplicated.`
              : `${plural(selected.length, 'marker')} will be declared with ${plural(totalUsable, 'usable call')}. A marker already declared is updated, not duplicated.`}
          </p>
          <ul className="ev-summary">
            {haplotypeReady && haplotypeGroup ? (
              <li>
                <span className="ev-marker">
                  haplotype: {haplotypeGroup.markers.join(', ')}
                </span>
                <span className="gx-muted gx-small">
                  {plural(haplotypeGroup.persons.length, 'person', 'people')} · one solver record with
                  a 0/1/2-copy likelihood
                </span>
              </li>
            ) : (
              selected.map((id) => {
                  const marker = markers.get(id) ?? null;
                  const draft = draftFor(id);
                  const result = validations.get(id);
                  return (
                    <li key={id}>
                      <span className="ev-marker">{labelOf(marker, id)}</span>
                      <span className="gx-muted gx-small">
                        {draft.diseaseAllele} allele · error rate {draft.errorRate}
                        {draft.minQuality > 0 ? ` · quality floor ${draft.minQuality}` : ''}
                        {result ? ` · ${plural(result.usable, 'usable call')}` : ''}
                      </span>
                    </li>
                  );
                })
            )}
          </ul>
        </>
      )}
    </section>
  );
}
