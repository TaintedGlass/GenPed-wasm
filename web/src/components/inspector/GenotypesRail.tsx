import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type {
  AnalysisReport,
  InheritanceMode,
  Person,
  SolverConfig,
} from '../../types/genetics';
import { phenotypeLabel } from '../../types/genetics';
import { kinshipLookup } from '../../engine/consanguinity';
import { partnerIds } from '../../engine/relationships';
import { formatPercent } from '../../utils/percent';
import { at } from '../../utils/at';
import { genotypeSummary, MODE_META, SEX_LINKED_MODES } from './common';

interface Props {
  /** Whether the genotypes rail is the visible section. */
  active: boolean;
  selected: Person | null;
  persons: Person[];
  couples: string[];
  report: AnalysisReport;
  /** True only when the report was solved for the current selection. */
  reportMatchesSelection: boolean;
  /** A later solve failed, so the report describes an earlier version of the chart. */
  reportStale: boolean;
  focusedMode: InheritanceMode;
  config: SolverConfig;
  targetPartnerId: string | null;
  onTargetPartnerChange: (id: string | null) => void;
  /** Select a person without throwing the reader out of this rail. */
  selectPerson: (id: string) => void;
  genomicSlot?: ReactNode;
}

/**
 * The genotypes rail: the selected person's posterior, the future-child risk
 * table and the per-person distribution across the six models.
 *
 * Kept mounted and returning null while another rail is shown, so the marker
 * disclosure's open state survives a tab switch exactly as it did when all
 * four sections shared one component.
 */
export function GenotypesRail({
  active,
  selected,
  persons,
  couples,
  report,
  reportMatchesSelection,
  reportStale,
  focusedMode,
  config,
  targetPartnerId,
  onTargetPartnerChange,
  selectPerson,
  genomicSlot,
}: Props) {
  /** The person-scoped marker table mounts only while its disclosure is open. */
  const [genomicOpen, setGenomicOpen] = useState(false);
  useEffect(() => {
    setGenomicOpen(false);
  }, [selected?.id]);

  // The offspring table is about the couple, so its shared-ancestry note must
  // be the kinship between the two parents, not the selected person's own
  // inbreeding coefficient (which describes that person's parents). Memoised
  // on the pedigree: building the kinship table on every paint would be real
  // work on a large chart.
  const coupleKinship = useMemo(() => {
    if (!active || !selected || !reportMatchesSelection) return null;
    const currentCouple = report.modes.find((m) => m.mode === focusedMode)?.couple;
    if (!currentCouple) return null;
    const lookup = kinshipLookup(persons);
    return { phi: lookup.of(selected.id, currentCouple.partnerId), cycle: lookup.cycle };
  }, [active, persons, selected, report, focusedMode, reportMatchesSelection]);

  if (!active) return null;

  const modeReport = report.modes.find((m) => m.mode === focusedMode) ?? report.modes[0] ?? null;
  const meta = MODE_META.get(modeReport?.mode ?? focusedMode) ?? null;
  const selectedReport =
    selected && reportMatchesSelection
      ? report.modes.find((m) => m.mode === focusedMode)?.target
      : undefined;
  const couple =
    selected && reportMatchesSelection
      ? report.modes.find((m) => m.mode === focusedMode)?.couple
      : undefined;
  const coupleConsanguinityNote = (() => {
    if (!coupleKinship) return null;
    const phi = coupleKinship.phi;
    if (phi === null) {
      return 'The pedigree contains a loop, so the kinship between these parents cannot be computed. The risks above assume unrelated founders.';
    }
    if (phi > 0) {
      return `These parents are related, with kinship φ = ${phi.toFixed(4)} (the child’s inbreeding coefficient). The risks above assume unrelated founders; a recessive condition adds about ${formatPercent(
        phi * config.allele_freq_q,
        { digits: 4 },
      )} for q = ${config.allele_freq_q} — an addition, not a total.`;
    }
    return 'No shared ancestry is recorded between these parents. The risks above assume unrelated founders.';
  })();

  const partners = new Map<string, string>();
  for (const p of report.individuals) partners.set(p.id, p.label);

  const byId = new Map(persons.map((p) => [p.id, p]));
  const selectedPartners = selected
    ? partnerIds(persons, couples, selected.id)
        .map((id) => byId.get(id))
        .filter((p): p is Person => Boolean(p))
    : [];
  // An unknown-sex person in a sex-linked model is scored over the male and
  // the female genotype spaces at once; the mixture needs saying out loud.
  const sexLinkedMode = SEX_LINKED_MODES.has(focusedMode);
  const marginalisesSex = (person: Person | undefined): boolean =>
    Boolean(person && person.sex === 'Unknown' && sexLinkedMode);
  // A stale report can still list people who were deleted after it was
  // solved; their rows would offer a selection that no longer exists.
  const focusedIndividuals = (
    report.modes.find((m) => m.mode === focusedMode)?.individuals ?? []
  ).filter((entry) => byId.has(entry.id));
  const focusedHasFit = focusedIndividuals.some((entry) =>
    entry.posteriors.some((g) => g.prob > 0),
  );
  const selectedHasFit = selectedReport?.posteriors.some((g) => g.prob > 0) ?? false;
  const orderedModes = report.modes;

  return (
    <>
<details className="panel" open>
        <summary className="panel-head">
          <h2>Genotype probabilities</h2>
          <span className="panel-note">{meta?.short} · Bayesian</span>
        </summary>
        {!selected && <p className="empty-note">Select a person on the chart to compute their genotype distribution.</p>}
        {selected && selectedReport && (
          <div className="genotype-block">
            <div className="person-line">
              <span className="person-chip">{selected.label}</span>
              <span>
                Sex: {selected.sex.toLowerCase()} · {phenotypeLabel(selected)}
                {selected.deceased ? ' · deceased' : ''}
              </span>
            </div>
            {marginalisesSex(selected) && (
              <p className="footnote">
                Sex is not recorded for {selected.label}, so this distribution weighs both the
                male and the female genotype readings.
              </p>
            )}
            {!selectedHasFit && (
              <p className="inline-warn">
                No genotype assignment fits this model under the current assumptions. Switch models,
                or relax penetrance, phenocopy and de novo mutation.
              </p>
            )}
            {selectedHasFit && (
              <>
                <ul className="posterior-list">
                  {[...selectedReport.posteriors]
                    .sort((a, b) => b.prob - a.prob)
                    .map((g) => (
                      <li key={g.genotype}>
                        <div className="posterior-head">
                          <span className="genotype-name">
                            {g.label}
                            {g.atRisk && g.prob > 0.001 && (
                              <span className="tag tag-risk">at risk</span>
                            )}
                            {g.carrier && g.prob > 0.001 && (
                              <span className="tag tag-carrier">carrier</span>
                            )}
                          </span>
                          <span className="posterior-value">{formatPercent(g.prob)}</span>
                        </div>
                        <div className="bar" role="img" aria-label={`${g.label}: ${formatPercent(g.prob)} genotype probability`}>
                          <span
                            className={`bar-fill ${g.atRisk ? 'is-risk' : g.carrier ? 'is-carrier' : ''}`}
                            style={{ width: `${Math.max(0, Math.min(100, g.prob * 100))}%` }}
                          />
                        </div>
                      </li>
                    ))}
                </ul>
                {(focusedMode === 'AutosomalRecessive' ||
                  focusedMode === 'XLinkedRecessive') && (
                  <div className="risk-readout">
                    <span>Carrier probability</span>
                    <strong>{formatPercent(selectedReport.carrierRisk)}</strong>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {selected && selectedPartners.length > 0 ? (
          <div className="offspring-block">
            <div className="offspring-head">
              <h3>Future child</h3>
              {/* The partner picker stays mounted while the selection's report
                  is being recomputed: unmounting the select the reader is
                  operating on drops focus to <body>. Only the estimate below
                  waits for the new report. */}
              {selectedPartners.length > 1 && (
                <select
                  className="partner-select"
                  value={targetPartnerId ?? couple?.partnerId ?? at(selectedPartners, 0).id}
                  aria-label="Choose the partner to estimate offspring risk with"
                  onChange={(event) => onTargetPartnerChange(event.target.value)}
                >
                  {selectedPartners.map((p) => (
                    <option key={p.id} value={p.id}>
                      with {p.label}
                    </option>
                  ))}
                </select>
              )}
              {selectedPartners.length <= 1 && (
                <span className="panel-note">
                  with{' '}
                  {couple
                    ? (partners.get(couple.partnerId) ??
                      byId.get(couple.partnerId)?.label ??
                      couple.partnerId)
                    : (selectedPartners[0]?.label ?? '…')}
                </span>
              )}
            </div>
            {couple ? (
              <>
                <table className="risk-table">
                  <thead>
                    <tr>
                      <th scope="col">Child</th>
                      <th scope="col">Affected</th>
                      <th scope="col">Carrier</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <th scope="row">Son</th>
                      <td>{formatPercent(couple.childRisk.son)}</td>
                      <td>{formatPercent(couple.childRisk.carrierSon)}</td>
                    </tr>
                    <tr>
                      <th scope="row">Daughter</th>
                      <td>{formatPercent(couple.childRisk.daughter)}</td>
                      <td>{formatPercent(couple.childRisk.carrierDaughter)}</td>
                    </tr>
                  </tbody>
                </table>
                <p className="footnote">
                  Expected values integrate over every joint parental genotype, then apply the current
                  penetrance and phenocopy rates.
                </p>
                <p className="consanguinity-note">
                  <strong>Shared ancestry.</strong> {coupleConsanguinityNote}
                </p>
              </>
            ) : reportStale ? (
              <p className="empty-note">
                The last analysis could not be updated, so no offspring estimate is shown. Retry
                from the banner above the chart.
              </p>
            ) : reportMatchesSelection ? (
              <p className="empty-note">
                Add a child, or select a person in a couple, to estimate offspring risk.
              </p>
            ) : (
              <p className="empty-note">Updating the offspring estimate for this chart…</p>
            )}
          </div>
        ) : selected && reportMatchesSelection ? (
          <p className="empty-note">
            Add a partner and a child, or select a person in a couple, to estimate offspring risk.
          </p>
        ) : null}
      </details>

      
      <details className="panel">
        <summary className="panel-head">
          <h2>Everyone</h2>
          <span className="panel-note">{meta?.short} · genotype</span>
        </summary>
        <p className="panel-lede">
          The genotype this model assigns to each person, given the whole pedigree. Select a row to
          open that person&rsquo;s full distribution.
        </p>
        {focusedIndividuals.length > 0 && !focusedHasFit && (
          <p className="empty-note">
            No genotype assignment fits this model, so there is no per-person distribution to show.
            Switch models, or relax penetrance, phenocopy and de novo mutation.
          </p>
        )}
        {focusedIndividuals.length === 0 && (
          <p className="empty-note">
            {persons.length === 0
              ? 'No individuals yet. Add someone to see their genotype distribution.'
              : 'No genotype distribution for the people on this chart yet: the analysis updates after the next solve.'}
          </p>
        )}
        {focusedIndividuals.length > 0 && (
          <ul className="individual-list" aria-label="Genotype distribution by person">
            <li className="individual-list-head" aria-hidden="true">
              <span>Person</span>
              <span>Genotype distribution</span>
              <span className="individual-head-probability">Probability (bar below)</span>
            </li>
            {focusedIndividuals.map((entry) => {
              const shown = entry.posteriors
                .filter((g) => g.prob > 0)
                .sort((a, b) => b.prob - a.prob);
              const person = byId.get(entry.id);
              return (
                <li
                  key={entry.id}
                  className={`individual-row ${selected?.id === entry.id ? 'is-selected' : ''}`}
                >
                  <div className="individual-person">
                    <button
                      type="button"
                      className="individual-pick"
                      onClick={() => selectPerson(entry.id)}
                      aria-current={selected?.id === entry.id}
                    >
                      <span className="individual-label">{entry.label}</span>
                      {person?.obligate_carrier && <span className="tag tag-carrier">carrier</span>}
                      {person?.affected === true && <span className="tag tag-risk">affected</span>}
                    </button>
                  </div>
                  <div className="individual-genotype">
                    {marginalisesSex(person) && (
                      <span
                        className="genotype-fact is-none"
                        title="Sex is unknown: both the male and the female genotype readings are weighed"
                      >
                        sex unknown · both readings weighed
                      </span>
                    )}
                    {shown.length === 0 && (
                      <span className="genotype-fact is-none">— no possible genotype</span>
                    )}
                    {shown.map((g) => (
                      <span key={g.genotype} className="genotype-fact">
                        <span className="genotype-allele">{g.label}</span>
                        {formatPercent(g.prob)}
                      </span>
                    ))}
                  </div>
                  <div className="individual-prob">
                    <span
                      className="individual-bar"
                      role="img"
                      aria-label={`Genotype distribution: ${genotypeSummary(entry)}`}
                    >
                      {shown.length === 0 && <span className="bar-fill is-none" style={{ width: '100%' }} />}
                      {shown.map((g) => (
                        <span
                          key={g.genotype}
                          className={`bar-fill ${g.atRisk ? 'is-risk' : g.carrier ? 'is-carrier' : 'is-plain'}`}
                          style={{ width: `${Math.max(0, Math.min(100, g.prob * 100))}%` }}
                        />
                      ))}
                    </span>
                  </div>
                  {/* Bar and six-model strip are each their own line under the
                      text, so neither squeezes the person cell or strikes
                      through the genotype line. */}
                  <span
                    className="evidence-strip"
                    role="group"
                    aria-label={`${entry.label} across the six inheritance models`}
                  >
                    {orderedModes.map((mode) => {
                      // Same wire-report guard as the mode rows: an unknown
                      // mode id degrades to itself instead of throwing.
                      const info = MODE_META.get(mode.mode);
                      const modeName = info?.name ?? mode.mode;
                      const modeShort = info?.short ?? mode.mode;
                      const modeEntry = mode.individuals.find((row) => row.id === entry.id);
                      const genotype = modeEntry?.posteriors
                        .filter((g) => g.prob > 0)
                        .sort((a, b) => b.prob - a.prob)[0];
                      const tone = !genotype
                        ? 'is-none'
                        : genotype.atRisk
                          ? 'is-risk'
                          : genotype.carrier
                            ? 'is-carrier'
                            : 'is-plain';
                      const summary = modeEntry
                        ? genotypeSummary(modeEntry)
                        : 'not computed';
                      // Tone is colour plus a tooltip today; the label says
                      // the reading in words, so a screen reader (or forced
                      // colours, where the tones collapse) still gets it.
                      // A missing entry is "not computed", not "no possible
                      // genotype" - the two answers differ.
                      const toneLabel = !modeEntry
                        ? 'not computed'
                        : tone === 'is-none'
                          ? 'no possible genotype'
                          : tone === 'is-risk'
                            ? 'affected genotype likely'
                            : tone === 'is-carrier'
                              ? 'carrier likely'
                              : 'plain';
                      return (
                        <span
                          key={mode.mode}
                          className={`evidence-chip ${tone}`}
                          role="img"
                          title={`${modeName}: ${summary}`}
                          aria-label={`${modeName}: ${toneLabel}; most likely genotype ${summary}`}
                        >
                          {modeShort}
                        </span>
                      );
                    })}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </details>

      {/* The person-scoped marker table belongs with the genotype posterior:
          both read the selected person's data, and folding it under Settings
          put a marker two rail tabs away from the genotypes it explains. It is
          folded away by default so the posterior stays the first thing read. */}
      {genomicSlot ? (
        <details
          className="panel inspector-genomic"
          open={genomicOpen}
          onToggle={(event) => setGenomicOpen(event.currentTarget.open)}
        >
          <summary>Markers for this person</summary>
          {genomicOpen ? genomicSlot : null}
        </details>
      ) : null}
      </>
  );
}
