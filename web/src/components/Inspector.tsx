import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  AnalysisReport,
  InheritanceMode,
  MarkerEvidenceRecord,
  ModeStatus,
  Person,
  Sex,
  SolverConfig,
  TwinZygosity,
} from '../types/genetics';
import { MODES, phenotypeLabel, topGenotype } from '../types/genetics';
import {
  consanguinityReport,
  describeConsanguinity,
  kinshipLookup,
} from '../engine/consanguinity';
import { phenotypeAdvisor, type PhenotypeSuggestion } from '../engine/advisor';
import { mzTwinSexConflictHint } from '../engine/genetics';
import { canBePartners, coupleKey, partnerIds } from '../engine/relationships';
import { formatPercent } from '../utils/percent';
import { modeStatusLabel, modeStatusMeaning } from '../utils/modeStatus';
import { IconAlert, IconCheck, IconPlus, IconTrash, IconX } from './icons';

interface Props {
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
  /**
   * Declared marker evidence in solver-wire shape. The advisor re-solves with
   * the same evidence the chart verdict used, so its advice never describes a
   * phenotype-only solve the screen has already moved past (F4).
   */
  markerEvidence?: MarkerEvidenceRecord[];
  targetPartnerId: string | null;
  onTargetPartnerChange: (id: string | null) => void;
  onFocusMode: (mode: InheritanceMode) => void;
  onConfigChange: (patch: Partial<SolverConfig>) => void;
  onResetConfig: () => void;
  onSelect: (id: string) => void;
  /** Returns a refusal message, or null when the edit was applied. */
  onUpdate: (id: string, patch: Partial<Person>, key?: string) => string | null;
  onDelete: (id: string) => void;
  onAddPartner: () => void;
  onAddChild: () => void;
  onLinkPartner: (a: string, b: string) => void;
  onUnlinkPartner: (a: string, b: string) => void;
  /** Record a symmetric twin link (and its zygosity) on both people. */
  onLinkTwin: (a: string, b: string, zygosity: TwinZygosity) => void;
  /** Clear a twin link on both people. */
  onUnlinkTwin: (a: string, b: string) => void;
  /**
   * Genomic section, mounted by the shell. Kept as a slot so the inspector never
   * learns about markers and the genomic panel never learns about the solver.
   */
  genomicSlot?: ReactNode;
}

function StatusChip({ status }: { status: ModeStatus }) {
  const icon =
    status === 'Compatible' ? (
      <IconCheck />
    ) : status === 'RuledOut' ? (
      <IconX />
    ) : (
      <IconAlert />
    );
  return (
    <span className={`status status-${status}`} title={modeStatusMeaning(status)}>
      {icon}
      <span className="status-label">{modeStatusLabel(status)}</span>
    </span>
  );
}

const MODE_META = new Map(MODES.map((m) => [m.id, m]));

/** Modes whose genotype space is split by sex. */
const SEX_LINKED_MODES = new Set<InheritanceMode>([
  'XLinkedDominant',
  'XLinkedRecessive',
  'YLinked',
]);

/** The inspector's sections, so its rail is one screen instead of four. */
const RAIL_SECTIONS = [
  ['person', 'Person'],
  ['models', 'Models'],
  ['genotypes', 'Genotypes'],
  ['settings', 'Settings'],
] as const;
type RailSection = (typeof RAIL_SECTIONS)[number][0];

function Slider({
  label,
  value,
  min,
  max,
  step,
  onChange,
  hint,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  hint: string;
}) {
  const inputId = useId();
  return (
    <div className="slider-row">
      <span className="slider-head">
        {/* The label must point at the input by id: nesting it would bind to
            the <output>, which is itself labelable and comes first. */}
        <label htmlFor={inputId}>{label}</label>
        <output htmlFor={inputId}>{formatPercent(value, { digits: step < 1 ? 2 : 0 })}</output>
      </span>
      <input
        id={inputId}
        type="range"
        min={min}
        max={max}
        step={step}
        value={Math.min(max, Math.max(min, value * 100))}
        aria-describedby={`${inputId}-hint`}
        onChange={(event) => onChange(Number(event.target.value) / 100)}
      />
      <span className="slider-hint" id={`${inputId}-hint`}>
        {hint}
      </span>
    </div>
  );
}

export function Inspector({
  genomicSlot,
  selected,
  persons,
  couples,
  report,
  reportMatchesSelection,
  reportStale,
  focusedMode,
  config,
  markerEvidence,
  targetPartnerId,
  onTargetPartnerChange,
  onFocusMode,
  onConfigChange,
  onResetConfig,
  onSelect,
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
  /** Co-twin picked but not linked yet, and the zygosity for that link. */
  const [twinChoice, setTwinChoice] = useState('');
  const [twinDraft, setTwinDraft] = useState<'' | TwinZygosity>('');
  const [twinError, setTwinError] = useState('');
  // Deleting a person silently rewrites every descent line they anchor, so it
  // asks first; the confirmation replaces the button in place.
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  /** Whether the remove disclosure itself is open, independent of confirming. */
  const [removeOpen, setRemoveOpen] = useState(false);
  const removeSummaryRef = useRef<HTMLElement | null>(null);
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
    requestAnimationFrame(() => removeSummaryRef.current?.focus());
  };
  const railRef = useRef<HTMLElement | null>(null);
  /** Set when the rail itself chose the person, so the rail does not jump. */
  const fromRail = useRef(false);
  /** Set when the mode detail chose the person, so it does not fold shut. */
  const fromDetail = useRef(false);
  const selectFromRail = (id: string) => {
    // A report can outlive its chart: after a failed solve it still names
    // people who have since been deleted, and selecting one would leave the
    // chart with a selection that no longer exists.
    if (!persons.some((person) => person.id === id)) return;
    // Re-selecting the open person is not a rail choice that should survive
    // into the next chart selection.
    fromRail.current = id !== selected?.id;
    onSelect(id);
  };
  const selectFromDetail = (id: string) => {
    // Clicking a conflict chip or an advisor row inside the open detail must
    // not fold it shut under the pointer. A stale report can name a person who
    // no longer exists; that selection is refused below, so do not arm the
    // keep-open flag for it.
    if (id !== selected?.id && persons.some((person) => person.id === id)) {
      fromDetail.current = true;
    }
    selectFromRail(id);
  };
  const [railSection, setRailSection] = useState<RailSection>('person');

  // A new selection is a new question: put the rail back at its top and on the
  // person, instead of leaving the answer 1,300px above the viewport.
  useEffect(() => {
    if (!selected?.id) return;
    if (fromRail.current) {
      // Choosing someone from the model screen or the genotype table should
      // not throw the reader out of the section they are reading, nor scroll
      // the rail back to its top.
      fromRail.current = false;
      return;
    }
    railRef.current?.scrollTo({ top: 0 });
    setRailSection('person');
  }, [selected?.id]);

  // A remove confirmation belongs to one selection and one rail visit:
  // leaving either and coming back must not reopen it (its Cancel button
  // takes focus), so the disclosure resets with them.
  useEffect(() => {
    setConfirmRemove(null);
    setRemoveOpen(false);
  }, [selected?.id, railSection]);
  /**
   * The advisor's answers, or null before it has run. On-demand because each
   * row costs two exact re-solves; cleared whenever its question changes.
   */
  const [advisor, setAdvisor] = useState<PhenotypeSuggestion[] | null>(null);
  const [advisorBusy, setAdvisorBusy] = useState(false);
  /** A failed advisor run, shown in the advisor panel (FIX-C 4). */
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  /**
   * Whether the focused mode's deep readout is open. The mode rows stay
   * always visible; only this one detail (the mode being looked at) can
   * expand, so the other five never each cost a full readout (R1.1).
   */
  const [modeDetailOpen, setModeDetailOpen] = useState(false);
  /** The person-scoped marker table mounts only while its disclosure is open. */
  const [genomicOpen, setGenomicOpen] = useState(false);
  useEffect(() => {
    setGenomicOpen(false);
  }, [selected?.id]);
  useEffect(() => {
    if (fromDetail.current) {
      fromDetail.current = false;
      return;
    }
    setModeDetailOpen(false);
  }, [focusedMode, selected?.id]);
  /** The last refused edit, printed under the editor instead of a toast. */
  const [editError, setEditError] = useState<string | null>(null);
  const edit = (patch: Partial<Person>, key?: string) => {
    if (!selected) return;
    setEditError(onUpdate(selected.id, patch, key));
  };
  /**
   * A fresh coalesce key per focus of the label field.
   *
   * The history session is keyed by the tab and never ends for `label`, so a
   * fixed key would merge a second label edit, minutes later, into the first
   * step. One key per focus keeps a burst of keystrokes together and separates
   * the next burst.
   */
  const labelSession = useRef(0);
  useEffect(() => {
    setEditError(null);
  }, [selected?.id]);

  // Spoken selection changes, kept apart from the visible person line: a
  // live region wrapped around the editable name re-reads the whole person
  // on every keystroke of the label field.
  const announcedId = useRef<string | null>(selected?.id ?? null);
  const [selectionAnnouncement, setSelectionAnnouncement] = useState('');
  useEffect(() => {
    const id = selected?.id ?? null;
    if (id === announcedId.current) return;
    announcedId.current = id;
    setSelectionAnnouncement(
      selected
        ? `Selected ${selected.label}, ${selected.sex.toLowerCase()}, ${phenotypeLabel(selected)}`
        : 'No person selected',
    );
  }, [selected]);

  // The founder-inbreeding field keeps a draft while it is typed: a number
  // input that commits on every keystroke cannot hold "0." (Number("0.") is
  // 0, so the next digit read as "05" and clamped to 1). It parses and clamps
  // on blur or Enter, ignores an empty draft, and remembers the last
  // committed value so the checkbox round-trips instead of resetting.
  const [founderDraft, setFounderDraft] = useState<string | null>(null);
  const lastFounderInbreeding = useRef(0.0625);
  useEffect(() => {
    if (config.founder_inbreeding !== null) {
      lastFounderInbreeding.current = config.founder_inbreeding;
    }
  }, [config.founder_inbreeding]);
  const commitFounderInbreeding = () => {
    if (founderDraft === null) return;
    const parsed = Number(founderDraft);
    if (founderDraft.trim() !== '' && Number.isFinite(parsed)) {
      const clamped = Math.min(1, Math.max(0, parsed));
      lastFounderInbreeding.current = clamped;
      onConfigChange({ founder_inbreeding: clamped });
    }
    setFounderDraft(null);
  };

  // --- Finding 4 + 6: one advisor run at a time, dropped when inputs move ---
  // The pending run is cleared when its inputs change or the rail unmounts,
  // so a solve started for an older chart can never write its answer over
  // the panel of the current one. `couples` is an input because the advisor
  // passes it to every re-solve.
  const advisorTimeout = useRef<number | null>(null);
  useEffect(() => {
    setAdvisor(null);
    setAdvisorError(null);
    setAdvisorBusy(false);
    return () => {
      if (advisorTimeout.current !== null) {
        window.clearTimeout(advisorTimeout.current);
        advisorTimeout.current = null;
      }
    };
  }, [focusedMode, persons, couples, config, markerEvidence]);

  const runAdvisor = () => {
    if (advisorTimeout.current !== null) window.clearTimeout(advisorTimeout.current);
    setAdvisorBusy(true);
    setAdvisorError(null);
    // Let the busy label paint before the synchronous solves.
    advisorTimeout.current = window.setTimeout(() => {
      advisorTimeout.current = null;
      try {
        setAdvisor(
          phenotypeAdvisor(persons, couples, config, focusedMode, {
            marker_evidence: markerEvidence ?? null,
          }),
        );
      } catch (error) {
        // A throwing solve must say so in the panel, not only in the console
        // (FIX-C 4): the busy flag clears either way (finally below).
        console.warn('The phenotype advisor failed.', error);
        setAdvisorError(
          'Scoring failed, so no suggestion was computed. The chart and model above are unchanged; try again.',
        );
      } finally {
        setAdvisorBusy(false);
      }
    }, 0);
  };

  useEffect(() => {
    setPartnerChoice('');
  }, [selected?.id]);

  useEffect(() => {
    setTwinChoice('');
    setTwinDraft('');
    setTwinError('');
  }, [selected?.id]);

  // A report can be empty (before the first solve, or right after a tab
  // switch). There is no honest ModeStatus for that, so the detail section
  // simply waits instead of inventing one.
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
  const partners = new Map<string, string>();
  for (const p of report.individuals) partners.set(p.id, p.label);

  // Shared ancestry is a property of the pedigree, not of a likelihood, so it
  // is computed here rather than asked of the solver. Memoised on the pedigree
  // and q: building the kinship table on every paint would be real work on a
  // large chart, for a number that only changes when the chart does.
  const consanguinity = useMemo(() => {
    if (!selected) return null;
    return (
      consanguinityReport(persons, { alleleFreqQ: config.allele_freq_q }).find(
        (row) => row.individualId === selected.id,
      ) ?? null
    );
  }, [persons, config.allele_freq_q, selected]);

  // The offspring table is about the couple, so its shared-ancestry note must
  // be the kinship between the two parents, not the selected person's own
  // inbreeding coefficient (which describes that person's parents).
  const coupleKinship = useMemo(() => {
    if (!selected || !couple) return null;
    const lookup = kinshipLookup(persons);
    return { phi: lookup.of(selected.id, couple.partnerId), cycle: lookup.cycle };
  }, [persons, selected, couple]);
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

  const byId = new Map(persons.map((p) => [p.id, p]));
  const selectedPartners = selected
    ? partnerIds(persons, couples, selected.id)
        .map((id) => byId.get(id))
        .filter((p): p is Person => Boolean(p))
    : [];
  const selectedPartnerIds = new Set(selectedPartners.map((p) => p.id));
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

  // Twin editing. A co-twin must be a sibling: same recorded parents, and at
  // least one recorded parent to make "sibling" mean something. Candidates
  // that are already someone else's twin or a partner are still listed, so
  // choosing one can be refused with a specific reason instead of silently
  // missing from the list.
  const sameParents = (a: Person, b: Person): boolean =>
    (a.mother_id ?? null) === (b.mother_id ?? null) &&
    (a.father_id ?? null) === (b.father_id ?? null) &&
    Boolean(a.mother_id || a.father_id);
  const linkedTwin =
    selected?.twin_id ? persons.find((p) => p.id === selected.twin_id) : undefined;
  const twinCandidates = selected
    ? persons.filter((p) => p.id !== selected.id && sameParents(selected, p))
    : [];
  const chosenTwin = twinCandidates.find((p) => p.id === twinChoice) ?? null;
  // The solver reads a pair as MZ only when both people record MZ, so the
  // select and the chip share that effective reading instead of each trusting
  // its own side of a half-declared pair.
  const effectiveTwinZygosity: TwinZygosity =
    selected?.twin_zygosity === 'MZ' && linkedTwin?.twin_zygosity === 'MZ'
      ? 'MZ'
      : linkedTwin
        ? 'DZ'
        : (selected?.twin_zygosity ?? 'DZ');
  const twinZygosityValue: '' | TwinZygosity = selected?.twin_id
    ? effectiveTwinZygosity
    : twinDraft;
  const twinIsPartner =
    selected && linkedTwin ? selectedPartnerIds.has(linkedTwin.id) : false;
  const linkedTwinSexConflict =
    selected && linkedTwin ? mzTwinSexConflictHint(selected, linkedTwin, persons) : false;
  const linkTwin = () => {
    if (!selected) return;
    const twin = twinCandidates.find((p) => p.id === twinChoice);
    if (!twin) return;
    if (!twinDraft) {
      setTwinError('Choose MZ or DZ before linking a co-twin.');
      return;
    }
    if (twin.twin_id && twin.twin_id !== selected.id) {
      const other = persons.find((p) => p.id === twin.twin_id);
      setTwinError(
        `${twin.label} is already the twin of ${other?.label ?? twin.twin_id}. Unlink them first.`,
      );
      return;
    }
    if (selectedPartnerIds.has(twin.id)) {
      setTwinError(
        `${selected.label} and ${twin.label} are partners, so they cannot also be twins. Unlink them as partners first.`,
      );
      return;
    }
    onLinkTwin(selected.id, twin.id, twinDraft);
    setTwinChoice('');
    setTwinDraft('');
    setTwinError('');
  };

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
  // A declared marker is evidence too: the engine moves posteriors and can
  // rule a model out from dosages alone, even with no phenotype recorded.
  const hasEvidence = persons.length >= 2 && (hasRecordedPhenotype || hasMarkerEvidence);
  // The verdict strip is one line; this sentence (all six models still fit)
  // explains the mode detail instead of widening the strip.
  const allSixFit =
    hasEvidence &&
    report.modes.length > 0 &&
    report.modes.every((mode) => mode.status === 'Compatible') &&
    !persons.some((person) => person.affected === true);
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

  /** The visible genotype distribution for one person under one model. */
  const genotypeSummary = (entry: typeof focusedPersonEntry): string => {
    if (!entry) return '—';
    const nonzero = entry.posteriors.filter((g) => g.prob > 0).sort((a, b) => b.prob - a.prob);
    if (nonzero.length === 0) return 'no possible genotype';
    const shown = nonzero.filter((g) => g.prob >= 0.0005);
    return (shown.length > 0 ? shown : nonzero.slice(0, 1))
      .map((g) => `${g.label} ${formatPercent(g.prob)}`)
      .join(' · ');
  };

  return (
    <aside className="inspector" aria-label="Analysis inspector" ref={railRef}>
      <div className="rail-head">
        <div className="rail-tabs" role="group" aria-label="Inspector sections">
          {RAIL_SECTIONS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={railSection === id}
              className={railSection === id ? 'is-active' : ''}
              onClick={() => setRailSection(id)}
            >
              {label}
            </button>
          ))}
        </div>
        {selected && (
          <div className="rail-person">
            <strong>{selected.label || selected.id}</strong>
            <span>
              {selected.sex} · {phenotypeLabel(selected)}
            </span>
          </div>
        )}
        {/* Announce the selection, not every keystroke of the label field:
            a live region wrapped around the editable name re-reads the whole
            person on each character. */}
        <span className="visually-hidden" aria-live="polite">
          {selectionAnnouncement}
        </span>
      </div>
      {reportStale && (
        <p className="stale-note">
          The last analysis could not be updated, so these results describe an earlier
          version of the chart. Retry from the banner above the chart.
        </p>
      )}
      {railSection === 'person' && (
      <section className="panel">
        <div className="panel-head">
          <h2>Selected person</h2>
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
                  // An empty label would leave the rail, report and notes reading
                  // "Person " with no name; fall back to the stable person id.
                  if (!selected.label.trim()) edit({ label: selected.id });
                }}
                maxLength={120}
              />
            </label>
            <div className="field">
              <span>Sex</span>
              <div className="segmented" role="group" aria-label="Sex">
                {(['Male', 'Female', 'Unknown'] as Sex[]).map((sex) => (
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

              <div className="field twin-field">
                <span>Twins</span>
                <div className="relation-grid">
                  <label className="field">
                    <span>Zygosity</span>
                    <select
                      value={twinZygosityValue}
                      onChange={(event) => {
                        const value = event.target.value as '' | TwinZygosity;
                        setTwinError('');
                        if (!value) {
                          if (selected.twin_id && linkedTwin) {
                            onUnlinkTwin(selected.id, linkedTwin.id);
                          } else if (selected.twin_id) {
                            // The co-twin is gone: clear the surviving half.
                            edit({ twin_id: null, twin_zygosity: null });
                          }
                          setTwinDraft('');
                          return;
                        }
                        if (selected.twin_id && linkedTwin) {
                          onLinkTwin(selected.id, linkedTwin.id, value);
                        } else {
                          setTwinDraft(value);
                        }
                      }}
                    >
                      <option value="">not a twin</option>
                      <option value="MZ">MZ · one shared genotype</option>
                      <option value="DZ">DZ · ordinary siblings</option>
                    </select>
                  </label>
                  {selected.twin_id && linkedTwin ? (
                    <div className="field">
                      <span>Co-twin</span>
                      <span className="partner-chip">
                        {linkedTwin.label}
                        <span className="partner-sex">{effectiveTwinZygosity}</span>
                        <button
                          type="button"
                          className="partner-remove"
                          aria-label={`Unlink ${linkedTwin.label} as a twin`}
                          onClick={() => {
                            onUnlinkTwin(selected.id, linkedTwin.id);
                            setTwinError('');
                          }}
                        >
                          <IconX />
                        </button>
                      </span>
                    </div>
                  ) : (
                    <label className="field">
                      <span>Co-twin</span>
                      <select
                        value={chosenTwin?.id ?? ''}
                        onChange={(event) => {
                          setTwinChoice(event.target.value);
                          setTwinError('');
                        }}
                      >
                        <option value="">Choose a sibling…</option>
                        {twinCandidates.map((person) => (
                          <option key={person.id} value={person.id}>
                            {person.label} · {person.sex.toLowerCase()}
                            {person.twin_id && person.twin_id !== selected.id
                              ? ' · already a twin'
                              : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
                {!selected.twin_id && twinCandidates.length === 0 && (
                  <p className="relation-hint">
                    A twin must be a sibling: someone with the same recorded parents.
                  </p>
                )}
                {!selected.twin_id && chosenTwin && (
                  <div className="link-row">
                    <button type="button" className="small-button" onClick={linkTwin}>
                      Link twin
                    </button>
                  </div>
                )}
                {twinIsPartner && (
                  <p className="form-error" role="alert">
                    {selected.label} and {linkedTwin?.label} are partners, so they cannot also be
                    twins. Unlink them as partners first.
                  </p>
                )}
                {linkedTwinSexConflict && (
                  <p className="relation-hint">
                    Different recorded sexes cannot be one zygote, so the solver reads this MZ
                    pair as DZ.
                  </p>
                )}
                {twinError && (
                  <p className="form-error" role="alert">
                    {twinError}
                  </p>
                )}
                <p className="relation-hint">
                  MZ twins share one genotype; DZ twins are ordinary siblings. The PED export
                  does not carry twins.
                </p>
              </div>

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
      )}

      {railSection === 'models' && persons.length === 0 && (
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

      {railSection === 'models' && persons.length > 0 && (
      <section className="panel">
        <div className="panel-head">
          <h2>Model screen</h2>
          <span className="panel-note">
            {selected ? `${selected.label} · 6 models` : '6 models · whole pedigree'}
          </span>
        </div>
        <p className="panel-lede" aria-live="polite">
          {focusedMode && selected
            ? `Pedigree evidence for ${meta?.name}: target ${selected.label}; parents contribute inheritance information; affected and unaffected children provide phenotype evidence.`
            : `Choose an individual and inheritance model to inspect family evidence.`}
        </p>
        <h3 className="analysis-layer-title">Family inheritance analysis</h3>
        <p className="footnote">
          The percentage beside each model is its posterior share of the pedigree
          evidence (equal priors), not a disease probability. Compatible means recorded
          phenotypes and markers do not contradict the model.
          {hasEvidence && toppedPosterior > 0 && posteriorTied
            ? ' No model leads: the posteriors tie within rounding.'
            : ''}
        </p>
        <ul className="mode-list">
          {orderedModes.map((mode) => {
            const info = MODE_META.get(mode.mode)!;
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
                    {info.short}
                  </span>
                  <span className="mode-body">
                    <span className="mode-name">{info.name}</span>
                    <span className="mode-example" title={info.examples}>
                      {info.examples}
                    </span>
                    {selected && (
                      <span className={`mode-person ${isConflict ? 'is-conflict' : ''}`}>
                        <span className="mode-person-name">{selected.label}</span>
                        <span
                          className="mode-person-genotype"
                          title={
                            marginalisesSex(selected)
                              ? 'Sex is unknown: both the male and the female genotype readings are weighed'
                              : undefined
                          }
                        >
                          {genotypeSummary(personEntry)}
                        </span>
                        {isConflict && <span className="tag tag-risk">conflict</span>}
                      </span>
                    )}
                  </span>
                  <span className="mode-tail">
                    {hasEvidence ? (
                      <StatusChip status={mode.status} />
                    ) : (
                      <span className="status status-neutral" title="No evidence yet">
                        <span className="status-label">Not screened</span>
                      </span>
                    )}
                    <span
                      className="mode-posterior"
                      title="Model posterior: this model's share of the pedigree evidence, with equal priors. Not a disease probability."
                    >
                      <span className="mode-posterior-label" aria-hidden>
                        posterior
                      </span>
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
          <div className="individual-selector" aria-label="Select prediction target">
            <span>Prediction target</span>
            <div className="individual-options">
              {persons.map((person) => (
                <button key={person.id} type="button" className={`small-button ${person.id === selected.id ? 'is-active' : ''}`} aria-pressed={person.id === selected.id} onClick={() => selectFromRail(person.id)}>{person.label}</button>
              ))}
            </div>
          </div>
        ) : <p className="empty-note">Select a person in the pedigree to view genotype predictions.</p>}
        <details
          className={`mode-detail ${modeReport ? `status-border-${modeReport.status}` : ''}`}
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
                  <StatusChip status={modeReport.status} />
                ) : (
                  <span className="status status-neutral">Not screened</span>
                )}
                <span className="mode-detail-posterior" title="Model posterior: this model's share of the pedigree evidence, with equal priors. Not a disease probability.">
                  posterior {hasEvidence ? formatPercent(focusedPosterior) : '—'}
                </span>
              </span>
              <span className="mode-detail-summary-hint" />
            </span>
          </summary>
        <details className="evidence-expansion">
          <summary>Why this model fits · view pedigree evidence</summary>
          <p>{modeReport?.explanation ?? 'No pedigree data yet. Add people to screen inheritance models.'}</p>
          <p>Parents provide inheritance information. Affected and unaffected relatives provide phenotype evidence. Missing relationships or phenotype data limit interpretation.</p>
          {modeReport && modeReport.conflicts.length > 0 && <p>Contradictory observations: {modeReport.conflicts.map((id) => report.individuals.find((person) => person.id === id)?.label ?? id).join(', ')}.</p>}
        </details>
          <div className="mode-detail-head">
            <h3>{meta?.name}</h3>
            {hasEvidence && modeReport ? (
              <StatusChip status={modeReport.status} />
            ) : (
              <span className="status status-neutral">Not screened</span>
            )}
          </div>
          <p className="mode-explanation">
            {hasEvidence && modeReport
              ? modeReport.explanation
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
                <span>{selected.label} under this model</span>
                {focusedPersonHasFit ? (
                  <span
                    className="person-genotypes"
                    title={
                      marginalisesSex(selected)
                        ? 'Sex is unknown: both the male and the female genotype readings are weighed'
                        : undefined
                    }
                  >
                    {genotypeSummary(focusedPersonEntry)}
                  </span>
                ) : (
                  <span className="person-genotypes is-empty">no possible genotype</span>
                )}
              </div>
              {!focusedPersonHasFit && (
                <p className="inline-warn">
                  This model cannot assign {selected.label} a genotype while the rest of the
                  pedigree is as observed.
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
                  Affected <strong>{focusedPersonHasFit ? formatPercent(focusedAffectedRisk) : '—'}</strong>
                </span>
                <span
                  title={
                    selectedEvidence?.informative
                      ? `How much ${selected.label}'s own phenotype favours this model, holding the rest of the pedigree fixed`
                      : `${selected.label} has no parent or child in this pedigree, so their phenotype carries no segregation evidence`
                  }
                >
                  Their evidence{' '}
                  <strong>
                    {selectedEvidence?.informative ? formatPercent(focusedPersonEvidence) : '—'}
                  </strong>
                </span>
              </div>
            </div>
          )}
          <div className="posterior-readout">
            <span>Pedigree posterior given this family</span>
            <strong>{hasEvidence ? formatPercent(focusedPosterior) : '—'}</strong>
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

      {railSection === 'genotypes' && (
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
                {selected.sex.toLowerCase()} · {phenotypeLabel(selected)}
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

        {selected && couple ? (
          <div className="offspring-block">
            <div className="offspring-head">
              <h3>Future child</h3>
              {selectedPartners.length > 1 && (
                <select
                  className="partner-select"
                  value={targetPartnerId ?? couple.partnerId}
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
                  {partners.get(couple.partnerId) ??
                    byId.get(couple.partnerId)?.label ??
                    couple.partnerId}
                </span>
              )}
            </div>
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
            No individuals yet. Add someone to see their genotype distribution.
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
                      onClick={() => selectFromRail(entry.id)}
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
                    aria-label={`${entry.label} across the six inheritance models`}
                  >
                    {orderedModes.map((mode) => {
                      const info = MODE_META.get(mode.mode)!;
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
                      const summary = genotypeSummary(modeEntry);
                      // Tone is colour plus a tooltip today; the label says
                      // the reading in words, so a screen reader (or forced
                      // colours, where the tones collapse) still gets it.
                      const toneLabel =
                        tone === 'is-none'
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
                          title={`${info.name}: ${summary}`}
                          aria-label={`${info.name}: ${toneLabel}; most likely genotype ${summary}`}
                        >
                          {info.short}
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
      )}

      {railSection === 'settings' && persons.length === 0 && (
        <section className="panel">
          <div className="panel-head">
            <h2>Model settings</h2>
          </div>
          <p className="empty-note">
            Nothing to tune yet: add people on the chart, and the solver settings that shape
            their models appear here.
          </p>
        </section>
      )}

      {railSection === 'settings' && persons.length > 0 && (
      <details className="panel" open>
        <summary className="panel-head">
          <h2>Model settings</h2>
        </summary>
        <div className="panel-actions">
          <button type="button" className="text-button" onClick={onResetConfig}>
            Reset
          </button>
        </div>
        <Slider
          label="Penetrance"
          value={config.penetrance}
          min={0}
          max={100}
          step={1}
          onChange={(penetrance) => onConfigChange({ penetrance })}
          hint="Probability an at-risk genotype shows the phenotype."
        />
        <Slider
          label="De novo mutation"
          value={config.de_novo_rate}
          min={0}
          max={100}
          step={0.05}
          onChange={(de_novo_rate) => onConfigChange({ de_novo_rate })}
          hint="Per-transmission chance the child gains a new disease allele."
        />
        <Slider
          label="Phenocopy"
          value={config.phenocopy_rate}
          min={0}
          max={100}
          step={0.1}
          onChange={(phenocopy_rate) => onConfigChange({ phenocopy_rate })}
          hint="Chance an unaffected genotype still shows the phenotype."
        />
        <Slider
          label="Founder allele frequency q"
          value={config.allele_freq_q}
          min={0}
          max={100}
          step={0.1}
          onChange={(allele_freq_q) => onConfigChange({ allele_freq_q })}
          hint="Population frequency of the disease allele in founders."
        />
        {/* Off by default. F is the founders' own inbreeding, not the
            shared-ancestry F the chart displays: that one is already
            integrated by the solver's loop elimination. */}
        <div className="slider-row">
          <label className="check">
            <input
              type="checkbox"
              checked={config.founder_inbreeding !== null}
              onChange={(event) =>
                onConfigChange({
                  founder_inbreeding: event.target.checked
                    ? lastFounderInbreeding.current
                    : null,
                })
              }
            />
            <span>Use founder inbreeding F</span>
          </label>
          <label className="field">
            <span>Founder inbreeding coefficient F</span>
            <input
              type="number"
              min={0}
              max={1}
              step={0.01}
              value={founderDraft ?? config.founder_inbreeding ?? lastFounderInbreeding.current}
              disabled={config.founder_inbreeding === null}
              onChange={(event) => setFounderDraft(event.target.value)}
              onBlur={commitFounderInbreeding}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitFounderInbreeding();
                }
              }}
            />
          </label>
          <span className="slider-hint">
            The founders&apos; own inbreeding, applied to their population prior. 0.0625 is
            the child of first cousins, a teaching default. This is distinct from the
            shared-ancestry F shown for the drawn pedigree: the model already integrates
            that through loops, so it is not applied again.
          </span>
        </div>
      </details>
      )}
    </aside>
  );
}