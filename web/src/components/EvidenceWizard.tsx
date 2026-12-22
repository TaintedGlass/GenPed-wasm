/**
 * The evidence wizard: source, mapping, validation, apply.
 *
 * One marker at a time was the old panel's model; a configuration is several
 * markers read together, and it is worth remembering. Nothing here decides
 * whether a marker is disease-associated: the wizard collects the user's
 * declaration, validates it against the calls actually loaded, and only the
 * Apply step hands it to the solver. A draft that cannot be read as evidence
 * never reaches the chart.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { emptyStatusCounts, type CallRow, type CallStatus, type Marker } from '../types/genomics';
import type { Person } from '../types/genetics';
import { at } from '../utils/at';
import { EMPTY_FILTER } from '../genomics/filters';
import { MAX_COLLECT, runQuery } from '../genomics/store';
import type { GenomicsApi } from '../genomics/useGenomics';
import { haplotypeGroupId, type DeclaredMarker } from '../genomics/declaredEvidence';
import { buildHaplotypeGroup, type HaplotypeGroupResult } from '../genomics/haplotypeEvidence';
import {
  validateEvidenceDraft,
  type EvidenceDraft,
  type EvidenceValidation,
} from '../genomics/evidenceWorkflow';
import {
  deleteEvidenceConfiguration,
  loadEvidenceConfigurations,
  saveEvidenceConfiguration,
  type SavedEvidenceConfiguration,
} from '../genomics/evidenceConfigurations';
import { useDialogFocus, lockBodyScroll } from '../utils/dialogFocus';
import { IconX } from './icons';
import {
  DEFAULT_DRAFT,
  STEPS,
  clampErrorRate,
  clampQuality,
  emptyDraftText,
  emptyDrafts,
  plural,
  type Draft,
  type EvidenceWizardStep,
  type NumericDraftField,
} from './evidence/model';
import { EvidenceSourceStep } from './evidence/EvidenceSourceStep';
import { EvidenceMappingStep } from './evidence/EvidenceMappingStep';
import { EvidenceValidationStep } from './evidence/EvidenceValidationStep';
import { EvidenceApplyStep } from './evidence/EvidenceApplyStep';

export type { EvidenceWizardStep } from './evidence/model';

interface Props {
  api: GenomicsApi;
  persons: Person[];
  /** Markers already declared, so a re-declared one starts from its settings. */
  evidence: DeclaredMarker[];
  open: boolean;
  initialStep: EvidenceWizardStep;
  /** Markers to start with, e.g. the row the user opened in the table. */
  initialMarkers?: string[];
  onClose: () => void;
  onApply: (drafts: DeclaredMarker[]) => void;
}

export function EvidenceWizard({
  api,
  persons,
  evidence,
  open,
  initialStep,
  initialMarkers,
  onClose,
  onApply,
}: Props) {
  const [step, setStep] = useState<EvidenceWizardStep>(initialStep);
  const [search, setSearch] = useState('');
  const [sourceRows, setSourceRows] = useState<{ id: string; marker: Marker | null }[]>([]);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceTruncated, setSourceTruncated] = useState(false);
  /** The query `sourceRows` answers, so an unsettled search is not read as "no match". */
  const [sourceSettled, setSourceSettled] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>(initialMarkers ?? []);
  const [drafts, setDrafts] = useState<Record<string, Draft>>(emptyDrafts);
  const [draftText, setDraftText] = useState(emptyDraftText);
  const [markers, setMarkers] = useState<Map<string, Marker>>(new Map());
  const [configs, setConfigs] = useState<SavedEvidenceConfiguration[]>([]);
  const [configId, setConfigId] = useState('');
  const [configName, setConfigName] = useState('');
  const [configNote, setConfigNote] = useState<string | null>(null);
  const [validations, setValidations] = useState<Map<string, EvidenceValidation>>(new Map());
  /**
   * Calls per status for each validated marker. `byStatus` keeps "tested, no
   * call", "never tested" and "missing" apart, which one unusable count cannot.
   */
  const [statusCounts, setStatusCounts] = useState<Map<string, Record<CallStatus, number>>>(
    new Map(),
  );
  const [validating, setValidating] = useState(false);
  /** A read that failed, kept apart from "nothing found" so the two do not look alike. */
  const [readError, setReadError] = useState<string | null>(null);
  const [applied, setApplied] = useState(false);
  /** Read the selected markers as one haplotype instead of one record each. */
  const [haplotypeMode, setHaplotypeMode] = useState(false);
  const [haplotypeGroup, setHaplotypeGroup] = useState<HaplotypeGroupResult | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  /** The current step's content, focused after a step change (see the effect below). */
  const stepBodyRef = useRef<HTMLElement | null>(null);
  /** Set by `goToStep` so only navigations move focus, not resets. */
  const focusStepRef = useRef(false);

  const draftFor = (markerId: string): Draft => {
    const declared = evidence.find((entry) => entry.markerId === markerId);
    const group = evidence.find((entry) =>
      entry.haplotype?.members.some((member) => member.markerId === markerId),
    );
    const member = group?.haplotype?.members.find((entry) => entry.markerId === markerId);
    const base: Draft = declared
      ? {
          diseaseAllele: declared.diseaseAllele,
          errorRate: declared.errorRate,
          minQuality: declared.minQuality ?? 0,
        }
      : member && group
        ? {
            diseaseAllele: member.diseaseAllele,
            errorRate: member.errorRate ?? group.errorRate,
            minQuality: member.minQuality ?? group.minQuality ?? 0,
          }
        : DEFAULT_DRAFT;
    return { ...base, ...drafts[markerId] };
  };

  // While the wizard is open the page behind it does not scroll. The wizard
  // is a workspace dialog, not a shell dialog, so it takes the shared
  // refcounted lock itself. The Tab trap and Escape come from
  // `useDialogFocus` below: a trap on the dialog's own keydown misses every
  // key once focus has left the dialog (a backdrop click drops it to body).
  useEffect(() => {
    if (!open) return;
    const unlock = lockBodyScroll();
    return unlock;
  }, [open]);
  useDialogFocus(open, dialogRef, onClose);

  // Every way the wizard starts over clears the same state: opening it, and
  // the chart changing under it. Two separate partial resets let a stale
  // search, configuration selection or read result survive into a visit.
  const resetWizard = useCallback((nextStep: EvidenceWizardStep, nextSelected: string[]) => {
    setStep(nextStep);
    setSelected(nextSelected);
    setDrafts(emptyDrafts());
    setDraftText(emptyDraftText());
    setSearch('');
    setConfigId('');
    setConfigName('');
    setConfigNote(null);
    setApplied(false);
    setValidations(new Map());
    setStatusCounts(new Map());
    // A cancelled validation must not leave the spinner set: reopening at
    // the validation step with no selection never re-runs the effect below,
    // so the flag would stick on "Reading the calls…" for the whole visit.
    setValidating(false);
    setReadError(null);
    // These are per-visit reads too: keeping them would show the last
    // session's rows, labels and spinner under a fresh wizard.
    setSourceRows([]);
    setSourceTruncated(false);
    setSourceSettled(null);
    setSourceLoading(false);
    setMarkers(new Map());
    setHaplotypeMode(false);
    setHaplotypeGroup(null);
  }, []);

  // Opening starts a fresh wizard at the step the caller asked for.
  useEffect(() => {
    if (!open) return;
    resetWizard(initialStep, initialMarkers ?? []);
  }, [open, initialStep, initialMarkers, resetWizard]);

  // The chart can change under an open wizard (a programmatic or cross-window
  // tab switch). Everything gathered so far is keyed by the old chart's person
  // ids, so Apply would declare its markers on the new chart: start over.
  const scopeRef = useRef(api.scope);
  useEffect(() => {
    if (scopeRef.current === api.scope) return;
    scopeRef.current = api.scope;
    if (!open) return;
    resetWizard('source', []);
  }, [api.scope, open, resetWizard]);

  // Load the marker records behind the current selection, so REF/ALT letters
  // and gene annotations can be shown without a second lookup per field.
  useEffect(() => {
    if (!open || selected.length === 0) return;
    let cancelled = false;
    void api.store
      .markersByIds(selected)
      .then((found) => {
        if (cancelled) return;
        setMarkers((current) => {
          const next = new Map(current);
          for (const [id, marker] of found) next.set(id, marker);
          return next;
        });
      })
      .catch(() => {
        // A failed lookup only costs the REF/ALT letters and gene names: the
        // ids stay usable and the mapping step falls back to them.
        if (cancelled) return;
        setMarkers(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, [open, selected, api.store]);

  // The source list starts from the marker table's page: an empty search in
  // the store means "no marker matches", not "everything", so the page in
  // front of the user is the honest starting set. Typing searches the whole
  // dataset through the same ids the table's search resolves.
  useEffect(() => {
    if (!open || step !== 'source') return;
    const query = search.trim();
    if (!query) {
      const seen = new Set<string>();
      const rows: { id: string; marker: Marker | null }[] = [];
      for (const row of api.page?.rows ?? []) {
        if (seen.has(row.call.markerId)) continue;
        seen.add(row.call.markerId);
        rows.push({ id: row.call.markerId, marker: row.marker });
      }
      setSourceRows(rows);
      setSourceTruncated(false);
      setSourceSettled('');
      setSourceLoading(false);
      setReadError(null);
      return;
    }
    let cancelled = false;
    const handle = window.setTimeout(() => {
      setSourceLoading(true);
      setReadError(null);
      void api.store
        .searchMarkerIds(query, 200)
        .then(async (result) => {
          const found = await api.store.markersByIds(result.ids);
          if (cancelled) return;
          setSourceRows(result.ids.map((id) => ({ id, marker: found.get(id) ?? null })));
          setSourceTruncated(result.truncated);
          setSourceSettled(query);
        })
        .catch((cause: unknown) => {
          if (cancelled) return;
          // Not "no match": the search itself failed, and saying so keeps a
          // store error from looking like an empty dataset.
          setSourceRows([]);
          setSourceTruncated(false);
          setSourceSettled(query);
          setReadError(
            cause instanceof Error ? cause.message : 'The marker search could not be read.',
          );
        })
        .finally(() => {
          if (!cancelled) setSourceLoading(false);
        });
    }, 160);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [open, step, search, api.store, api.page]);

  useEffect(() => {
    if (!open) return;
    setConfigs(loadEvidenceConfigurations());
  }, [open]);

  // Validation reads every selected marker's calls once per settled draft set.
  // It is the last gate: a marker with nothing usable cannot be applied.
  useEffect(() => {
    if (!open || step !== 'validation' || selected.length === 0) {
      // Leaving the step (or emptying the selection) cancels any read in
      // flight below, and the cleanup only flips its flag: without this
      // reset the spinner survives into a later visit at this step.
      setValidating(false);
      return;
    }
    let cancelled = false;
    setValidating(true);
    setReadError(null);
    void (async () => {
      const found = await api.store.markersByIds(selected);
      const next = new Map<string, EvidenceValidation>();
      const counts = new Map<string, Record<CallStatus, number>>();
      const rowsByMarker = new Map<string, CallRow[]>();
      for (const id of selected) {
        const result = await runQuery(
          api.store,
          { ...EMPTY_FILTER, markerId: id },
          { limit: MAX_COLLECT },
        );
        if (cancelled) return;
        if (result.truncated) {
          // A truncated read is not a complete one: counts and the apply gate
          // computed from a prefix would silently drop some people's calls.
          throw new Error(
            `The call list for ${found.get(id)?.rsid ?? id} is larger than the ${MAX_COLLECT.toLocaleString()}-row read limit, so it could not be validated in full.`,
          );
        }
        rowsByMarker.set(id, result.rows);
        const byStatus = emptyStatusCounts();
        for (const row of result.rows) byStatus[row.call.status] += 1;
        counts.set(id, byStatus);
        next.set(
          id,
          validateEvidenceDraft({ markerId: id, ...draftFor(id) }, found.get(id) ?? null, result.rows),
        );
      }
      if (cancelled) return;
      setValidations(next);
      setStatusCounts(counts);
      setHaplotypeGroup(
        haplotypeMode && selected.length >= 2
          ? buildHaplotypeGroup({
              markers: selected
                .map((id) => found.get(id))
                .filter((marker): marker is Marker => Boolean(marker)),
              rowsByMarker,
              drafts: selected.map((id) => ({ markerId: id, ...draftFor(id) })),
              // The chart knows each person's sex; without it a homozygous
              // female X call is read as a hemizygous male's one copy.
              sexOf: (personId) => persons.find((person) => person.id === personId)?.sex,
            })
          : null,
      );
      setValidating(false);
    })().catch((cause: unknown) => {
      if (cancelled) return;
      setValidations(new Map());
      setStatusCounts(new Map());
      setHaplotypeGroup(null);
      setValidating(false);
      // A failed read is not a validation verdict: without this the step
      // would say "None of the selected markers has a usable call" as if
      // the markers were bad, when the store was.
      setReadError(cause instanceof Error ? cause.message : 'The calls could not be read.');
    });
    return () => {
      cancelled = true;
    };
    // `drafts` covers draftFor; the marker map is only for display; `persons`
    // supplies the sex the haplotype reader needs for X-linked ploidy.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step, selected, drafts, haplotypeMode, api.store, persons]);

  // A step change can disable or unmount the control that was focused (Next
  // is disabled while validating and gone on Apply), which drops focus to the
  // body and restarts the trap at the close button. Move it to the new step's
  // content instead. Only navigations request this; resets do not.
  useEffect(() => {
    if (!focusStepRef.current) return;
    focusStepRef.current = false;
    stepBodyRef.current?.focus();
  }, [step]);

  if (!open) return null;

  const toggleMarker = (id: string) => {
    setSelected((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );
    setApplied(false);
  };

  const patchDraft = (id: string, patch: Partial<Draft>) => {
    // A changed draft is no longer what the Apply step recorded: going
    // forward again must offer to apply the new settings, not show the old
    // "Added …" summary.
    setApplied(false);
    setDrafts((current) => {
      const next = emptyDrafts();
      // Merge from the updater's own state: two patches to one marker that are
      // batched together must compose, and a replayed update must not
      // resurrect an older draft over a newer one.
      Object.assign(next, current, { [id]: { ...(current[id] ?? draftFor(id)), ...patch } });
      return next;
    });
  };

  /** The text shown in a numeric field: what is being typed, else the value. */
  const textOf = (id: string, field: NumericDraftField, value: number): string =>
    draftText[id]?.[field] ?? String(value);

  const setText = (id: string, field: NumericDraftField, text: string) => {
    setDraftText((current) => {
      const next = emptyDraftText();
      Object.assign(next, current, { [id]: { ...(current[id] ?? {}), [field]: text } });
      return next;
    });
  };

  /** Why the typed text cannot be committed yet, if it cannot. */
  const textProblem = (id: string, field: NumericDraftField): string | null => {
    const text = draftText[id]?.[field];
    if (text === undefined) return null;
    if (text.trim() === '') return 'Enter a number.';
    if (!Number.isFinite(Number(text))) return 'Not a number.';
    return null;
  };

  /** Commit the typed text as a number, clamped, and drop the draft. */
  const commitText = (id: string, field: NumericDraftField) => {
    const text = draftText[id]?.[field];
    if (text === undefined) return;
    const value = Number(text);
    // An empty or unreadable entry is not read as 0, and it is not silently
    // reverted either: the text stays in the field with the inline error
    // until it parses, so a mistyped clinical parameter is visible.
    if (text.trim() === '' || !Number.isFinite(value)) return;
    setDraftText((current) => {
      const next = emptyDraftText();
      Object.assign(next, current);
      const entry = { ...(next[id] ?? {}) };
      delete entry[field];
      if (Object.keys(entry).length > 0) next[id] = entry;
      else delete next[id];
      return next;
    });
    patchDraft(
      id,
      field === 'errorRate' ? { errorRate: clampErrorRate(value) } : { minQuality: clampQuality(value) },
    );
  };

  const loadConfig = (config: SavedEvidenceConfiguration) => {
    const nextDrafts: Record<string, Draft> = emptyDrafts();
    for (const draft of config.drafts) {
      nextDrafts[draft.markerId] = {
        diseaseAllele: draft.diseaseAllele,
        errorRate: draft.errorRate,
        minQuality: draft.minQuality,
      };
    }
    setSelected(config.drafts.map((draft) => draft.markerId));
    setDrafts(nextDrafts);
    setDraftText(emptyDraftText());
    setConfigId(config.id);
    setConfigName(config.name);
    setConfigNote(`Loaded “${config.name}” (${plural(config.drafts.length, 'marker')}).`);
    setApplied(false);
  };

  const saveConfig = () => {
    const name = configName.trim();
    if (!name || selected.length === 0) return;
    const draftsToSave: EvidenceDraft[] = selected.map((id) => ({ markerId: id, ...draftFor(id) }));
    // F9: report the write honestly. `saveEvidenceConfiguration` returns
    // `{ configuration, persisted }` and never throws: the note must not
    // claim a save that did not land.
    const { configuration: saved, persisted } = saveEvidenceConfiguration({
      name,
      drafts: draftsToSave,
    });
    const savedName = saved.name;
    const reloaded = loadEvidenceConfigurations();
    setConfigs(reloaded);
    if (!persisted) {
      setConfigNote(
        `Could not save “${savedName}”: this browser refused the write (storage full or blocked). The settings stay in this wizard; they were not remembered.`,
      );
      return;
    }
    setConfigNote(`Saved “${savedName}”.`);
    // Select by id, never by name: names are not unique, so a name lookup
    // could re-select an older same-named configuration instead of the one
    // just saved (FIX-C 3).
    setConfigId(saved.id);
    // The name is spent: leaving it in place would let a second click append
    // an identical configuration, indistinguishable in the select.
    setConfigName('');
  };

  const removeConfig = () => {
    if (!configId) return;
    if (!window.confirm('Delete the selected saved configuration? This cannot be undone.')) return;
    const removed = configs.find((entry) => entry.id === configId);
    // Honest delete (FINAL-FIX-STORAGE 4): the boolean is the truth source —
    // `Deleted` only when the write landed. Reload-verifying absence is
    // unsound, not a check: corrupt/unreadable storage reads as an empty
    // list, so the id would be "absent" after a delete that never landed.
    // The reload below only refreshes the list from storage truth.
    const deleted = deleteEvidenceConfiguration(configId);
    setConfigs(loadEvidenceConfigurations());
    if (!deleted) {
      setConfigNote(
        removed
          ? `Could not delete “${removed.name}”: this browser refused the write (storage full or blocked), so it is still remembered.`
          : 'Could not delete that configuration: this browser refused the write (storage full or blocked), so it is still remembered.',
      );
      return;
    }
    setConfigId('');
    setConfigName('');
    setConfigNote(removed ? `Deleted “${removed.name}”.` : 'Configuration deleted.');
  };

  const usableMarkers = [...validations.values()].filter((entry) => entry.usable > 0).length;
  // A marker with no usable call is never applied, even beside one that has
  // them: it would add a declaration the solver reads as pure noise.
  const applicable = selected.filter((id) => (validations.get(id)?.usable ?? 0) > 0);
  const totalUsable = [...validations.values()].reduce((sum, entry) => sum + entry.usable, 0);
  const totalUnusable = [...validations.values()].reduce((sum, entry) => sum + entry.unusable, 0);
  /** A numeric field still holding text that does not parse: do not move on past it. */
  const hasTextProblem = selected.some(
    (id) => textProblem(id, 'errorRate') !== null || textProblem(id, 'minQuality') !== null,
  );
  /** The merged group is the only thing applied in haplotype mode. */
  const haplotypeReady = haplotypeMode && Boolean(haplotypeGroup?.viable);
  const canAdvance =
    step === 'source'
      ? selected.length > 0
      : step === 'mapping'
        ? selected.length > 0 && !hasTextProblem
        : step === 'validation'
          ? !validating && (haplotypeMode ? haplotypeReady : usableMarkers > 0)
          : true;

  const stepIndex = STEPS.findIndex((entry) => entry.id === step);

  /** Move a step and hand focus to the new step's content once it renders. */
  const goToStep = (next: EvidenceWizardStep) => {
    if (next === step) return;
    focusStepRef.current = true;
    setStep(next);
  };

  const goNext = () => {
    if (step === 'source' && selected.length > 0) goToStep('mapping');
    else if (step === 'mapping' && selected.length > 0 && !hasTextProblem) goToStep('validation');
    else if (step === 'validation' && (haplotypeMode ? haplotypeReady : usableMarkers > 0)) {
      goToStep('apply');
    }
  };

  const apply = () => {
    if (haplotypeReady) {
      // One declaration for the group: the solver reads the likelihood table
      // once, not the same calls once per marker.
      const members = selected.map((id) => {
        const draft = draftFor(id);
        return {
          markerId: id,
          diseaseAllele: draft.diseaseAllele,
          errorRate: draft.errorRate,
          minQuality: draft.minQuality,
        };
      });
      const first = draftFor(at(selected, 0));
      onApply([
        {
          markerId: haplotypeGroupId(members),
          diseaseAllele: first.diseaseAllele,
          errorRate: first.errorRate,
          minQuality: first.minQuality,
          haplotype: { members },
        },
      ]);
      setApplied(true);
      return;
    }
    const list: DeclaredMarker[] = applicable.map((id) => ({ markerId: id, ...draftFor(id) }));
    onApply(list);
    setApplied(true);
  };

  return (
    // Unlike the other dialogs, the backdrop does not dismiss: this wizard
    // holds an unsaved declaration draft, and a stray click must not lose it.
    <div className="gx-dialog-backdrop" role="presentation">
      <div
        className="gx-dialog ev-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ev-title"
        ref={dialogRef}
        tabIndex={-1}
      >
        <header className="gx-dialog-head">
          <h2 id="ev-title">Declare marker evidence</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close evidence wizard">
            <IconX />
          </button>
        </header>

        <nav aria-label="Evidence steps">
          <ol className="gx-steps">
            {STEPS.map((entry, index) => {
              const state =
                entry.id === step ? 'is-current' : index < stepIndex ? 'is-done' : '';
              return (
                <li
                  key={entry.id}
                  className={`gx-step ${state}`}
                  aria-current={entry.id === step ? 'step' : undefined}
                >
                  <span className="gx-step-num">{index + 1}</span>
                  <span className="gx-step-label">{entry.label}</span>
                </li>
              );
            })}
          </ol>
        </nav>

        {step === 'source' && (
          <EvidenceSourceStep
            datasetName={api.dataset?.name}
            search={search}
            setSearch={setSearch}
            selected={selected}
            markers={markers}
            toggleMarker={toggleMarker}
            sourceRows={sourceRows}
            sourceLoading={sourceLoading}
            readError={readError}
            sourceSettled={sourceSettled}
            sourceTruncated={sourceTruncated}
            stepBodyRef={stepBodyRef}
          />
        )}

        {step === 'mapping' && (
          <EvidenceMappingStep
            selected={selected}
            configId={configId}
            configs={configs}
            loadConfig={loadConfig}
            setConfigId={setConfigId}
            removeConfig={removeConfig}
            configName={configName}
            setConfigName={setConfigName}
            saveConfig={saveConfig}
            configNote={configNote}
            haplotypeMode={haplotypeMode}
            setHaplotypeMode={setHaplotypeMode}
            setHaplotypeGroup={setHaplotypeGroup}
            setApplied={setApplied}
            markers={markers}
            draftFor={draftFor}
            textProblem={textProblem}
            textOf={textOf}
            setText={setText}
            commitText={commitText}
            patchDraft={patchDraft}
            stepBodyRef={stepBodyRef}
          />
        )}

        {step === 'validation' && (
          <EvidenceValidationStep
            validating={validating}
            selected={selected}
            readError={readError}
            usableMarkers={usableMarkers}
            totalUsable={totalUsable}
            totalUnusable={totalUnusable}
            haplotypeMode={haplotypeMode}
            haplotypeGroup={haplotypeGroup}
            persons={persons}
            validations={validations}
            statusCounts={statusCounts}
            markers={markers}
            stepBodyRef={stepBodyRef}
          />
        )}

        {step === 'apply' && (
          <EvidenceApplyStep
            applied={applied}
            haplotypeReady={haplotypeReady}
            haplotypeGroup={haplotypeGroup}
            applicable={applicable}
            totalUsable={totalUsable}
            selected={selected}
            markers={markers}
            draftFor={draftFor}
            validations={validations}
            stepBodyRef={stepBodyRef}
          />
        )}

        <footer className="gx-wizard-actions">
          <button
            type="button"
            className="small-button"
            disabled={stepIndex === 0}
            onClick={() => {
              // Leaving Apply un-records it, so a later visit shows the drafts
              // as they stand rather than the previous application's summary.
              if (step === 'apply') setApplied(false);
              goToStep(at(STEPS, Math.max(0, stepIndex - 1)).id);
            }}
          >
            Back
          </button>
          <div className="ev-actions">
            <button type="button" className="text-button" onClick={onClose}>
              Cancel
            </button>
            {step !== 'apply' && (
              <button
                type="button"
                className="primary-button"
                disabled={!canAdvance}
                onClick={goNext}
              >
                Next
              </button>
            )}
            {step === 'apply' &&
              (applied ? (
                <button type="button" className="primary-button" onClick={onClose}>
                  Done
                </button>
              ) : (
                <button type="button" className="primary-button" onClick={apply}>
                  {haplotypeReady
                    ? 'Apply haplotype group as evidence'
                    : `Apply ${plural(selected.length, 'marker')} as evidence`}
                </button>
              ))}
          </div>
        </footer>
      </div>
    </div>
  );
}
