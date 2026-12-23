import { useEffect, useRef, useState } from 'react';
import type {
  AnalysisReport,
  IndividualPosterior,
  InheritanceMode,
  MarkerEvidenceRecord,
  Person,
  SolverConfig,
} from '../../types/genetics';
import { DEFAULT_CONFIG, topGenotype, phenotypeLabel } from '../../types/genetics';
import { phenotypeAdvisor, ADVISOR_MAX_SCORED, type PhenotypeSuggestion } from '../../engine/advisor';
import { formatPercent } from '../../utils/percent';
import { formatProbability } from '../../utils/probability';
import {
  genotypeSummary,
  MODE_META,
  SEX_LINKED_MODES,
  StatusChip,
} from './common';
import { modeStatusOf } from '../../utils/modeStatus';

/**
 * The genotype label(s) for a person under a model, without repeating the raw
 * percentages that already appear in the focused genotype readout. The full
 * distribution stays in the row's tooltip and accessibility label.
 */
function genotypeLabels(entry: IndividualPosterior | undefined): string {
  if (!entry) return '—';
  const nonzero = entry.posteriors.filter((g) => g.prob > 0).sort((a, b) => b.prob - a.prob);
  if (nonzero.length === 0) return 'no possible genotype';
  const shown = nonzero.filter((g) => g.prob >= 0.0005);
  return (shown.length > 0 ? shown : nonzero.slice(0, 1)).map((g) => g.label).join(' · ');
}

interface Props {
  /** Whether the models rail is the visible section. */
  active: boolean;
  selected: Person | null;
  persons: Person[];
  couples: string[];
  report: AnalysisReport;
  /** True only when the report was solved for the current selection. */
  reportMatchesSelection: boolean;
  focusedMode: InheritanceMode;
  config: SolverConfig;
  markerEvidence?: MarkerEvidenceRecord[];
  onFocusMode: (mode: InheritanceMode) => void;
  /** Select a person without throwing the reader out of this rail. */
  selectPerson: (id: string) => void;
  /** Jump to the Settings rail from the active-assumptions strip. */
  onOpenSettings?: () => void;
}

/**
 * The models rail: the six-model screen, the focused model's detail and the
 * phenotype advisor.
 *
 * Kept mounted and returning null while another rail is shown, so the advisor's
 * answers and an open mode detail survive a tab switch exactly as they did when
 * all four sections shared one component.
 */
export function ModelsRail({
  active,
  selected,
  persons,
  couples,
  report,
  reportMatchesSelection,
  focusedMode,
  config,
  markerEvidence,
  onFocusMode,
  selectPerson,
  onOpenSettings,
}: Props) {
  /**
   * Whether the focused mode's deep readout is open. The mode rows stay
   * always visible; only this one detail (the mode being looked at) can
   * expand, so the other five never each cost a full readout (R1.1).
   */
  const [modeDetailOpen, setModeDetailOpen] = useState(false);
  /** Set when the mode detail chose the person, so it does not fold shut. */
  const fromDetail = useRef(false);
  /**
   * The advisor's answers, or null before it has run. On-demand because each
   * row costs two exact re-solves; cleared whenever its question changes.
   */
  const [advisor, setAdvisor] = useState<PhenotypeSuggestion[] | null>(null);
  const [advisorBusy, setAdvisorBusy] = useState(false);
  /** A failed advisor run, shown in the advisor panel (FIX-C 4). */
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  /**
   * The advisor run in flight, by number.
   *
   * Every new run and every change of the question bumps it, so an answer that
   * arrives for an older question is dropped instead of written over the panel
   * of the current one. The worker keeps its own request ids; this is the UI's
   * half of the same cancellation.
   */
  const advisorRun = useRef(0);

  useEffect(() => {
    if (fromDetail.current) {
      fromDetail.current = false;
      return;
    }
    setModeDetailOpen(false);
  }, [focusedMode, selected?.id]);

  // --- Finding 4 + 6: one advisor run at a time, dropped when inputs move ---
  // The pending run is invalidated when its inputs change or the rail
  // unmounts, so a solve started for an older chart can never write its answer
  // over the panel of the current one. `couples` is an input because the
  // advisor passes it to every re-solve.
  useEffect(() => {
    advisorRun.current += 1;
    setAdvisor(null);
    setAdvisorError(null);
    setAdvisorBusy(false);
    return () => {
      advisorRun.current += 1;
    };
  }, [focusedMode, persons, couples, config, markerEvidence]);

  const runAdvisor = () => {
    const run = (advisorRun.current += 1);
    setAdvisorBusy(true);
    setAdvisorError(null);
    // The solves run in the solver worker, so this click returns immediately
    // and the chart keeps handling input while the answer is computed.
    void phenotypeAdvisor(persons, couples, config, focusedMode, {
      marker_evidence: markerEvidence ?? null,
    })
      .then((suggestions) => {
        if (run !== advisorRun.current) return;
        setAdvisor(suggestions);
      })
      .catch((error: unknown) => {
        // A throwing solve must say so in the panel, not only in the console
        // (FIX-C 4): the busy flag clears either way (finally below).
        if (run !== advisorRun.current) return;
        console.warn('The phenotype advisor failed.', error);
        setAdvisorError(
          'Scoring failed, so no suggestion was computed. The chart and model above are unchanged; try again.',
        );
      })
      .finally(() => {
        if (run === advisorRun.current) setAdvisorBusy(false);
      });
  };

  const selectFromDetail = (id: string) => {
    // Clicking a conflict chip or an advisor row inside the open detail must
    // not fold it shut under the pointer. A stale report can name a person who
    // no longer exists; that selection is refused by selectPerson, so do not
    // arm the keep-open flag for it.
    if (id !== selected?.id && persons.some((person) => person.id === id)) {
      fromDetail.current = true;
    }
    selectPerson(id);
  };

  if (!active) return null;

  // A report can be empty (before the first solve, or right after a tab
  // switch). There is no honest ModeStatus for that, so the detail section
  // simply waits instead of inventing one.
  const modeReport = report.modes.find((m) => m.mode === focusedMode) ?? report.modes[0] ?? null;
  const meta = MODE_META.get(modeReport?.mode ?? focusedMode) ?? null;

  // Posterior over inheritance models, with equal priors.
  const posteriorByMode = new Map(report.modelPosterior.map((m) => [m.mode, m.weight]));
  const focusedPosterior = posteriorByMode.get(focusedMode) ?? 0;
  // Two conditions, both required: a pedigree to weigh, and something
  // recorded to weigh it against (a phenotype or a declared marker). With
  // neither, the six models are indistinguishable, and printing
  // `COMPATIBLE` for all six would be an artefact of the default rather than
  // a result.
  const hasRecordedPhenotype = persons.some((p) => p.affected !== null);
  const hasMarkerEvidence = (markerEvidence?.length ?? 0) > 0;
  const everyPhenotypeRecorded = persons.length > 0 && persons.every((p) => p.affected !== null);
  /** Unrecorded phenotypes, including those past the advisor's scoring cap. */
  const unrecordedCount = persons.filter((p) => p.affected === null).length;
  // A declared marker is evidence too: the engine moves posteriors and can
  // rule a model out from dosages alone, even with no phenotype recorded.
  const hasEvidence = persons.length >= 2 && (hasRecordedPhenotype || hasMarkerEvidence);
  // The verdict strip is one line; this sentence (all six models still fit)
  // explains the mode detail instead of widening the strip.
  const allSixFit =
    hasEvidence &&
    report.modes.length > 0 &&
    report.modes.every((mode) => modeStatusOf(mode) === 'Compatible') &&
    !persons.some((person) => person.affected === true);
  // An unknown-sex person in a sex-linked model is scored over the male and
  // the female genotype spaces at once; the mixture needs saying out loud.
  const sexLinkedMode = SEX_LINKED_MODES.has(focusedMode);
  const marginalisesSex = (person: Person | undefined): boolean =>
    Boolean(person && person.sex === 'Unknown' && sexLinkedMode);

  // Per-person evidence about the mode for the selected person, and each
  // person's genotype under every model. These make the inheritance screen
  // person-scoped rather than a single pedigree-wide verdict.
  const selectedEvidence = selected
    ? (report.targetModelPosterior ?? []).find((entry) => entry.id === selected.id)
    : undefined;
  const evidenceByMode = new Map(
    (selectedEvidence?.posterior ?? []).map((entry) => [entry.mode, entry.weight]),
  );
  const selectedByMode = new Map(
    report.modes.map((mode) => [
      mode.mode,
      mode.individuals.find((entry) => entry.id === selected?.id),
    ]),
  );
  const focusedPersonEntry = selectedByMode.get(focusedMode);
  const focusedPersonHasFit =
    focusedPersonEntry?.posteriors.some((g) => g.prob > 0) ?? false;
  const focusedPersonTop = focusedPersonEntry
    ? topGenotype(focusedPersonEntry.posteriors)
    : null;
  const focusedPersonEvidence = evidenceByMode.get(focusedMode) ?? 0;
  // Keep the six models in their canonical order so the matrix reads the same
  // from one pedigree to the next. The best-supported model is highlighted in
  // place rather than moved to the top.
  const orderedModes = report.modes;
  const toppedPosterior = Math.max(
    0,
    ...report.modelPosterior.map((entry) => entry.weight),
  );
  // A lead smaller than one percentage point is a rounding difference, not a
  // ranking: six near-equal models say "no model leads" instead of picking one.
  const posteriorTied =
    report.modelPosterior.filter((entry) => toppedPosterior - entry.weight < 0.01).length > 1;
  const focusedAffectedRisk =
    focusedPersonEntry?.posteriors.reduce(
      (sum, g) => sum + (g.atRisk ? g.prob : 0),
      0,
    ) ?? 0;

  const assumptionPills: string[] = [];
  if (config.penetrance !== DEFAULT_CONFIG.penetrance) {
    assumptionPills.push(`Penetrance ${formatProbability(config.penetrance)}`);
  }
  if (config.phenocopy_rate !== DEFAULT_CONFIG.phenocopy_rate) {
    assumptionPills.push(`Phenocopy ${formatProbability(config.phenocopy_rate)}`);
  }
  if (config.de_novo_rate !== DEFAULT_CONFIG.de_novo_rate) {
    assumptionPills.push(`De novo ${formatProbability(config.de_novo_rate)}`);
  }
  if (config.allele_freq_q !== DEFAULT_CONFIG.allele_freq_q) {
    assumptionPills.push(`q ${formatProbability(config.allele_freq_q)}`);
  }
  if (config.founder_inbreeding !== DEFAULT_CONFIG.founder_inbreeding) {
    assumptionPills.push(
      config.founder_inbreeding === null
        ? 'Founder F off'
        : `Founder F ${Number(config.founder_inbreeding.toFixed(4))}`,
    );
  }

  const stepPredictionTarget = (delta: number) => {
    if (!selected || persons.length === 0) return;
    const index = persons.findIndex((person) => person.id === selected.id);
    const next = persons[(Math.max(0, index) + delta + persons.length) % persons.length];
    if (next) selectPerson(next.id);
  };

  return (
    <>
      {persons.length === 0 && (
        <section className="panel">
          <div className="panel-head">
            <h2>Model screen</h2>
            <span className="panel-note">6 models · whole pedigree</span>
          </div>
          <p className="empty-note">
            Nothing to screen yet: add people on the chart, record a phenotype, and the six
            inheritance models appear here.
          </p>
        </section>
      )}

      {persons.length > 0 && (
      <section className="panel">
        <div className="panel-head">
          <h2>Model screen</h2>
          <span className="panel-note">
            {selected ? `${selected.label} · 6 models` : '6 models · whole pedigree'}
          </span>
        </div>
        {assumptionPills.length > 0 && (
          <div className="assumption-strip" role="status" aria-label="Active assumptions">
            <span className="assumption-label">Assumptions</span>
            {assumptionPills.map((pill) => (
              <span key={pill} className="assumption-pill">
                {pill}
              </span>
            ))}
            {onOpenSettings && (
              <button type="button" className="text-button" onClick={onOpenSettings}>
                Edit
              </button>
            )}
          </div>
        )}
        <div className="models-summary" aria-live="polite">
          <span>Model posterior · equal priors · not a disease probability.</span>
          <details className="models-info">
            <summary aria-label="About model posteriors">?</summary>
            <div className="models-info-panel">
              <p>
                {focusedMode && selected
                  ? `Pedigree evidence for ${meta?.name}: target ${selected.label}; parents contribute inheritance information; affected and unaffected children provide phenotype evidence.`
                  : 'Choose a person and inheritance model to inspect family evidence.'}
              </p>
              <p>
                The percentage beside each model is its posterior share of the pedigree
                evidence (equal priors), not a disease probability. Compatible means recorded
                phenotypes and markers do not contradict the model.
                {hasEvidence && toppedPosterior > 0 && posteriorTied
                  ? ' No model leads: the posteriors tie within rounding.'
                  : ''}
              </p>
            </div>
          </details>
        </div>
        {/* Column header for the matrix: the model posterior is a whole-pedigree
            share with equal priors, and the tail chip is a compatibility
            verdict, not the row's selection state. */}
        <div className="mode-matrix-head">
          <span className="mode-matrix-head-model">Model</span>
          <span className="mode-matrix-head-verdict">Verdict</span>
          <span className="mode-matrix-head-posterior">
            Model posterior · equal priors
          </span>
        </div>
        <ul className="mode-list">
          {orderedModes.map((mode) => {
            // A stale or renamed solver mode must degrade to its raw id, not
            // throw during render: isUsableReport only checks that it is a
            // string, so this map can miss.
            const info = MODE_META.get(mode.mode);
            const modeName = info?.name ?? mode.mode;
            const modeShort = info?.short ?? mode.mode;
            const posterior = posteriorByMode.get(mode.mode) ?? 0;
            const personEntry = selectedByMode.get(mode.mode);
            const isConflict = Boolean(selected && mode.conflicts.includes(selected.id));
            const isTopRanked =
              hasEvidence &&
              toppedPosterior > 0 &&
              !posteriorTied &&
              posterior === toppedPosterior;
            return (
              <li key={mode.mode} className={isTopRanked ? 'top-ranked-mode' : ''}>
                <button
                  type="button"
                  className={`mode-row ${mode.mode === focusedMode ? 'is-focused' : ''}`}
                  aria-pressed={mode.mode === focusedMode}
                  onClick={() => onFocusMode(mode.mode)}
                >
                  <span className="mode-code" aria-hidden>
                    {modeShort}
                  </span>
                  <span className="mode-body">
                    <span className="mode-name">{modeName}</span>
                    <span className="mode-example" title={info?.examples}>
                      {info?.examples}
                    </span>
                    {selected && (
                      <span className={`mode-person ${isConflict ? 'is-conflict' : ''}`}>
                        <span className="mode-person-name">{selected.label}</span>
                        <span
                          className="mode-person-genotype"
                          title={`Genotype distribution for ${selected.label} under ${modeName}: ${genotypeSummary(personEntry)}`}
                        >
                          {/* The row carries the genotype label only; the raw
                              percentages belong to the focused genotype readout
                              and stay available to assists through the
                              visually hidden text and tooltip. */}
                          <span className="mode-person-genotype-label" aria-hidden>
                            {genotypeLabels(personEntry)}
                          </span>
                          <span className="visually-hidden">
                            {' '}genotype distribution {genotypeSummary(personEntry)}
                          </span>
                          {marginalisesSex(selected) && (
                            <span className="mode-person-sex-note">
                              {' '}· sex unknown: both readings weighed
                            </span>
                          )}
                        </span>
                        {isConflict && <span className="tag tag-risk">conflict</span>}
                      </span>
                    )}
                  </span>
                  <span className="mode-tail">
                    {hasEvidence ? (
                      <StatusChip status={modeStatusOf(mode)} />
                    ) : (
                      <span className="status status-neutral" title="No evidence yet">
                        <span className="status-label">Not screened</span>
                      </span>
                    )}
                    <span
                      className="mode-posterior"
                      title="Model posterior: this model's share of the pedigree evidence, with equal priors. Not a disease probability."
                    >
                      {/* The styled label is display:none, which also hides it
                          from the accessibility tree; a visually hidden copy
                          keeps the number from being announced bare
                          ("Compatible 42.0%"). */}
                      <span className="mode-posterior-label" aria-hidden>
                        posterior
                      </span>
                      <span className="visually-hidden">model posterior </span>
                      {hasEvidence ? formatPercent(posterior) : '—'}
                    </span>
                  </span>
                  {/* One line for the whole row, outside the text column, so the
                      six bars share one scale and the rank marker costs no width. */}
                  <span className="mode-posterior-bar" aria-hidden>
                    <span
                      className={isTopRanked ? 'is-leading' : undefined}
                      style={{
                        width: hasEvidence
                          ? `${Math.max(0, Math.min(100, posterior * 100))}%`
                          : '0%',
                      }}
                    />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        <h3 className="analysis-layer-title">Person inheritance analysis</h3>
        {selected ? (
          <div className="individual-selector" role="group" aria-label="Select prediction target">
            <span>Prediction target</span>
            <div className="individual-selector-row">
              <button
                type="button"
                className="small-button"
                aria-label="Previous prediction target"
                onClick={() => stepPredictionTarget(-1)}
              >
                Prev
              </button>
              <select
                aria-label="Select prediction target"
                value={selected.id}
                onChange={(event) => selectPerson(event.target.value)}
              >
                {persons.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.label} — {person.sex} · {phenotypeLabel(person)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="small-button"
                aria-label="Next prediction target"
                onClick={() => stepPredictionTarget(1)}
              >
                Next
              </button>
            </div>
          </div>
        ) : <p className="empty-note">Select a person in the pedigree to view genotype predictions.</p>}
        <details
          className={`mode-detail ${modeReport ? `status-border-${modeStatusOf(modeReport)}` : ''}`}
          open={modeDetailOpen}
          onToggle={(event) => setModeDetailOpen(event.currentTarget.open)}
        >
          <summary className="mode-detail-summary" aria-label={`${meta?.name ?? focusedMode} detail`}>
            <span className="mode-detail-summary-head">
              <span className="mode-detail-summary-title">
                {meta?.name} · {selected ? `${selected.label} under this model` : 'whole pedigree'}
              </span>
              <span className="mode-detail-summary-meta">
                {hasEvidence && modeReport ? (
                  <StatusChip status={modeStatusOf(modeReport)} />
                ) : (
                  <span className="status status-neutral">Not screened</span>
                )}
                <span className="mode-detail-posterior" title="Model posterior: this model's share of the pedigree evidence, with equal priors. Not a disease probability.">
                  model posterior {hasEvidence && modeReport ? formatPercent(focusedPosterior) : '—'}
                </span>
              </span>
              <span className="mode-detail-summary-hint" />
            </span>
          </summary>
        <details className="evidence-expansion">
          <summary>Why this model fits · view pedigree evidence</summary>
          <p>
            {modeReport?.explanation ??
              (persons.length === 0
                ? 'No pedigree data yet. Add people to screen inheritance models.'
                : 'No analysis yet for this chart: the report appears after the first solve.')}
          </p>
          <p>Parents provide inheritance information. Affected and unaffected relatives provide phenotype evidence. Missing relationships or phenotype data limit interpretation.</p>
          {modeReport && modeReport.conflicts.length > 0 && <p>Contradictory observations: {modeReport.conflicts.map((id) => report.individuals.find((person) => person.id === id)?.label ?? id).join(', ')}.</p>}
        </details>
          <div className="mode-detail-head">
            <h3>{meta?.name}</h3>
            {hasEvidence && modeReport ? (
              <StatusChip status={modeStatusOf(modeReport)} />
            ) : (
              <span className="status status-neutral">Not screened</span>
            )}
          </div>
          <p className="mode-explanation">
            {hasEvidence && modeReport
              ? modeReport.explanation
              : !modeReport
                ? persons.length === 0
                  ? 'No pedigree data yet. Add people to screen inheritance models.'
                  : 'No analysis yet for this chart: the report appears after the first solve.'
                : hasRecordedPhenotype || hasMarkerEvidence
                  ? 'Add at least two people to screen this model. A single person carries no inheritance evidence to weigh.'
                  : 'No phenotype recorded yet. Set anyone to affected or unaffected to screen the six models.'}
          </p>
          {allSixFit && (
            <p className="footnote">
              {hasMarkerEvidence
                ? 'All six models fit: the recorded phenotypes and markers do not separate them.'
                : 'All six models fit: no affected phenotype yet separates them.'}
            </p>
          )}
          {selected && (
            <div className="person-readout">
              <div className="person-readout-head">
                <div className="person-readout-label">
                  <span className="person-readout-title">
                    Genotype distribution for {selected.label} under this model
                  </span>
                  <span className="person-readout-scope">
                    Most likely genotype(s) for this person
                  </span>
                </div>
                {/* An absent report entry is not the same answer as a
                    distribution whose every posterior is zero: say "not
                    computed yet" until a report for this selection exists. */}
                {!reportMatchesSelection || !focusedPersonEntry ? (
                  <span className="person-genotypes is-empty">not computed yet</span>
                ) : focusedPersonHasFit ? (
                  <span className="person-genotypes">
                    {genotypeSummary(focusedPersonEntry)}
                  </span>
                ) : (
                  <span className="person-genotypes is-empty">no possible genotype</span>
                )}
              </div>
              {marginalisesSex(selected) && (
                <p className="footnote">
                  Sex is not recorded for {selected.label}, so this distribution weighs both the
                  male and the female genotype readings.
                </p>
              )}
              {reportMatchesSelection && focusedPersonEntry && !focusedPersonHasFit && (
                <p className="inline-warn">
                  This model cannot assign {selected.label} a genotype while the rest of the
                  pedigree is as observed.
                </p>
              )}
              {(!reportMatchesSelection || !focusedPersonEntry) && (
                <p className="empty-note">
                  No genotype has been computed for {selected.label} under this model yet. The
                  readout updates after the next solve.
                </p>
              )}
              <div className="person-risk-grid">
                {/* Without a fit there is no risk to print; a zero would read as
                    certainty that this person cannot carry the allele. The
                    carrier number is heterozygous carrier probability, not
                    disease risk: an affected homozygote has none. */}
                <span>
                  Het. carrier{' '}
                  <strong>
                    {!focusedPersonHasFit
                      ? '—'
                      : focusedPersonTop?.atRisk
                        ? `affected (${focusedPersonTop.label})`
                        : formatPercent(focusedPersonEntry?.carrierRisk ?? 0)}
                  </strong>
                </span>
                <span>
                  {/* atRisk is a genotype flag: with penetrance < 1 or
                      phenocopy > 0 this sum is not P(affected). */}
                  At-risk genotype{' '}
                  <strong title="Summed posterior of at-risk genotypes, not the probability of being affected when penetrance is below 1 or phenocopy above 0">
                    {reportMatchesSelection && focusedPersonHasFit
                      ? formatPercent(focusedAffectedRisk)
                      : '—'}
                  </strong>
                </span>
                <span
                  title={
                    !reportMatchesSelection || !selectedEvidence
                      ? `No evidence has been computed for ${selected.label} yet`
                      : selectedEvidence.informative
                        ? `How much ${selected.label}'s own phenotype favours this model, holding the rest of the pedigree fixed`
                        : `${selected.label} has no parent or child in this pedigree, so their phenotype carries no segregation evidence`
                  }
                >
                  Their evidence{' '}
                  <strong>
                    {reportMatchesSelection && selectedEvidence?.informative
                      ? formatPercent(focusedPersonEvidence)
                      : '—'}
                  </strong>
                </span>
              </div>
            </div>
          )}
          <div className="posterior-readout">
            <div className="posterior-readout-heading">
              <span className="posterior-readout-title">
                Model posterior given this pedigree
              </span>
              <span className="posterior-readout-qualifier">
                Not a disease probability
              </span>
            </div>
            <strong>{hasEvidence && modeReport ? formatPercent(focusedPosterior) : '—'}</strong>
          </div>
          <p className="footnote">
            The pedigree posterior normalises each model's marginal likelihood across the six
            models with equal priors. “{selected ? `${selected.label}'s` : 'Personal'} evidence” is a
            different number: how much this person's phenotype alone favours the model, holding
            everyone else fixed.
          </p>
          {modeReport && modeReport.conflicts.length > 0 && (
            <div className="conflict-line">
              <span className="conflict-label">Conflicting individuals</span>
              <div className="chips">
                {modeReport.conflicts.map((id) => {
                  const person = report.individuals.find((p) => p.id === id);
                  return (
                    <button
                      type="button"
                      key={id}
                      className="conflict-chip"
                      onClick={() => selectFromDetail(id)}
                    >
                      {person?.label ?? id}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {modeReport?.truncated && (
            <p className="inline-warn">
              {modeReport.truncationReason ??
                'This pedigree exceeded the exact-enumeration budget. Posteriors are partial; the verdict remains valid when at least one assignment was found.'}
            </p>
          )}
          <details className="advisor">
            <summary>What should I record next?</summary>
            <p className="footnote">
              Each answer re-solves {meta?.name ?? focusedMode} exactly, once with the person
              affected and once unaffected. It is a hint about which observation separates the
              model, not a diagnosis.
            </p>
            <button
              type="button"
              className="small-button"
              onClick={runAdvisor}
              disabled={advisorBusy}
            >
              {advisorBusy ? 'Scoring…' : 'Score the unrecorded phenotypes'}
            </button>
            {advisorError && (
              <p className="form-error" role="alert">
                {advisorError}
              </p>
            )}
            {advisor && advisor.length === 0 && (
              <p className="empty-note">
                {everyPhenotypeRecorded
                  ? 'Every phenotype is recorded; nothing to score.'
                  : unrecordedCount > ADVISOR_MAX_SCORED
                    ? `None of the first ${ADVISOR_MAX_SCORED} unrecorded people would change this model’s reading; the other ${unrecordedCount - ADVISOR_MAX_SCORED} were not scored in this run.`
                    : 'No unrecorded phenotype would change this model’s reading.'}
              </p>
            )}
            {advisor && advisor.length > 0 && (
              <ul className="advisor-list">
                {advisor.map((entry) => (
                  <li key={entry.id}>
                    <button
                      type="button"
                      className="advisor-person"
                      onClick={() => selectFromDetail(entry.id)}
                    >
                      {entry.label}
                    </button>
                    <span>
                      if affected: <StatusChip status={entry.ifAffected} />
                    </span>
                    <span>
                      if unaffected: <StatusChip status={entry.ifUnaffected} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </details>
        </details>
      </section>
      )}
    </>
  );
}
