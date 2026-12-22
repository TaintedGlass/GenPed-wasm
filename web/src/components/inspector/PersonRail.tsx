import { useEffect, useMemo, useRef, useState } from 'react';
import type { Person, SolverConfig, TwinZygosity } from '../../types/genetics';
import { consanguinityReport, describeConsanguinity } from '../../engine/consanguinity';
import { canBePartners, coupleKey, partnerIds } from '../../engine/relationships';
import { IconPlus, IconTrash, IconX } from '../icons';
import { restoreFocus } from './common';
import { TwinField } from './TwinField';
import { useTwinEditor } from './useTwinEditor';

interface Props {
  /** Whether the person rail is the visible section. */
  active: boolean;
  selected: Person | null;
  persons: Person[];
  couples: string[];
  config: SolverConfig;
  onUpdate: (id: string, patch: Partial<Person>, key?: string) => string | null;
  onDelete: (id: string) => void;
  onAddPartner: () => void;
  onAddChild: () => void;
  onLinkPartner: (a: string, b: string) => void;
  onUnlinkPartner: (a: string, b: string) => void;
  onLinkTwin: (a: string, b: string, zygosity: TwinZygosity) => void;
  onUnlinkTwin: (a: string, b: string) => void;
}

/**
 * The person rail: identity, phenotype, parents, twins, partners and removal.
 *
 * Kept mounted and returning null while another rail is shown, so its editor
 * state (a pending partner choice, an open remove confirmation) survives a
 * tab switch exactly as it did when all four sections shared one component.
 */
export function PersonRail({
  active,
  selected,
  persons,
  couples,
  config,
  onUpdate,
  onDelete,
  onAddPartner,
  onAddChild,
  onLinkPartner,
  onUnlinkPartner,
  onLinkTwin,
  onUnlinkTwin,
}: Props) {
  const [partnerChoice, setPartnerChoice] = useState('');
  // Deleting a person silently rewrites every descent line they anchor, so it
  // asks first; the confirmation replaces the button in place.
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  /** Whether the remove disclosure itself is open, independent of confirming. */
  const [removeOpen, setRemoveOpen] = useState(false);
  const removeSummaryRef = useRef<HTMLElement | null>(null);
  // Actions that unmount their own button (Remove, Link, Link twin) would drop
  // keyboard focus to <body>; these point at stable neighbours to hand it to.
  const personHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const partnerSelectRef = useRef<HTMLSelectElement | null>(null);
  /** The last refused edit, printed under the editor instead of a toast. */
  const [editError, setEditError] = useState<string | null>(null);
  /**
   * A fresh coalesce key per focus of the label field.
   *
   * The history session is keyed by the tab and never ends for `label`, so a
   * fixed key would merge a second label edit, minutes later, into the first
   * step. One key per focus keeps a burst of keystrokes together and separates
   * the next burst.
   */
  const labelSession = useRef(0);

  const edit = (patch: Partial<Person>, key?: string) => {
    if (!selected) return;
    setEditError(onUpdate(selected.id, patch, key));
  };

  /** Close the remove confirm without deleting, restoring focus to its summary.
   *
   * The confirm folds shut with the state (the disclosure's `open` is driven
   * by `confirmRemove`), so the Cancel button that held focus unmounts —
   * focus would drop to <body> and the next Tab would restart at the page
   * top. The Escape path below already returned focus to the summary; Cancel
   * does the same here so both close paths behave identically. */
  const cancelRemove = () => {
    setConfirmRemove(null);
    setRemoveOpen(false);
    restoreFocus(removeSummaryRef.current);
  };

  // A remove confirmation belongs to one selection and one rail visit:
  // leaving either and coming back must not reopen it (its Cancel button
  // takes focus), so the disclosure resets with them.
  useEffect(() => {
    setConfirmRemove(null);
    setRemoveOpen(false);
  }, [selected?.id, active]);

  useEffect(() => {
    setEditError(null);
  }, [selected?.id]);

  useEffect(() => {
    setPartnerChoice('');
  }, [selected?.id]);

  // Shared ancestry is a property of the pedigree, not of a likelihood, so it
  // is computed here rather than asked of the solver. Memoised on the pedigree
  // and q: building the kinship table on every paint would be real work on a
  // large chart, for a number that only changes when the chart does. Labels
  // are not part of that key: consanguinity reads only ids and parent links,
  // so a label keystroke must not rebuild the table.
  const pedigreeKey = persons
    .map((person) => `${person.id}\u0001${person.mother_id ?? ''}\u0001${person.father_id ?? ''}`)
    .join('\u0002');
  const consanguinity = useMemo(() => {
    if (!active || !selected) return null;
    return (
      consanguinityReport(persons, { alleleFreqQ: config.allele_freq_q }).find(
        (row) => row.individualId === selected.id,
      ) ?? null
    );
    // `pedigreeKey` is the genetic projection of `persons`; `selected?.id` is
    // the row this memo picks out.
  }, [active, pedigreeKey, config.allele_freq_q, selected?.id]);

  const byId = new Map(persons.map((p) => [p.id, p]));
  const selectedPartners = selected
    ? partnerIds(persons, couples, selected.id)
        .map((id) => byId.get(id))
        .filter((p): p is Person => Boolean(p))
    : [];
  const selectedPartnerIds = new Set(selectedPartners.map((p) => p.id));
  const twin = useTwinEditor({
    selected,
    persons,
    selectedPartnerIds,
    edit,
    onLinkTwin,
    onUnlinkTwin,
  });

  if (!active) return null;

  // A man cannot partner with a man, nor a woman with a woman, so those
  // people are not offered. An unknown-sex person may be anybody.
  const partnerOptions = selected
    ? persons.filter(
        (p) =>
          p.id !== selected.id &&
          !selectedPartnerIds.has(p.id) &&
          canBePartners(selected.sex, p.sex),
      )
    : [];
  // A pending choice is only an action while its person is still an option:
  // after an undo the select would render blank while the stale id kept the
  // Link button armed against someone no longer in the chart.
  const chosenPartner = partnerOptions.find((p) => p.id === partnerChoice) ?? null;
  const motherOptions = selected
    ? persons.filter(
        (p) =>
          p.id !== selected.id &&
          p.id !== selected.father_id &&
          (p.sex !== 'Male' || p.id === selected.mother_id),
      )
    : [];
  const fatherOptions = selected
    ? persons.filter(
        (p) =>
          p.id !== selected.id &&
          p.id !== selected.mother_id &&
          (p.sex !== 'Female' || p.id === selected.father_id),
      )
    : [];

  return (
    <section className="panel">
      <div className="panel-head">
        <h2 ref={personHeadingRef} tabIndex={-1}>
          Selected person
        </h2>
      </div>
      {!selected && persons.length > 0 && (
        <p className="empty-note">Click a node to edit sex, phenotype and carrier status.</p>
      )}
      {!selected && persons.length === 0 && (
        <p className="empty-note">
          Nothing to edit yet: add people on the chart, and their details appear here.
        </p>
      )}
      {selected && (
        <div className="editor">
          {editError && (
            <p className="form-error" role="alert">
              {editError}
            </p>
          )}
          <label className="field">
            <span>Label</span>
            <input
              value={selected.label}
              onFocus={() => {
                labelSession.current += 1;
              }}
              onChange={(event) =>
                edit({ label: event.target.value }, `label:${selected.id}:${labelSession.current}`)
              }
              onBlur={() => {
                // An empty label would leave the rail, report and exports reading
                // "Person " with no name; fall back to the stable person id.
                if (!selected.label.trim()) edit({ label: selected.id });
              }}
              maxLength={120}
            />
          </label>
          <div className="field">
            <span>Sex</span>
            <div className="segmented" role="group" aria-label="Sex">
              {(['Male', 'Female', 'Unknown'] as const).map((sex) => (
                <button
                  type="button"
                  key={sex}
                  aria-pressed={selected.sex === sex}
                  onClick={() => edit({ sex })}
                >
                  {sex === 'Unknown' ? 'Unknown' : sex === 'Male' ? 'Male' : 'Female'}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <span>Phenotype</span>
            {/* Three states, not two: "not recorded" is the honest default
                and carries no evidence, unlike "unaffected". */}
            <div className="segmented" role="group" aria-label="Phenotype">
              {([
                [true, 'Affected'],
                [false, 'Unaffected'],
                [null, 'Not recorded'],
              ] as [boolean | null, string][]).map(([value, text]) => (
                <button
                  type="button"
                  key={text}
                  aria-pressed={selected.affected === value}
                  onClick={() => edit({ affected: value })}
                >
                  {text}
                </button>
              ))}
            </div>
          </div>
          <div className="toggle-grid">
            <label className="check">
              <input
                type="checkbox"
                checked={selected.obligate_carrier}
                onChange={(event) =>
                  edit({ obligate_carrier: event.target.checked })
                }
              />
              <span>Known carrier</span>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={selected.deceased}
                onChange={(event) => edit({ deceased: event.target.checked })}
              />
              <span>Deceased</span>
            </label>
          </div>
          <div className="relationship-block">
            <span className="relationship-title">Relationships</span>
            <div className="relation-grid">
              <label className="field">
                <span>Mother</span>
                <select
                  value={selected.mother_id ?? ''}
                  onChange={(event) =>
                    edit({ mother_id: event.target.value || null })
                  }
                >
                  <option value="">— none —</option>
                  {motherOptions.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.label} · {person.sex.toLowerCase()}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>Father</span>
                <select
                  value={selected.father_id ?? ''}
                  onChange={(event) =>
                    edit({ father_id: event.target.value || null })
                  }
                >
                  <option value="">— none —</option>
                  {fatherOptions.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.label} · {person.sex.toLowerCase()}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <TwinField selected={selected} twin={twin} />

            {/* Partners and removal sit below the editor core: collapsed by
                default (R1.2), mirroring the Genotypes "Everyone" panel, so
                label/sex/phenotype/carrier/deceased/twins stay on screen. */}
            <details className="partner-details">
              <summary className="partner-summary">
                Partners{selectedPartners.length > 0 ? ` (${selectedPartners.length})` : ''}
              </summary>
            <div className="field partner-field">
              {selectedPartners.length === 0 ? (
                <p className="relation-empty">No partner links yet</p>
              ) : (
                <div className="partner-chips">
                  {selectedPartners.map((partner) => {
                    const explicit = couples.includes(coupleKey(selected.id, partner.id));
                    return (
                      <span
                        key={partner.id}
                        className="partner-chip"
                        title={
                          explicit
                            ? 'Explicit partner link'
                            : 'Linked through a shared child'
                        }
                      >
                        {partner.label}
                        <span className="partner-sex">
                          {partner.sex === 'Male' ? 'M' : partner.sex === 'Female' ? 'F' : '?'}
                        </span>
                        {explicit && (
                          <button
                            type="button"
                            className="partner-remove"
                            aria-label={`Unlink ${partner.label}`}
                            onClick={() => onUnlinkPartner(selected.id, partner.id)}
                          >
                            <IconX />
                          </button>
                        )}
                      </span>
                    );
                  })}
                </div>
              )}
              <div className="link-row">
                <select
                  ref={partnerSelectRef}
                  value={chosenPartner?.id ?? ''}
                  onChange={(event) => setPartnerChoice(event.target.value)}
                  aria-label="Choose an existing person to link as a partner"
                >
                  <option value="">Link an existing person…</option>
                  {partnerOptions.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.label} · {person.sex.toLowerCase()}
                    </option>
                  ))}
                </select>
                {chosenPartner ? (
                  <button
                    type="button"
                    className="small-button"
                    onClick={() => {
                      onLinkPartner(selected.id, chosenPartner.id);
                      setPartnerChoice('');
                      // The Link button unmounts with the choice; keep focus
                      // in the editor by returning it to the picker.
                      restoreFocus(partnerSelectRef.current);
                    }}
                  >
                    Link
                  </button>
                ) : null}
              </div>
              {/* The constraint belongs to the model, not to the family. */}
              <p className="relation-hint">
                Parent links draw descent lines; partner links draw union lines. A child needs
                one recorded male and one recorded female parent — a limit of this model, not a
                statement about families.
              </p>
            </div>
            </details>
          </div>

          {consanguinity && consanguinity.parents === 2 && (
            <p className="consanguinity-note">
              <strong>Shared ancestry.</strong> For {selected.label}:{' '}
              {describeConsanguinity(consanguinity)}.
            </p>
          )}

          {/* Add-relative actions stay visible; only the destructive
              removal folds into the Partners disclosure above (R1.2). */}
          <div className="editor-actions">
            <button type="button" className="small-button" onClick={onAddPartner}>
              <IconPlus /> New partner
            </button>
            <button type="button" className="small-button" onClick={onAddChild}>
              <IconPlus /> New child
            </button>
          </div>
          <details
            className="remove-details"
            open={removeOpen}
            onToggle={(event) => {
              // The summary toggles the DOM natively against the
              // React-driven `open` prop, so mirror it here: otherwise the
              // state and the DOM disagree and a remount reopens the
              // confirmation with focus on Cancel.
              setRemoveOpen(event.currentTarget.open);
              if (!event.currentTarget.open) setConfirmRemove(null);
            }}
          >
              <summary className="remove-summary" ref={removeSummaryRef}>Remove person</summary>
            {confirmRemove === selected.id ? (
              <span
                className="inline-confirm"
                onKeyDown={(event) => {
                  if (event.key !== 'Escape') return;
                  event.stopPropagation();
                  cancelRemove();
                }}
              >
                <span>Remove {selected.label}?</span>
                <button
                  type="button"
                  className="danger-button"
                  onClick={() => {
                    setConfirmRemove(null);
                    setRemoveOpen(false);
                    onDelete(selected.id);
                    // The Remove button unmounts with the person's editor:
                    // keep focus in the rail instead of dropping to <body>.
                    restoreFocus(personHeadingRef.current);
                  }}
                >
                  Remove
                </button>
                <button
                  type="button"
                  className="text-button"
                  autoFocus
                  onClick={cancelRemove}
                >
                  Cancel
                </button>
              </span>
            ) : (
              <p className="remove-hint">
                <button
                  type="button"
                  data-remove-person
                  className="small-button danger"
                  onClick={() => setConfirmRemove(selected.id)}
                >
                  <IconTrash /> Remove {selected.label}
                </button>
              </p>
            )}
          </details>
        </div>
      )}
    </section>
  );
}
