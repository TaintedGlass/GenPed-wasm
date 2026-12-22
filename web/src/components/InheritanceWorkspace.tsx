/**
 * The Inheritance workspace: what was observed next to what was inferred.
 *
 * The two columns never merge on their own. The observed column is a genotype
 * call read from the imported dataset. The inferred column is a posterior from
 * the peeling solver, computed from phenotypes. A call reaches the solver only
 * when the user declares a marker and its disease allele, and the panel says
 * which marker is in force instead of implying that every call is used.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type {
  AnalysisReport,
  GenotypeProbability,
  InheritanceMode,
  Person,
} from '../types/genetics';
import { MODES, phenotypeLabel, topGenotype } from '../types/genetics';
import { callGenotype } from '../types/genomics';
import { PAGE_SIZE, type GenomicsApi } from '../genomics/useGenomics';
import { WorkspaceInfo } from './WorkspaceInfo';
import { genotypeDistribution } from '../genomics/filters';
import { loadGeneCatalogue } from '../genomics/catalogue';
import { formatPercentCell } from '../utils/percent';
import { plural } from '../utils/plural';
import { modeStatusOf, modeStatusSummary } from '../utils/modeStatus';
import type { DosageTable } from '../genomics/markerEvidence';
import {
  declarationCovers,
  declaredMarkerIds,
  type DeclaredMarker,
  type HaplotypeDosageTable,
} from '../genomics/declaredEvidence';
import { expectedDiseaseCopies } from '../genomics/haplotypeEvidence';
import {
  bayesSpread as bayesSpreadOf,
  describeBayesFactor,
  formatLog10BF,
  isTied,
  log10BayesFactors,
} from '../engine/bayes';
import { GxEmpty, GenomicFilterBar, statusChip } from './GenomicControls';
import { MarkerTable } from './MarkerTable';
import { useMarkerRead } from './useMarkerRead';
import { EvidenceWizard, type EvidenceWizardStep } from './EvidenceWizard';
import { registerPersonLabels, unregisterPersonLabels } from '../genomics/evidenceWorkflow';
import { loadBundledDemo } from '../genomics/bundledDemo';

interface Props {
  api: GenomicsApi;
  persons: Person[];
  report: AnalysisReport;
  focusedMode: InheritanceMode;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onOpenImport: () => void;
  /** Markers the user has declared as evidence, in the order they added them. */
  evidence: DeclaredMarker[];
  /** The dosage table read for each marker, keyed by marker id (never by position). */
  dosage: ReadonlyMap<string, DosageTable>;
  /** Weigh each call by the quality it was reported with. */
  weighByQuality: boolean;
  onWeighByQuality: (next: boolean) => void;
  onEvidence: (next: DeclaredMarker[]) => void;
  /** Focus a model from the support chart, the same call the mode list makes. */
  onFocusMode: (mode: InheritanceMode) => void;
}

export function InheritanceWorkspace({
  api,
  persons,
  report,
  focusedMode,
  selectedId,
  onSelect,
  onOpenImport,
  evidence,
  dosage,
  weighByQuality,
  onWeighByQuality,
  onEvidence,
  onFocusMode,
}: Props) {
  const [openMarker, setOpenMarker] = useState<string | null>(null);
  // A marker id belongs to one dataset: after a chart or dataset switch the
  // old id names nothing, and its detail would sit under a new table.
  useEffect(() => {
    setOpenMarker(null);
  }, [api.dataset]);
  /** The evidence wizard, its current step and any markers it starts with. */
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardStep, setWizardStep] = useState<EvidenceWizardStep>('source');
  const [wizardMarkers, setWizardMarkers] = useState<string[]>([]);
  const markerTableRef = useRef<HTMLDivElement | null>(null);
  /** The control the wizard was opened from, so focus can return to it. */
  const wizardOpenerRef = useRef<HTMLElement | null>(null);
  /** True once a model row has been chosen, which opens the calls behind it. */
  const [drilldown, setDrilldown] = useState(false);
  /** Modes the dataset's own genes point at, with the genes behind each. */
  const [modeSuggestions, setModeSuggestions] = useState<
    { mode: InheritanceMode; genes: string[] }[]
  >([]);
  const segregationRef = useRef<HTMLDivElement | null>(null);
  const drilldownRef = useRef<HTMLDivElement | null>(null);
  const scopeRef = useRef(api.scope);
  scopeRef.current = api.scope;
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoError, setDemoError] = useState<string | null>(null);

  useEffect(() => {
    setDemoBusy(false);
    setDemoError(null);
  }, [api.scope]);

  const loadDemo = async () => {
    const askedFor = api.scope;
    setDemoBusy(true);
    setDemoError(null);
    try {
      const result = await loadBundledDemo(api);
      if (scopeRef.current !== askedFor) return;
      if (!result.ok) {
        setDemoError(result.message);
        return;
      }
      if (result.markerId) {
        const markerId = result.markerId;
        const remaining = evidence.filter((entry) => !declarationCovers(entry, markerId));
        onEvidence([
          ...remaining,
          { markerId, diseaseAllele: 'ALT', errorRate: 0.001, minQuality: 0 },
        ]);
      }
    } catch (cause) {
      if (scopeRef.current !== askedFor) return;
      setDemoError(cause instanceof Error ? cause.message : 'The bundled sample could not be read.');
    } finally {
      if (scopeRef.current === askedFor) setDemoBusy(false);
    }
  };

  // The marker table is long, so a click on a row can open its answer two
  // screens below. Bring the block into view and move focus into it, or the
  // click reads as doing nothing.
  useEffect(() => {
    if (!openMarker) return;
    const node = segregationRef.current;
    if (!node) return;
    node.scrollIntoView({ block: 'start' });
    node.querySelector<HTMLElement>('h4')?.focus();
  }, [openMarker]);

  // The drilldown is inserted together with its content inside a live region,
  // which is not reliably announced. Move focus to its heading, as the
  // segregation block above does, so the open is both heard and reachable.
  useEffect(() => {
    if (!drilldown) return;
    drilldownRef.current?.querySelector<HTMLElement>('h4')?.focus();
  }, [drilldown]);

  // The evidence wizard hands the validator calls, not people, so the sentences
  // it builds would otherwise name store ids. Register this chart's labels by
  // scope for the wizard's lifetime; an edit refreshes them and unmounting
  // drops them.
  useEffect(() => {
    registerPersonLabels(
      api.scope,
      new Map(persons.map((person) => [person.id, person.label])),
    );
    return () => unregisterPersonLabels(api.scope);
  }, [api.scope, persons]);
  /** Hooks run before the early return below, or the count changes between renders. */
  const weightToggleId = useId();
  // Above the no-dataset return: a hook after it would run only once a dataset
  // exists, and React refuses a changing hook count.
  const markerRead = useMarkerRead(api.store, openMarker, api.dataset);
  const mode = report.modes.find((entry) => entry.mode === focusedMode) ?? report.modes[0];
  const meta = MODES.find((entry) => entry.id === focusedMode);

  // A gene in the calls is a reason to look at one model rather than another:
  // the curated catalogue states an inheritance for each gene's diseases. This
  // only suggests the next row to open; the solver still decides.
  useEffect(() => {
    const genes = api.dataset?.genes ?? [];
    if (genes.length === 0) {
      setModeSuggestions([]);
      return;
    }
    let cancelled = false;
    void loadGeneCatalogue()
      .then((catalogue) => {
        if (cancelled) return;
        const byMode = new Map<InheritanceMode, Set<string>>();
        for (const gene of catalogue.genesInUse(genes)) {
          for (const mode of gene.inheritance) {
            const set = byMode.get(mode) ?? new Set<string>();
            set.add(gene.gene);
            byMode.set(mode, set);
          }
        }
        setModeSuggestions(
          [...byMode.entries()]
            .map(([mode, set]) => ({ mode, genes: [...set].sort() }))
            .sort((a, b) => b.genes.length - a.genes.length),
        );
      })
      .catch(() => {
        // The catalogue is a suggestion source; a failed chunk load is no
        // suggestions, not an unhandled rejection.
        if (!cancelled) setModeSuggestions([]);
      });
    return () => {
      cancelled = true;
    };
  }, [api.dataset]);

  /** Decades of evidence the bars span before they stop growing. */
  const BAYES_SPAN = 6;

  if (!api.dataset) {
    return (
      <section className="gx-workspace" aria-label="Inheritance">
        <header className="gx-workspace-head">
          <div className="gx-workspace-title">
            <h2>Inheritance</h2>
            <WorkspaceInfo kind="inheritance" />
          </div>
        </header>
        <GxEmpty
          title="No dataset is loaded"
          hint="Import genotype data to compare observed calls with the genotypes the solver infers. The pedigree screen is unchanged by this: it works from phenotypes alone."
          action={
            <div className="gx-empty-actions">
              <button
                type="button"
                className="primary-button"
                onClick={() => void loadDemo()}
                disabled={demoBusy}
              >
                {demoBusy ? 'Loading demo…' : 'Load bundled demo (no wizard)'}
              </button>
              <button type="button" className="small-button" onClick={onOpenImport}>
                Import your own VCF / CSV…
              </button>
              {demoError && <p className="gx-error gx-empty-error">{demoError}</p>}
            </div>
          }
        />
      </section>
    );
  }

  const distribution = genotypeDistribution(markerRead.rows);
  const bayes = log10BayesFactors(
    report.modes.map((entry) => ({
      mode: entry.mode,
      logLikelihood: entry.logLikelihood,
      status: modeStatusOf(entry),
    })),
  );
  /**
   * The declared entry covering the open marker, if any.
   *
   * Coverage, not id equality: a marker inside a merged haplotype group is
   * already evidence, and offering to "declare" it again would replace that
   * group. The group's own key matches directly, so "Inspect" on a merged
   * declaration opens the group block instead of a marker that does not exist.
   * The page-marker list reads coverage the same way.
   */
  const declaredEntry = openMarker
    ? evidence.find(
        (entry) => entry.markerId === openMarker || declarationCovers(entry, openMarker),
      ) ?? null
    : null;
  const declaredHere = declaredEntry !== null;
  const declaredTable = declaredEntry ? dosage.get(declaredEntry.markerId) ?? null : null;
  /** The merged group behind the open id, when the open id is inside one. */
  const openHaplotype = declaredEntry?.haplotype ? declaredEntry : null;
  const openHaplotypeTable = openHaplotype
    ? ((dosage.get(openHaplotype.markerId) as HaplotypeDosageTable | undefined) ?? null)
    : null;
  const bayesSpread = bayesSpreadOf(bayes, BAYES_SPAN);
  const modelsTied = isTied(bayes, BAYES_SPAN);
  /**
   * Best-supported model first.
   *
   * `log10BayesFactors` returns rows in the solver's fixed model order, so an
   * unranked chart could put a ruled-out model above the leader with a
   * full-length bar. Ranked models sort by their factor, highest first (the
   * leader is 0); models with no factor at all (ruled out or too complex)
   * follow every ranked one, keeping their relative order from the stable sort.
   */
  const rankedBayes = [...bayes].sort((a, b) => {
    if (a.log10BF === null || b.log10BF === null) {
      return a.log10BF === b.log10BF ? 0 : a.log10BF === null ? 1 : -1;
    }
    return b.log10BF - a.log10BF;
  });
  /** One row per declared call the solver actually read, for the drilldown. */
  const drillRows = evidence.flatMap((entry) => {
    const table = dosage.get(entry.markerId);
    if (!table) return [];
    if (entry.haplotype) {
      // A merged group has no integer dosage; the expected copy count under
      // its normalised vector is the honest single number to list.
      const group = (table as HaplotypeDosageTable).haplotype;
      if (!group) return [];
      return group.persons.map((id) => ({
        key: `${entry.markerId}-${id}`,
        markerId: `haplotype: ${group.markers.join(', ')}`,
        id,
        copies: expectedDiseaseCopies(group.likelihoods[id] ?? []),
        errorRate: table.evidence_error_rate,
        haplotype: true,
      }));
    }
    return Object.entries(table.observed_dosages).map(([id, copies]) => ({
      key: `${entry.markerId}-${id}`,
      markerId: entry.markerId,
      id,
      copies,
      errorRate: table.evidence_error_rate,
      haplotype: false,
    }));
  });

  /** Unique markers on the page as shown, so one can be declared from the list. */
  const pageMarkers: { markerId: string; label: string; gene: string | null; calls: number }[] = [];
  for (const row of api.page?.rows ?? []) {
    const found = pageMarkers.find((entry) => entry.markerId === row.call.markerId);
    if (found) found.calls += 1;
    else
      pageMarkers.push({
        markerId: row.call.markerId,
        label: row.marker?.rsid ?? row.call.markerId,
        gene: row.call.gene ?? null,
        calls: 1,
      });
  }

  /** Open the wizard at a step, optionally with markers already picked. */
  const openWizard = (step: EvidenceWizardStep = 'source', markers: string[] = []) => {
    wizardOpenerRef.current =
      document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : null;
    setWizardMarkers(markers);
    setWizardStep(step);
    setWizardOpen(true);
  };

  /** Close the wizard and put focus back where it was opened from. */
  const closeWizard = () => {
    setWizardOpen(false);
    const opener = wizardOpenerRef.current;
    wizardOpenerRef.current = null;
    if (opener?.isConnected) {
      opener.focus();
      return;
    }
    // Applying evidence can remove the control the wizard was opened from
    // (the empty state is replaced by the declared list). Focus the nearest
    // surviving control instead of dropping the user back on the body.
    (
      document.querySelector<HTMLElement>('.ev-declared-head button') ?? markerTableRef.current
    )?.focus();
  };

  /** Bring the marker table into view and move focus into it. */
  const reviewCalls = () => {
    const node = markerTableRef.current;
    if (!node) return;
    node.scrollIntoView({ block: 'center' });
    // A <tr> is not focusable: its marker button is the row's one keyboard
    // stop. The sort button is the fallback for an empty table.
    (
      node.querySelector<HTMLElement>('.gx-table tbody .gx-row-select') ??
      node.querySelector<HTMLElement>('.gx-sort')
    )?.focus();
  };

  /**
   * Add the wizard's drafts to the declared evidence. A marker that is already
   * declared is updated in place rather than listed twice: two entries for one
   * marker would be read as two independent observations of the same call.
   *
   * A haplotype group covers all of its members, so declaring any one of them
   * removes the group (and declaring a group removes the members): the same
   * call must not be read both inside and beside the merged likelihood.
   */
  const applyDrafts = (drafts: DeclaredMarker[]) => {
    const replaced = new Set(drafts.flatMap((draft) => declaredMarkerIds(draft)));
    onEvidence([
      ...evidence.filter((entry) => !declaredMarkerIds(entry).some((id) => replaced.has(id))),
      ...drafts,
    ]);
  };

  return (
    <section className="gx-workspace" aria-label="Inheritance">
      <header className="gx-workspace-head">
        <div>
          <div className="gx-workspace-title">
            <h2>Inheritance</h2>
            <WorkspaceInfo kind="inheritance" />
          </div>
          <p className="gx-muted">
            {api.dataset.name} · {api.dataset.markerCount.toLocaleString()} marker
            {api.dataset.markerCount === 1 ? '' : 's'} ·{' '}
            {api.dataset.callCount.toLocaleString()} call
            {api.dataset.callCount === 1 ? '' : 's'} · {meta?.name ?? focusedMode} · solver reading{' '}
            <strong>{modeStatusSummary(mode ? modeStatusOf(mode) : undefined)}</strong>
          </p>
        </div>
      </header>

      {evidence.length === 0 ? (
        <GxEmpty
          title="No marker declared as evidence"
          hint={`Observed calls are the genotypes in ${api.dataset.name}; inferred genotypes are posteriors from the peeling solver. Only a marker you declare is read as evidence.`}
          action={
            <div className="gx-empty-actions">
              <button type="button" className="primary-button" onClick={() => openWizard('source')}>
                Declare marker evidence
              </button>
              <button type="button" className="small-button" onClick={() => openWizard('mapping')}>
                Use a saved configuration
              </button>
              <button type="button" className="text-button" onClick={reviewCalls}>
                Review the calls
              </button>
            </div>
          }
        />
      ) : (
        <p className="gx-note">
          <strong>Observed</strong> calls are the genotypes in {api.dataset.name};{' '}
          <strong>inferred</strong> genotypes are posteriors from the peeling solver. Only a marker
          you declare below is read as evidence; the (i) above has the method and caveats.
        </p>
      )}

      {evidence.length > 0 && (
        <section className="ev-declared" aria-label="Declared evidence">
          <div className="ev-declared-head">
            <h3 className="gx-subhead">Declared evidence</h3>
            <button type="button" className="text-button" onClick={() => openWizard('source')}>
              Add markers
            </button>
          </div>
          <ul className="gx-declared">
            {evidence.map((entry) => {
              const table = dosage.get(entry.markerId);
              const haplotype = entry.haplotype;
              const group = haplotype ? ((table as HaplotypeDosageTable | undefined)?.haplotype ?? null) : null;
              return (
                <li key={entry.markerId}>
                  <span className="gx-person">
                    {haplotype
                      ? `haplotype: ${haplotype.members.map((member) => member.markerId).join(', ')}`
                      : entry.markerId}
                  </span>
                  <span className="gx-muted gx-small">
                    {haplotype ? (
                      <>
                        {group
                          ? `${group.markers.length} markers · ${group.persons.length} people read`
                          : `${haplotype.members.length} markers`}
                        {' · phase-based summary, not a linkage or recombination model'}
                      </>
                    ) : (
                      <>
                        {entry.diseaseAllele} allele
                        {table
                          ? ` · ${Object.keys(table.observed_dosages).length} usable, ${table.unusable} not used`
                          : ''}
                      </>
                    )}
                  </span>
                  <button
                    type="button"
                    className="text-button"
                    aria-label={`Inspect ${entry.markerId}`}
                    onClick={() => setOpenMarker(entry.markerId)}
                  >
                    Inspect
                  </button>
                  <button
                    type="button"
                    className="text-button"
                    aria-label={`Remove ${entry.markerId} from declared evidence`}
                    onClick={() =>
                      onEvidence(evidence.filter((item) => item.markerId !== entry.markerId))
                    }
                  >
                    Remove
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {modeSuggestions.length > 0 && (
        <div
          className="gx-suggest"
          role="group"
          aria-label="Models suggested by the genes in this dataset"
        >
          <span className="gx-suggest-label">Genes in your calls suggest</span>
          {modeSuggestions.map(({ mode: suggested, genes }) => (
            <button
              key={suggested}
              type="button"
              className={`gx-chip gx-suggest-chip ${suggested === focusedMode ? 'is-active' : ''}`}
              aria-pressed={suggested === focusedMode}
              title={`${genes.slice(0, 8).join(', ')}${genes.length > 8 ? '…' : ''}`}
              onClick={() => onFocusMode(suggested)}
            >
              {MODES.find((entry) => entry.id === suggested)?.short ?? suggested} ·{' '}
              {genes.length} gene{genes.length === 1 ? '' : 's'}
            </button>
          ))}
          <span className="gx-muted gx-small">
            from the curated catalogue; a suggestion, not a verdict
          </span>
        </div>
      )}

      {/* With no report there is no comparison to draw, and a chart of nothing
          must not say "all 0 models are within 0.00 decades", so the whole block
          waits for a report. */}
      {bayes.length > 0 && (
        <>
          {/* Ranked bars, not a table: bar length is support, so the best model
            fills its track and a model six or more decades behind empties its
            own, making the ranking visible before it is read. The best
            supported model carries the accent and everything else is neutral;
            models that tie for best share the accent, because both of them do
            lead. */}
          <div className="gx-bayes">
            <div className="gx-bayes-head">
            <h3 className="gx-subhead">How much the data favour each model</h3>
            <span className="gx-bayes-axis">
              log10 Bayes factor, relative to the best-supported model ·{' '}
              {modelsTied
                ? `spread across the ${bayes.length} models`
                : `bar length is support · 0 to ${BAYES_SPAN}+ decades below it`}
            </span>
            </div>
            <ol
              className="gx-bayes-list"
              aria-label="log10 Bayes factor, relative to the best-supported model"
            >
            {rankedBayes.map((entry) => {
              const ruledOut = entry.log10BF === null;
              const decades = ruledOut || entry.log10BF === null
                ? BAYES_SPAN
                : Math.min(BAYES_SPAN, Math.abs(entry.log10BF));
              // The bar is support, not distance: the leader (0 decades below
              // the best) fills the track, and a model at the span or beyond
              // empties it, so the longest bar belongs to the best model.
              const support = (BAYES_SPAN - decades) / BAYES_SPAN;
              const leads = entry.log10BF === 0;
              return (
                <li
                  key={entry.mode}
                  className={`gx-bayes-row${entry.mode === focusedMode ? ' is-selected' : ''}${
                    leads ? ' is-leader' : ''
                  }`}
                >
                  {/* The whole row is the target: choosing a model is what makes
                      the calls behind it worth looking at. */}
                  <button
                    type="button"
                    className="gx-bayes-hit"
                    aria-label={`Show ${
                      MODES.find((meta) => meta.id === entry.mode)?.name ?? entry.mode
                    } and the calls behind it`}
                    onClick={() => {
                      onFocusMode(entry.mode);
                      setDrilldown(true);
                    }}
                  />
                  <span className="gx-bayes-name">
                    <span className="gx-bayes-mark" aria-hidden="true" />
                    {MODES.find((meta) => meta.id === entry.mode)?.name ?? entry.mode}
                  </span>
                  {modelsTied ? (
                    <span className="gx-bayes-track is-tied" aria-hidden="true" />
                  ) : (
                    <span className="gx-bayes-track">
                      <span
                        className="gx-bayes-fill"
                        style={{ width: `${support * 100}%` }}
                      />
                    </span>
                  )}
                  <span className="gx-bayes-value is-numeric">
                    {formatLog10BF(entry.log10BF, entry.status)}
                  </span>
                  {/* When the models are tied the same sentence would repeat six
                      times, and the note under the chart already says it once. */}
                  {modelsTied ? null : (
                    <span className="gx-bayes-reading">
                      {describeBayesFactor(entry.log10BF, entry.status)}
                    </span>
                  )}
                </li>
              );
            })}
            </ol>
          </div>
          {modelsTied ? (
            <p className="gx-bayes-tied">
            All {bayes.length} models are within {bayesSpread.toFixed(2)} decades of each other. On
            these calls the data do not separate them, so no bar is drawn.
          </p>
          ) : null}
        </>
      )}

      {drilldown && (
        <div className="gx-drilldown" aria-live="polite" ref={drilldownRef}>
          <div className="gx-drilldown-head">
            <h4 tabIndex={-1}>
              Calls behind {MODES.find((meta) => meta.id === focusedMode)?.name ?? focusedMode}
            </h4>
            <button type="button" className="text-button" onClick={() => setDrilldown(false)}>
              Close
            </button>
          </div>
          {evidence.length === 0 ? (
            <p className="gx-muted gx-small">
              No marker is declared as evidence, so no call moved this comparison: the six models
              are weighed on phenotypes alone.
            </p>
          ) : drillRows.length === 0 ? (
            <p className="gx-muted gx-small">
              No usable call is available for the declared markers in this dataset, so there is
              nothing to list. Declare a marker the dataset carries, or import the calls it came
              from.
            </p>
          ) : (
            <>
              <p className="gx-muted gx-small">
                These are the calls the solver read under this screen. A dosage that disagrees with
                the genotype a model assigns is what costs that model support; nothing here says
                which model is true.
              </p>
              <div className="gx-table-scroll">
                <table className="gx-table gx-small">
                  <caption className="visually-hidden">
                    Declared calls and the dosage each one contributed
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Marker</th>
                      <th scope="col">Person</th>
                      <th scope="col" className="is-numeric">Declared dosage</th>
                      <th scope="col" className="is-numeric">Error rate used</th>
                    </tr>
                  </thead>
                  <tbody>
                    {drillRows.map((row) => (
                      <tr key={row.key}>
                        <td>{row.markerId}</td>
                        <td>{persons.find((person) => person.id === row.id)?.label ?? row.id}</td>
                        <td className="is-numeric">
                          {row.haplotype ? `${row.copies.toFixed(2)} expected` : row.copies}
                        </td>
                        <td className="is-numeric">
                          {weighByQuality ? 'per call, from quality' : row.errorRate}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      <div className="gx-table-scroll gx-inheritance-scroll">
      <table className="gx-table gx-inheritance">
        <caption className="visually-hidden">
          Observed genotype completeness beside the inferred genotype posterior
        </caption>
        <thead>
          <tr>
            <th scope="col">Person</th>
            <th scope="col">Phenotype</th>
            <th scope="col" className="is-numeric">Observed calls</th>
            <th scope="col" className="is-numeric">Completeness</th>
            <th scope="col">Inferred genotype (top)</th>
            <th scope="col" className="is-numeric">Heterozygous carrier probability</th>
          </tr>
        </thead>
        <tbody>
          {persons.map((person) => {
            const summary = api.individualSummary(person.id);
            const posterior = mode?.individuals.find((entry) => entry.id === person.id);
            const top = topGenotype(posterior?.posteriors ?? []);
            // `topGenotype` also returns null for a real genotype below the
            // printing floor, so it alone cannot tell "impossible" from "tiny".
            // Keep the best positive entry to print it rather than deny it.
            const topPositive =
              posterior?.posteriors.reduce<GenotypeProbability | null>(
                (best, entry) =>
                  entry.prob > 0 && (best === null || entry.prob > best.prob) ? entry : best,
                null,
              ) ?? null;
            const topShown = top ?? topPositive;
            return (
              <tr
                key={person.id}
                className={selectedId === person.id ? 'is-selected' : undefined}
              >
                <td data-label="Person">
                  {/* The row is a label, not a button: the one control is here,
                      so a keyboard user has a single stop per person. */}
                  <button
                    type="button"
                    className="gx-person gx-row-select"
                    aria-pressed={selectedId === person.id}
                    onClick={() => onSelect(person.id)}
                  >
                    {person.label}
                  </button>
                </td>
                <td data-label="Phenotype">{phenotypeLabel(person)}</td>
                <td data-label="Observed calls" className="is-numeric">{summary?.markers.toLocaleString() ?? '—'}</td>
                <td data-label="Completeness" className="is-numeric">{formatPercentCell(summary?.completeness ?? null, { indicateBelow: false })}</td>
                <td data-label="Inferred genotype">
                  {topShown ? (
                    <>
                      {topShown.label}{' '}
                      <span className="is-numeric">{formatPercentCell(topShown.prob)}</span>
                    </>
                  ) : posterior ? (
                    <span className="gx-muted">no possible genotype</span>
                  ) : (
                    <span className="gx-muted">
                      {mode ? 'not in this report' : 'not screened yet'}
                    </span>
                  )}
                  {' '}
                  <span className="gx-inferred-tag">inferred</span>
                </td>
                {/* A missing posterior is not a zero risk, and 0% carrier is not
                    0% affected: an affected homozygote has no carrier mass at
                    all, so the cell names the affected genotype instead. */}
                <td data-label="Heterozygous carrier" className="is-numeric">
                  {top?.atRisk ? (
                    <span className="gx-risk">affected ({top.label})</span>
                  ) : (
                    formatPercentCell(posterior?.carrierRisk ?? null)
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>

      <h3 className="gx-subhead">Segregation evidence for one marker</h3>
      <p className="gx-muted gx-small">
        Pick a marker to see who carries which observed call. A shared call across relatives is a
        comparison of records; it is not a phase, a parental origin or a causal claim.
      </p>

      {/* The same filter bar as the Genomics screen, over the same records. */}
      <GenomicFilterBar
        filter={api.filter}
        chromosomes={api.dataset.chromosomeCounts}
        genes={api.dataset.genes}
        genotypes={api.genotypes}
        onChange={(patch) => api.setFilter(patch)}
        onReset={() => api.resetFilter()}
        showIndividualControls={false}
      />

      {/* A summary of the markers this page shows, each with its own declare
          action, so reaching the evidence controls never requires remembering
          an id and opening the call-level row first. */}
      {pageMarkers.length > 0 && (
        <>
          <h4 className="gx-subhead">Markers on this page</h4>
          <ul className="gx-declared ev-page-markers" aria-label="Markers on this page and their evidence">
            {pageMarkers.map((marker) => {
              const declared = evidence.some((entry) => declarationCovers(entry, marker.markerId));
              return (
                <li key={marker.markerId}>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setOpenMarker(marker.markerId)}
                  >
                    {marker.label}
                  </button>
                  <span className="gx-muted gx-small">
                    {marker.gene ? `${marker.gene} · ` : ''}
                    {marker.calls} call{marker.calls === 1 ? '' : 's'}
                  </span>
                  <button
                    type="button"
                    className={declared ? 'text-button' : 'small-button'}
                    title={
                      declared
                        ? `Stop reading ${marker.label} as evidence`
                        : `Declare ${marker.label} as evidence in the wizard`
                    }
                    onClick={() =>
                      declared
                        ? onEvidence(
                            evidence.filter((entry) => !declarationCovers(entry, marker.markerId)),
                          )
                        : openWizard('source', [marker.markerId])
                    }
                  >
                    {declared ? 'Undeclare' : 'Declare'}
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}

      <div className="ev-marker-anchor" ref={markerTableRef} tabIndex={-1}>
        <MarkerTable
          rows={api.page?.rows ?? []}
          total={api.page?.total ?? 0}
          offset={api.offset}
          limit={PAGE_SIZE}
          sortKey={api.sort.key}
          sortDir={api.sort.dir}
          onSort={api.setSortKey}
          onPage={api.setOffset}
          onSelectMarker={setOpenMarker}
          selectedMarkerId={openMarker}
          loading={api.loading}
        truncated={Boolean(api.page?.truncated)}
          caption="Observed calls for segregation review"
          emptyTitle="No record matches these filters"
          emptyHint="Widen the filters to see more calls."
          showIndividual
          individualLabel={(id) => persons.find((person) => person.id === id)?.label ?? id}
        />
      </div>

      {openMarker && openHaplotype && (
        <div className="gx-segregation" ref={segregationRef} aria-live="polite">
          <h4 tabIndex={-1}>
            <span className="ev-marker">
              haplotype: {openHaplotype.haplotype?.members.map((member) => member.markerId).join(', ')}
            </span>
          </h4>
          <div className="gx-evidence">
            <div className="ev-review-head">
              <h5>Merged haplotype group</h5>
              <div className="ev-review-actions">
                <button
                  type="button"
                  className="text-button"
                  onClick={() =>
                    onEvidence(evidence.filter((item) => item.markerId !== openHaplotype.markerId))
                  }
                >
                  Remove
                </button>
              </div>
            </div>
            <p className="gx-muted gx-small">
              This is a phase-based summary: each person's two haplotypes across the group give a
              burden of the declared disease allele, turned into one 0/1/2-copy likelihood the
              solver reads once. It is not a linkage or recombination model, and phase
              orientation across markers is not a stored fact.
            </p>
            {openHaplotypeTable?.haplotype ? (
              <>
                <p className="gx-muted gx-small">
                  {openHaplotypeTable.haplotype.markers.length} markers ·{' '}
                  {openHaplotypeTable.haplotype.persons.length} people read.
                </p>
                <ul className="gx-haplotype-vectors">
                  {openHaplotypeTable.haplotype.persons.map((personId) => {
                    const vector = openHaplotypeTable.haplotype!.likelihoods[personId] ?? [];
                    return (
                      <li key={personId}>
                        <span className="gx-person">
                          {persons.find((person) => person.id === personId)?.label ?? personId}
                        </span>
                        <span className="gx-haplotype-vector">
                          P0 {vector[0]?.toFixed(3) ?? '—'} · P1 {vector[1]?.toFixed(3) ?? '—'} · P2{' '}
                          {vector[2]?.toFixed(3) ?? '—'}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : (
              <p className="gx-muted gx-small">The group is declared but has not been read yet.</p>
            )}
            {openHaplotypeTable && openHaplotypeTable.warnings.length > 0 && (
              <details className="gx-details">
                <summary>
                  {openHaplotypeTable.warnings.length} note
                  {openHaplotypeTable.warnings.length === 1 ? '' : 's'}
                </summary>
                <ul>
                  {openHaplotypeTable.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        </div>
      )}

      {openMarker && !openHaplotype && (
        <div className="gx-segregation" ref={segregationRef} aria-live="polite">
          <h4 tabIndex={-1}>
            <span className="ev-marker">{openMarker}</span>
          </h4>
          <div className="gx-evidence">
            <div className="ev-review-head">
              <h5>Observed calls for this marker</h5>
              <div className="ev-review-actions">
                <button
                  type="button"
                  className="small-button"
                  onClick={() => openWizard('source', [openMarker])}
                >
                  {declaredHere ? 'Update in evidence wizard' : 'Declare in evidence wizard'}
                </button>
                {declaredHere && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() =>
                      onEvidence(evidence.filter((item) => item.markerId !== declaredEntry?.markerId))
                    }
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>
            <p className="gx-muted gx-small">
              A call becomes evidence only when you declare the marker, its disease allele and a
              per-call error rate in the wizard. Every declared marker is read as an independent
              observation of the same allele count, so two markers sharpen one genotype instead of
              adding a second kind of evidence. A shared genotype still does not prove an
              inheritance path, pathogenicity or a diagnosis.
            </p>
            {markerRead.error ? (
              <p className="gx-error" role="alert">
                The calls for this marker could not be read: {markerRead.error}
              </p>
            ) : (
              <p className="gx-muted gx-small">
                {markerRead.loading
                  ? 'Reading the calls for this marker…'
                  : distribution.length > 0
                    ? `Observed: ${distribution.map((slice) => `${slice.label} ×${slice.count}`).join(' · ')}.`
                    : 'No called genotype for this marker.'}
              </p>
            )}
          <ul className="gx-marker-people">
            {markerRead.rows.map((row) => (
              <li key={row.call.individualId}>
                <span className="gx-person">
                  {persons.find((person) => person.id === row.call.individualId)?.label ??
                    row.call.individualId}
                </span>
                {statusChip(row.call.status, callGenotype(row.call))}
                <span className="gx-observed-tag">observed</span>
              </li>
            ))}
          </ul>
          {markerRead.total > markerRead.rows.length && (
            <p className="gx-muted gx-small" role="status">
              Showing the first {markerRead.rows.length.toLocaleString()} of{' '}
              {markerRead.total.toLocaleString()} observed calls for this marker.
            </p>
          )}
          <p className="gx-muted gx-small">
            Phase, ploidy, missing calls and recombination are not resolved here, so no parental
            origin is asserted.
          </p>
            {declaredHere && declaredTable && (
              <p className="gx-muted gx-small">
                Evidence in force for {openMarker}:{' '}
                {plural(Object.keys(declaredTable.observed_dosages).length, 'usable call')},{' '}
                {declaredTable.unusable} not used, error rate {declaredTable.evidence_error_rate}
                {declaredEntry?.minQuality
                  ? `, quality floor ${declaredEntry.minQuality}`
                  : ''}
                {weighByQuality ? ', weighted per call' : ''}.
              </p>
            )}
            {declaredHere && !declaredTable && (
              <p className="gx-muted gx-small">
                {openMarker} is declared as evidence, but its calls have not been read yet.
              </p>
            )}
            {declaredHere && declaredTable && declaredTable.warnings.length > 0 && (
              <details className="gx-details">
                {/* The count is calls; when no call was dropped the warnings are
                    about the marker itself, so the summary must not say 0. */}
                <summary>
                  {declaredTable.unusable > 0
                    ? `${declaredTable.unusable} call${declaredTable.unusable === 1 ? '' : 's'} not used`
                    : `${declaredTable.warnings.length} note${declaredTable.warnings.length === 1 ? '' : 's'}`}
                </summary>
                <ul>
                  {declaredTable.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </details>
            )}

            <label className="gx-evidence-toggle" htmlFor={weightToggleId}>
              <input
                id={weightToggleId}
                type="checkbox"
                checked={weighByQuality}
                onChange={(event) => onWeighByQuality(event.target.checked)}
              />
              Weigh each call by its quality (Q → 10^-Q/10)
            </label>
          </div>
        </div>
      )}

      <EvidenceWizard
        api={api}
        persons={persons}
        evidence={evidence}
        open={wizardOpen}
        initialStep={wizardStep}
        initialMarkers={wizardMarkers}
        onClose={closeWizard}
        onApply={applyDrafts}
      />
    </section>
  );
}
