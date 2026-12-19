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
import { useEffect, useRef, useState } from 'react';
import type { CallRow, Marker } from '../types/genomics';
import type { Person } from '../types/genetics';
import { EMPTY_FILTER } from '../genomics/filters';
import { MAX_COLLECT, runQuery } from '../genomics/store';
import type { GenomicsApi } from '../genomics/useGenomics';
import { haplotypeGroupId, type DeclaredMarker } from '../genomics/declaredEvidence';
import {
  buildHaplotypeGroup,
  vectorSum,
  type HaplotypeGroupResult,
} from '../genomics/haplotypeEvidence';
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
import { HAPLOTYPE_MODE_ADVANCED, offersHaplotypeGrouping } from './advancedFlags';
import { useDialogFocus, lockBodyScroll } from '../utils/dialogFocus';
import { IconX } from './icons';

const STEPS = [
  { id: 'source', label: 'Source' },
  { id: 'mapping', label: 'Mapping' },
  { id: 'validation', label: 'Validation' },
  { id: 'apply', label: 'Apply' },
] as const;

export type EvidenceWizardStep = (typeof STEPS)[number]['id'];

interface Draft {
  diseaseAllele: 'REF' | 'ALT';
  errorRate: number;
  minQuality: number;
}

type NumericDraftField = 'errorRate' | 'minQuality';

const DEFAULT_DRAFT: Draft = { diseaseAllele: 'ALT', errorRate: 0.001, minQuality: 0 };

/** "1 marker" / "2 markers", with the irregular plural spelled out. */
function plural(count: number, one: string, many?: string): string {
  return `${count.toLocaleString()} ${count === 1 ? one : (many ?? `${one}s`)}`;
}

function labelOf(marker: Marker | null, id: string): string {
  return marker?.rsid ?? id;
}

function clampErrorRate(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(0.5, Math.max(0, value));
}

function clampQuality(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

/**
 * An empty draft set keyed by marker id.
 *
 * Marker ids are file data: on a plain `{}` a marker called `__proto__`
 * would set the prototype instead of storing its draft, and the draft
 * would silently vanish. A null-prototype object keeps every id as data.
 */
function emptyDrafts(): Record<string, Draft> {
  return Object.create(null) as Record<string, Draft>;
}

/**
 * The text still being typed for a numeric field, per marker and field.
 *
 * A number input cannot hold a partial value like `0.`: it reports `''`, and
 * writing the parsed number back erases the decimal point mid-entry. The draft
 * keeps the raw text until it parses; only the committed number is what the
 * validation, save and apply steps read.
 */
function emptyDraftText(): Record<string, Partial<Record<NumericDraftField, string>>> {
  return Object.create(null);
}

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
  const [selected, setSelected] = useState<string[]>(initialMarkers ?? []);
  const [drafts, setDrafts] = useState<Record<string, Draft>>(emptyDrafts);
  const [draftText, setDraftText] = useState(emptyDraftText);
  const [markers, setMarkers] = useState<Map<string, Marker>>(new Map());
  const [configs, setConfigs] = useState<SavedEvidenceConfiguration[]>([]);
  const [configId, setConfigId] = useState('');
  const [configName, setConfigName] = useState('');
  const [configNote, setConfigNote] = useState<string | null>(null);
  const [validations, setValidations] = useState<Map<string, EvidenceValidation>>(new Map());
  const [validating, setValidating] = useState(false);
  /** A read that failed, kept apart from "nothing found" so the two do not look alike. */
  const [readError, setReadError] = useState<string | null>(null);
  const [applied, setApplied] = useState(false);
  /** Read the selected markers as one haplotype instead of one record each. */
  const [haplotypeMode, setHaplotypeMode] = useState(false);
  const [haplotypeGroup, setHaplotypeGroup] = useState<HaplotypeGroupResult | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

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

  // Opening starts a fresh wizard at the step the caller asked for.
  useEffect(() => {
    if (!open) return;
    setStep(initialStep);
    setSelected(initialMarkers ?? []);
    setDrafts(emptyDrafts());
    setDraftText(emptyDraftText());
    setSearch('');
    setConfigId('');
    setConfigName('');
    setConfigNote(null);
    setApplied(false);
    setValidations(new Map());
    // A cancelled validation must not leave the spinner set: reopening at
    // the validation step with no selection never re-runs the effect below,
    // so the flag would stick on "Reading the calls…" for the whole visit.
    setValidating(false);
    setReadError(null);
    // These are per-visit reads too: keeping them would show the last
    // session's rows, labels and spinner under a fresh wizard.
    setSourceRows([]);
    setSourceTruncated(false);
    setSourceLoading(false);
    setMarkers(new Map());
    setHaplotypeMode(false);
    setHaplotypeGroup(null);
  }, [open, initialStep, initialMarkers]);

  // The chart can change under an open wizard (a programmatic or cross-window
  // tab switch). Everything gathered so far is keyed by the old chart's person
  // ids, so Apply would declare its markers on the new chart: start over.
  const scopeRef = useRef(api.scope);
  useEffect(() => {
    if (scopeRef.current === api.scope) return;
    scopeRef.current = api.scope;
    if (!open) return;
    setStep('source');
    setSelected([]);
    setDrafts(emptyDrafts());
    setDraftText(emptyDraftText());
    setValidations(new Map());
    setHaplotypeGroup(null);
    setApplied(false);
    setValidating(false);
    setReadError(null);
  }, [api.scope, open]);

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
        })
        .catch((cause: unknown) => {
          if (cancelled) return;
          // Not "no match": the search itself failed, and saying so keeps a
          // store error from looking like an empty dataset.
          setSourceRows([]);
          setSourceTruncated(false);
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
      const rowsByMarker = new Map<string, CallRow[]>();
      for (const id of selected) {
        const result = await runQuery(
          api.store,
          { ...EMPTY_FILTER, markerId: id },
          { limit: MAX_COLLECT },
        );
        if (cancelled) return;
        rowsByMarker.set(id, result.rows);
        next.set(
          id,
          validateEvidenceDraft({ markerId: id, ...draftFor(id) }, found.get(id) ?? null, result.rows),
        );
      }
      if (cancelled) return;
      setValidations(next);
      setHaplotypeGroup(
        haplotypeMode && selected.length >= 2
          ? buildHaplotypeGroup({
              markers: selected
                .map((id) => found.get(id))
                .filter((marker): marker is Marker => Boolean(marker)),
              rowsByMarker,
              drafts: selected.map((id) => ({ markerId: id, ...draftFor(id) })),
            })
          : null,
      );
      setValidating(false);
    })().catch((cause: unknown) => {
      if (cancelled) return;
      setValidations(new Map());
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
    // `drafts` covers draftFor; the marker map is only for display.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step, selected, drafts, haplotypeMode, api.store]);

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

  /** Commit the typed text as a number, clamped, and drop the draft. */
  const commitText = (id: string, field: NumericDraftField) => {
    const text = draftText[id]?.[field];
    if (text === undefined) return;
    setDraftText((current) => {
      const next = emptyDraftText();
      Object.assign(next, current);
      const entry = { ...(next[id] ?? {}) };
      delete entry[field];
      if (Object.keys(entry).length > 0) next[id] = entry;
      else delete next[id];
      return next;
    });
    // An empty or unreadable entry is discarded, not read as 0: the field
    // falls back to the value it had.
    const value = Number(text);
    if (text.trim() === '' || !Number.isFinite(value)) return;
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
  /** The merged group is the only thing applied in haplotype mode. */
  const haplotypeReady = haplotypeMode && Boolean(haplotypeGroup?.viable);
  const canAdvance =
    step === 'source'
      ? selected.length > 0
      : step === 'mapping'
        ? selected.length > 0
        : step === 'validation'
          ? !validating && (haplotypeMode ? haplotypeReady : usableMarkers > 0)
          : true;

  const stepIndex = STEPS.findIndex((entry) => entry.id === step);

  const goNext = () => {
    if (step === 'source' && selected.length > 0) setStep('mapping');
    else if (step === 'mapping' && selected.length > 0) setStep('validation');
    else if (step === 'validation' && (haplotypeMode ? haplotypeReady : usableMarkers > 0)) {
      setStep('apply');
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
      const first = draftFor(selected[0]);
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

        <ol className="ev-steps" aria-label="Evidence steps">
          {STEPS.map((entry, index) => (
            <li
              key={entry.id}
              className={`ev-step${index < stepIndex ? ' is-done' : ''}`}
              aria-current={entry.id === step ? 'step' : undefined}
            >
              <span className="ev-step-index" aria-hidden>
                {index + 1}
              </span>
              {entry.label}
            </li>
          ))}
        </ol>

        {step === 'source' && (
          <section className="ev-section" aria-label="Source markers">
            <p className="gx-muted gx-small">
              Pick one or more markers from {api.dataset?.name ?? 'the loaded dataset'}. Only the
              calls of a marker you pick are read as evidence.
            </p>
            <label className="gx-field">
              <span>Search markers</span>
              <input
                type="search"
                value={search}
                placeholder="rsID, gene, chromosome or position"
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
            {selected.length > 0 && (
              <ul className="ev-chips" aria-label="Selected markers">
                {selected.map((id) => (
                  <li key={id} className="ev-chip">
                    <span className="ev-marker">{labelOf(markers.get(id) ?? null, id)}</span>
                    <button
                      type="button"
                      className="ev-chip-remove"
                      aria-label={`Remove ${labelOf(markers.get(id) ?? null, id)}`}
                      onClick={() => toggleMarker(id)}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <ul className="ev-source-list" aria-label="Markers in the dataset">
              {sourceRows.map((row) => {
                const checked = selected.includes(row.id);
                return (
                  <li key={row.id}>
                    <label className="ev-source-option">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleMarker(row.id)}
                      />
                      <span className="ev-marker">{labelOf(row.marker, row.id)}</span>
                      <span className="gx-muted gx-small">
                        {row.marker?.gene ? `${row.marker.gene} · ` : ''}
                        {row.marker
                          ? `${row.marker.chromosome}:${row.marker.position.toLocaleString()}`
                          : 'no marker record'}
                        {row.marker?.ref && row.marker?.alt
                          ? ` · ${row.marker.ref}>${row.marker.alt}`
                          : ''}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
            {sourceLoading && <p className="gx-muted gx-small">Reading markers…</p>}
            {readError && (
              <p className="gx-error" role="alert">
                {readError}
              </p>
            )}
            {!sourceLoading && sourceRows.length === 0 && (
              <p className="gx-muted gx-small">
                {search
                  ? `No marker matches “${search}”.`
                  : 'The marker table has no rows to start from. Search by rsID, gene, chromosome or position.'}
              </p>
            )}
            {sourceTruncated && (
              <p className="gx-muted gx-small">
                More markers match than are listed; narrow the search to see the rest.
              </p>
            )}
          </section>
        )}

        {step === 'mapping' && (
          <section className="ev-section" aria-label="Mapping and configuration">
            {selected.length === 0 && (
              <p className="gx-note">
                No marker is selected yet. Pick one in Source, or load a saved configuration below.
              </p>
            )}

            <div className="ev-config">
              <label className="gx-field">
                <span>Saved configuration</span>
                <select
                  value={configId}
                  onChange={(event) => {
                    const config = configs.find((entry) => entry.id === event.target.value);
                    if (config) loadConfig(config);
                    else setConfigId('');
                  }}
                >
                  <option value="">
                    {configs.length === 0 ? 'No saved configurations' : 'Choose a configuration'}
                  </option>
                  {configs.map((config) => (
                    <option key={config.id} value={config.id}>
                      {config.name} ({plural(config.drafts.length, 'marker')})
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="small-button"
                disabled={!configId}
                onClick={() => {
                  const config = configs.find((entry) => entry.id === configId);
                  if (config) loadConfig(config);
                }}
              >
                Load
              </button>
              <button
                type="button"
                className="text-button"
                disabled={!configId}
                onClick={removeConfig}
              >
                Delete
              </button>
              <div className="ev-config-name-row">
                <label className="gx-field">
                  <span>Configuration name</span>
                  <input
                    type="text"
                    value={configName}
                    placeholder="e.g. Trio, two markers"
                    onChange={(event) => setConfigName(event.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="small-button"
                  disabled={!configName.trim() || selected.length === 0}
                  onClick={saveConfig}
                >
                  Save configuration
                </button>
              </div>
            </div>
            {configNote && (
              <p className="gx-muted gx-small" role="status">
                {configNote}
              </p>
            )}

            {/* Phase order is canonicalised at import (the alleles are sorted),
                so haplotype grouping is a hidden experimental reading: the
                engine stays for declarations already saved, but the wizard does
                not offer it. With the flag off `haplotypeMode` stays false and
                the ordinary per-marker path runs. */}
            {offersHaplotypeGrouping(selected.length) && (
              <details className="gx-details ev-haplotype-advanced">
                <summary>Advanced</summary>
                <div className="ev-haplotype-toggle">
                  <label className="gx-check">
                    <input
                      type="checkbox"
                      checked={haplotypeMode}
                      onChange={(event) => {
                        setHaplotypeMode(event.target.checked);
                        // The group is validated afresh on the next step.
                        setHaplotypeGroup(null);
                        setApplied(false);
                      }}
                    />
                    Read as one haplotype when the calls are phased
                  </label>
                  <p className="gx-muted gx-small">
                    The selected markers must sit on one chromosome. Each person's two phased
                    haplotypes give a disease-allele burden and one 0/1/2-copy likelihood for the
                    group, applied once instead of one record per marker. It is a phase-based
                    summary, not a linkage or recombination model.
                  </p>
                </div>
              </details>
            )}
            {!HAPLOTYPE_MODE_ADVANCED && (
              <p className="gx-muted gx-small">
                Haplotype grouping is not offered yet: the importer does not preserve phase order
                across markers.
              </p>
            )}

            <div className="ev-mapping-list">
              {selected.map((id) => {
                const marker = markers.get(id) ?? null;
                const draft = draftFor(id);
                const ref = marker?.ref ?? 'reference allele';
                const alt = marker?.alt ?? 'alternate allele';
                return (
                  <div key={id} className="ev-mapping">
                    <div className="ev-mapping-head">
                      <span className="ev-marker">{labelOf(marker, id)}</span>
                      <span className="gx-muted gx-small">
                        {marker?.gene ? `${marker.gene} · ` : ''}
                        {marker ? `${marker.chromosome}:${marker.position.toLocaleString()}` : id}
                      </span>
                    </div>
                    <div className="ev-mapping-controls">
                      <label>
                        Disease allele
                        <select
                          value={draft.diseaseAllele}
                          onChange={(event) =>
                            patchDraft(id, {
                              diseaseAllele: event.target.value === 'REF' ? 'REF' : 'ALT',
                            })
                          }
                        >
                          <option value="ALT">ALT ({alt})</option>
                          <option value="REF">REF ({ref})</option>
                        </select>
                      </label>
                      <label>
                        Genotyping error rate
                        <input
                          type="text"
                          inputMode="decimal"
                          value={textOf(id, 'errorRate', draft.errorRate)}
                          onChange={(event) => setText(id, 'errorRate', event.target.value)}
                          onBlur={() => commitText(id, 'errorRate')}
                        />
                      </label>
                      <label>
                        Quality floor
                        <input
                          type="text"
                          inputMode="numeric"
                          value={textOf(id, 'minQuality', draft.minQuality)}
                          onChange={(event) => setText(id, 'minQuality', event.target.value)}
                          onBlur={() => commitText(id, 'minQuality')}
                        />
                      </label>
                    </div>
                    <p className="gx-muted gx-small">
                      Error rate 0–0.5, clamped when you leave the field. A call scoring below the
                      quality floor is dropped and named, not averaged in.
                    </p>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {step === 'validation' && (
          <section className="ev-section" aria-label="Validation">
            {validating ? (
              <p className="gx-muted gx-small">Reading the calls for {plural(selected.length, 'marker')}…</p>
            ) : (
              <>
                {!readError && (
                  <p className="gx-note">
                    {usableMarkers === 0
                      ? 'None of the selected markers has a usable call, so nothing can be applied.'
                      : `${plural(usableMarkers, 'marker')} of ${selected.length} ${selected.length === 1 ? 'is' : 'are'} usable: ${plural(totalUsable, 'call')} read, ${plural(totalUnusable, 'call')} not used.`}
                  </p>
                )}
                {readError && (
                  <p className="gx-error" role="alert">
                    Reading the calls failed: {readError}
                  </p>
                )}
                {haplotypeMode && (
                  <div className="ev-haplotype" aria-label="Haplotype group validation">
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
                          {haplotypeGroup.warnings.map((warning) => (
                            <li key={warning}>{warning}</li>
                          ))}
                        </ul>
                      </details>
                    )}
                    {haplotypeGroup && !haplotypeGroup.viable && (
                      <p className="ev-no-usable">
                        No person has a usable phased haplotype, so the group cannot be applied.
                      </p>
                    )}
                  </div>
                )}
                <ul className="ev-validation-list">
                  {selected.map((id) => {
                    const marker = markers.get(id) ?? null;
                    const result = validations.get(id);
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
                              {result.warnings.map((warning) => (
                                <li key={warning}>{warning}</li>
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
        )}

        {step === 'apply' && (
          <section className="ev-section" aria-label="Apply evidence">
            {applied ? (
              <>
                <p className="gx-note">
                  {haplotypeReady
                    ? `Added one haplotype group (${plural(haplotypeGroup?.markers.length ?? 0, 'marker')}, ${plural(haplotypeGroup?.persons.length ?? 0, 'person', 'people')}) to the declared evidence. The Bayes factors above re-solve from the merged likelihood.`
                    : `Added ${plural(applicable.length, 'marker')} with ${plural(totalUsable, 'usable call')} to the declared evidence. The Bayes factors above re-solve from the new calls.`}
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
                <div className="ev-actions">
                  <button type="button" className="primary-button" onClick={onClose}>
                    Done
                  </button>
                </div>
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
                <div className="ev-actions">
                  <button type="button" className="primary-button" onClick={apply}>
                    {haplotypeReady
                      ? 'Apply haplotype group as evidence'
                      : `Apply ${plural(selected.length, 'marker')} as evidence`}
                  </button>
                </div>
              </>
            )}
          </section>
        )}

        <footer className="ev-footer">
          <button
            type="button"
            className="small-button"
            disabled={stepIndex === 0}
            onClick={() => {
              // Leaving Apply un-records it, so a later visit shows the drafts
              // as they stand rather than the previous application's summary.
              if (step === 'apply') setApplied(false);
              setStep(STEPS[Math.max(0, stepIndex - 1)].id);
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
          </div>
        </footer>
      </div>
    </div>
  );
}
