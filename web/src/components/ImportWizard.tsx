/**
 * A four-step import: choose a source, map its columns, check what was read,
 * then say which person each sample belongs to.
 *
 * Nothing here guesses on the user's behalf and hides it: the suggested
 * mapping is shown as editable selects, every unreadable cell is counted
 * before anything is stored, and a sample is only imported once it has been
 * matched to a person.
 */
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { GenomicsApi, ImportReport } from '../genomics/useGenomics';
import type { ParsedImport } from '../genomics/import';
import { hasObservation } from '../types/genomics';
import { suggestSampleMap } from '../genomics/import';
import { at } from '../utils/at';
import { FORMAT_OPTIONS, readImportFile, type ReadImportFileResult } from '../genomics/formats';
import {
  applyMapping,
  suggestMapping,
  type ColumnMapping,
  type MappingSuggestion,
} from '../genomics/mapping';
import { validateParsed, type ImportValidation } from '../genomics/validation';
import {
  emptySampleMap,
  mappedSampleCount,
  withSampleMapping,
} from '../genomics/sampleMap';
import {
  deleteImportConfiguration,
  loadImportConfigurations,
  saveImportConfiguration,
  type SavedImportConfiguration,
} from '../genomics/configurations';
import { takeImportIntent, type ImportIntent, type ImportTemplate } from './importIntent';
import { lockBodyScroll, useDialogFocus } from '../utils/dialogFocus';
import {
  SAMPLE_PAGE,
  applyTemplate,
  claimedColumns,
  copySamples,
  droppedColumnsMessage,
  inferredMapping,
  layoutOf,
  reconcileMapping,
  unclaimedColumns,
  type FormatChoice,
  type Layout,
  type MappingField,
  type Step,
} from './import/model';
import { ImportSourceStep } from './import/ImportSourceStep';
import { ImportMappingStep } from './import/ImportMappingStep';
import { ImportCheckStep } from './import/ImportCheckStep';
import { ImportSamplesStep } from './import/ImportSamplesStep';
import { ImportFileRow } from './import/ImportFileRow';
import { ImportWizardActions } from './import/ImportWizardActions';
import { ImportWizardHeader } from './import/ImportWizardHeader';

interface Props {
  api: GenomicsApi;
  open: boolean;
  onClose: () => void;
}

export function ImportWizard({ api, open, onClose }: Props) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const committed = useRef(false);
  /**
   * The latest wizard action (read, deferred check or commit): an older one
   * still in flight must not write into a wizard that was reset or reopened.
   */
  const readSeq = useRef(0);
  /** The opening's one-shot intent, kept across StrictMode's double effect. */
  const intentRef = useRef<ImportIntent | null | undefined>(undefined);
  /** This render's chart: a run started for another chart is stale even before its effect runs. */
  const scopeNow = useRef(api.scope);
  scopeNow.current = api.scope;
  /** Latest API for the opening/scope effects, which run on an event, not every render. */
  const apiRef = useRef(api);
  apiRef.current = api;

  const [step, setStep] = useState<Step>(1);
  const [formatChoice, setFormatChoice] = useState<FormatChoice>('auto');
  const [template, setTemplate] = useState<ImportTemplate | null>(null);
  const [source, setSource] = useState<ReadImportFileResult | null>(null);
  const [suggestion, setSuggestion] = useState<MappingSuggestion | null>(null);
  const [mapping, setMapping] = useState<ColumnMapping | null>(null);
  const [layout, setLayout] = useState<Layout>('wide');
  const [parsed, setParsed] = useState<ParsedImport | null>(null);
  const [validation, setValidation] = useState<ImportValidation | null>(null);
  const [fileName, setFileName] = useState('');
  const [report, setReport] = useState<ImportReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [configurations, setConfigurations] = useState<SavedImportConfiguration[]>([]);
  const [configurationName, setConfigurationName] = useState('');
  const [loadedMapping, setLoadedMapping] = useState<ColumnMapping | null>(null);
  // Null-prototype (see genomics/sampleMap): a sample named "__proto__" must
  // be recorded as an own property, not swallowed by the prototype setter.
  const [sampleMap, setSampleMap] = useState<Record<string, string>>(emptySampleMap);
  /** The bundled demo asked for its samples to be mapped onto the first people. */
  const prefillFirstPeople = useRef(false);
  /** The chart this wizard's state was gathered for: a switch starts it over. */
  const scopeRef = useRef(api.scope);
  /** The sample checkboxes were edited: an empty sample map is then explicit. */
  const [samplesEdited, setSamplesEdited] = useState(false);
  /** How many sample rows were guessed from the first people (demo path). */
  const [guessedCount, setGuessedCount] = useState(0);
  /** How many sample rows step 4 has mounted (the list grows on request). */
  const [visibleSampleCount, setVisibleSampleCount] = useState(SAMPLE_PAGE);
  /** Something worth saying that is not an error (dropped saved columns). */
  const [notice, setNotice] = useState<string | null>(null);

  const refreshConfigurations = () => setConfigurations(loadImportConfigurations());

  // The chart can change under an open wizard (a programmatic or cross-window
  // tab switch), exactly as in EvidenceWizard. Everything gathered so far is
  // keyed by the old chart's person ids, so step 4 would offer persons who no
  // longer exist and the import would fail: start over on the new chart.
  useEffect(() => {
    const currentApi = apiRef.current;
    if (scopeRef.current === currentApi.scope) return;
    scopeRef.current = currentApi.scope;
    if (!open) return;
    // The pending parse, if any, belongs to the chart that started it.
    if (currentApi.pending) currentApi.cancelImport();
    // A read already in flight must not land in the reset wizard.
    readSeq.current += 1;
    mappedSamples.current = '';
    setStep(1);
    setSource(null);
    setSuggestion(null);
    setMapping(null);
    setParsed(null);
    setValidation(null);
    setSampleMap(emptySampleMap());
    setLoadedMapping(null);
    setConfigurationName('');
    setSamplesEdited(false);
    setGuessedCount(0);
    setReport(null);
    setError(null);
    setNotice(null);
    setBusy(false);
    setLayout('wide');
    // Only a scope switch resets: `open` is read, not a trigger.
  }, [api.scope, open]);

  // Each opening starts a fresh wizard. A pending parse is picked up where it
  // is, so "Explore sample data" can hand over an already-read table.
  useEffect(() => {
    // Anything started for another opening is stale now: a late read, check
    // or commit must not write into this one.
    const currentApi = apiRef.current;
    readSeq.current += 1;
    if (!open) {
      // The next opening takes a fresh intent. The ref only spans one opening:
      // StrictMode runs this effect twice, and the second run must not lose it.
      intentRef.current = undefined;
      return;
    }
    if (intentRef.current === undefined) intentRef.current = takeImportIntent();
    const intent = intentRef.current;
    committed.current = false;
    prefillFirstPeople.current = intent?.mapSamplesToFirstPeople ?? false;
    setError(null);
    setReport(null);
    setNotice(null);
    setBusy(false);
    setSource(null);
    setSuggestion(null);
    setMapping(null);
    setParsed(null);
    setValidation(null);
    setSampleMap(emptySampleMap());
    setLoadedMapping(null);
    setConfigurationName('');
    setSamplesEdited(false);
    setGuessedCount(0);
    mappedSamples.current = '';
    setConfigurations(loadImportConfigurations());
    setFormatChoice((intent?.format as FormatChoice | undefined) ?? 'auto');
    setTemplate(intent?.template ?? null);
    if (currentApi.pending) {
      setStep(4);
      setParsed(currentApi.pending.parsed);
      // The pending parse skipped steps 1-3, so nothing has validated it yet.
      // Compute the validation now, from the parse itself, so Back from step 4
      // lands on a populated Validate step instead of an empty dead end.
      setValidation(
        validateParsed(currentApi.pending.parsed, inferredMapping(currentApi.pending.parsed)),
      );
      setFileName(currentApi.pending.fileName);
      setLayout(currentApi.pending.parsed.format === 'long' ? 'long' : 'wide');
    } else if (intent?.step === 2) {
      setStep(2);
      setFileName('');
      setLayout(intent.template === 'long' ? 'long' : 'wide');
    } else {
      setStep(1);
      setFileName('');
      setLayout('wide');
    }
    // The queue is one-shot: only the opening event should consume it.
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      if (step === 1 && fileRef.current) {
        fileRef.current.focus();
        return;
      }
      dialogRef.current
        ?.querySelector<HTMLElement>('.gx-wizard-body h3[tabindex="-1"]')
        ?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [open, step]);

  // Pre-fill the sample map only when the sample set changes, never on every
  // render: a mapping the user edited must survive a keystroke elsewhere.
  const mappedSamples = useRef('');
  useEffect(() => {
    if (!open) {
      // A closed wizard forgets the suggested mapping, so reopening the same
      // file proposes it again instead of skipping the prefill.
      mappedSamples.current = '';
      return;
    }
    if (step !== 4) return;
    const samples = api.pending?.parsed.samples ?? parsed?.samples ?? [];
    const key = samples.join('\u0000');
    if (mappedSamples.current === key) return;
    mappedSamples.current = key;
    let suggested = suggestSampleMap(samples, api.persons);
    let guessed = 0;
    if (prefillFirstPeople.current) {
      // The demo's samples are S-01… and say nothing about who they are, so
      // the first people are a better guess than an empty map. It is only a
      // guess: every select below stays editable.
      const taken = new Set(Object.values(suggested));
      let next = 0;
      for (const sample of samples) {
        if (suggested[sample]) continue;
        while (next < api.persons.length && taken.has(at(api.persons, next).id)) next += 1;
        if (next >= api.persons.length) break;
        // suggestSampleMap returns a null-prototype map, but go through the
        // helper anyway: the write stays safe whatever the map's provenance.
        const personId = at(api.persons, next).id;
        suggested = withSampleMapping(suggested, sample, personId);
        taken.add(personId);
        guessed += 1;
      }
    }
    setGuessedCount(guessed);
    // Upgrade to a null-prototype map regardless of source, so step 4's
    // writes (and Object.keys counting) behave for "__proto__" samples.
    setSampleMap(Object.assign(Object.create(null), suggested));
  }, [open, step, api.pending, api.persons, parsed]);

  // The pending parse is what commitImport reads. Start it once, when the
  // wizard reaches the sample step from its own parse.
  const close = () => {
    // Mid-commit (or mid-read) closing would cancel the pending parse while
    // the commit still holds it: the import would land with the wizard gone,
    // or fail without a report. The wait is short; the buttons re-enable.
    if (busy) return;
    if (!committed.current && api.pending) {
      if (!window.confirm('Discard this pending import?')) return;
      api.cancelImport();
    }
    // A committed import swaps the workspace the opener lived in: the
    // "Explore sample data" button that opened this wizard is gone (the empty
    // state it sat in is replaced by the populated workspace), so the shell's
    // tracked-opener restore has nothing connected to focus and the keyboard
    // lands on <body>. Land on the Genomics workspace tab instead — a stable
    // landmark that exists before and after the swap, and the tab stop the
    // workspaces are reached from. Deferred a frame so the new workspace has
    // rendered (the shell's own cleanup runs first and finds nothing).
    const restoreToWorkspaceTab = committed.current;
    onClose();
    if (restoreToWorkspaceTab) {
      requestAnimationFrame(() =>
        document.getElementById('ws-tab-Genomics')?.focus(),
      );
    }
  };

  useEffect(() => {
    if (!open) return;
    return lockBodyScroll();
  }, [open]);
  useDialogFocus(open, dialogRef, close);

  // What step 4 describes: the parse from this wizard or the handed-over one.
  const importParse = parsed ?? api.pending?.parsed ?? null;
  const samples = importParse?.samples ?? [];

  // Up to two million calls: traverse them once per parse, not on every render
  // of step 4 (each select change, every "Clear all").
  const sampleStats = useMemo(() => {
    const stats = new Map<string, { calls: number; missing: number }>();
    for (const call of importParse?.calls ?? []) {
      const entry = stats.get(call.sample) ?? { calls: 0, missing: 0 };
      entry.calls += 1;
      if (!hasObservation(call.status)) entry.missing += 1;
      stats.set(call.sample, entry);
    }
    return stats;
  }, [importParse]);

  // Person -> the sample holding them, rebuilt once per map change. Asking
  // the map per option made one select change walk it samples × persons times.
  const personOwner = useMemo(() => {
    const owner = new Map<string, string>();
    for (const [sample, personId] of Object.entries(sampleMap)) {
      if (!owner.has(personId)) owner.set(personId, sample);
    }
    return owner;
  }, [sampleMap]);

  // A new parse starts the sample list from the top again.
  useEffect(() => {
    setVisibleSampleCount(SAMPLE_PAGE);
  }, [importParse]);

  if (!open) return null;

  /**
   * A token for one wizard run (read, check or commit).
   *
   * The returned predicate turns false once a newer run starts, the wizard is
   * reset or reopened, or the chart changes. The chart is read from the latest
   * render, so a switch is noticed even before its effect has run.
   */
  const beginRun = () => {
    const seq = ++readSeq.current;
    const scope = scopeNow.current;
    return () => readSeq.current === seq && scopeNow.current === scope;
  };

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    // Only the latest read may write: closing the wizard and reopening it to
    // pick another file leaves the first read in flight, and its late result
    // would otherwise overwrite the second file's state (and clear `busy`
    // mid-read).
    const latest = beginRun();
    setBusy(true);
    setError(null);
    setNotice(null);
    setReport(null);
    try {
      const read = await readImportFile(file, formatChoice === 'custom' ? 'auto' : formatChoice);
      if (!latest()) return;
      const next = suggestMapping(read.text);
      setSource(read);
      setSuggestion(next);
      setFileName(read.fileName);
      setSamplesEdited(false);
      let applied: { mapping: ColumnMapping; layout: Layout };
      if (loadedMapping) {
        // A configuration says what its columns mean, not which samples a
        // file has (see genomics/configurations.ts): re-seed the sample set
        // from this file, or a configuration loaded for one file would drop
        // every sample of the next. Columns this file lacks are cleared, not
        // left set behind a blank select.
        const reconciled = reconcileMapping(loadedMapping, next.header);
        applied = {
          mapping: { ...reconciled.mapping, samples: copySamples(next.mapping.samples) },
          // It only claims a long shape when it still names a sample or
          // genotype column; otherwise the shape read from the file stands.
          layout: layoutOf(reconciled.mapping) === 'long' ? 'long' : next.layout,
        };
        if (reconciled.dropped.length > 0) setNotice(droppedColumnsMessage(reconciled.dropped));
      } else if (template) {
        applied = applyTemplate(next, template);
      } else {
        applied = { mapping: next.mapping, layout: next.layout };
      }
      setMapping(applied.mapping);
      setLayout(applied.layout);
      setParsed(null);
      setValidation(null);
      // A template is a starting shape for the file it was chosen for. Once a
      // file has been read it must not silently override the suggestion of the
      // next file read in the same dialog.
      if (template) setTemplate(null);
    } catch (cause) {
      if (!latest()) return;
      // A file that failed to read must not leave the previous one loaded:
      // the summary and the enabled Next button would then describe a file the
      // user is no longer looking at.
      setSource(null);
      setSuggestion(null);
      setMapping(null);
      setParsed(null);
      setValidation(null);
      setFileName('');
      setError(cause instanceof Error ? cause.message : 'The file could not be read.');
    } finally {
      if (latest()) setBusy(false);
    }
  };

  // The dashed box is styled as a drop target, so it must be one: a file
  // dropped on it would otherwise hit the browser default and navigate the
  // tab away from the wizard.
  const onFileDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  };
  const onFileDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (busy) return;
    void readFile(event.dataTransfer.files?.[0]);
  };

  const setField = (field: MappingField, value: string) => {
    setLoadedMapping(null);
    setNotice(null);
    setMapping((current) => {
      if (!current) return current;
      // Null-prototype copy: a column may be named "__proto__" (see sampleMap.ts).
      const samples = copySamples(current.samples);
      // A column cannot be both a field and a person. Mapping it as a field
      // takes it out of the sample set instead of importing its values as calls.
      if (value) delete samples[value];
      return { ...current, [field]: value === '' ? null : value, samples };
    });
  };

  const toggleSample = (column: string) => {
    setLoadedMapping(null);
    setNotice(null);
    // Even an empty map is now the user's choice, not "no override".
    setSamplesEdited(true);
    setMapping((current) => {
      if (!current) return current;
      const samples = copySamples(current.samples);
      if (Object.hasOwn(samples, column)) delete samples[column];
      else samples[column] = column;
      return { ...current, samples };
    });
  };

  const changeLayout = (next: Layout) => {
    setLoadedMapping(null);
    setNotice(null);
    setLayout(next);
    setMapping((current) => {
      if (!current) return current;
      if (next === 'wide') {
        return { ...current, sample: null, genotype: null, status: null, quality: null, samples: copySamples(current.samples) };
      }
      return { ...current, samples: copySamples({}) };
    });
  };

  const applyConfiguration = (configuration: SavedImportConfiguration) => {
    // A saved mapping may name columns this file does not have: clear them
    // now, or a blank select would still count as mapped (see canMap).
    const header = suggestion?.header ?? [];
    const reconciled =
      header.length > 0
        ? reconcileMapping(configuration.mapping, header)
        : { mapping: configuration.mapping, dropped: [] };
    setMapping(reconciled.mapping);
    setLoadedMapping(reconciled.mapping);
    setSamplesEdited(false);
    setFormatChoice(configuration.format);
    setLayout(layoutOf(reconciled.mapping));
    setError(null);
    setNotice(
      reconciled.dropped.length > 0 ? droppedColumnsMessage(reconciled.dropped) : null,
    );
  };

  const saveConfiguration = () => {
    if (!mapping) return;
    try {
      saveImportConfiguration({
        name: configurationName,
        format: formatChoice === 'custom' ? 'auto' : formatChoice,
        mapping,
      });
      refreshConfigurations();
      setConfigurationName('');
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The configuration could not be saved.');
    }
  };

  const removeConfiguration = (id: string) => {
    // Mirror `saveConfiguration`: `deleteImportConfiguration` throws when
    // storage refuses the write, and an uncaught throw here escaped the
    // click handler before the list could re-sync (FINAL-FIX-STORAGE 5).
    // On failure the storage is unchanged, so refreshing still re-reads the
    // truth — the entry stays listed because it was never deleted.
    try {
      deleteImportConfiguration(id);
      setError(null);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'The configuration could not be deleted.',
      );
    }
    refreshConfigurations();
  };

  const canMap =
    Boolean(mapping) &&
    (source?.kind === 'vcf'
      ? true
      : source?.kind === 'plink'
        ? Boolean(mapping?.sample)
        : Boolean(mapping?.chromosome && mapping?.position));

  const previewValidation = () => {
    if (!source || !mapping) return;
    // Without an explicit selection applyMapping reads an empty sample map as
    // "no override" (mergeMapping) or "keep every sample" (applyVcfMapping),
    // so an untouched empty map would import the very columns nobody chose.
    // Once the user has edited the boxes, the empty map is passed as explicit
    // and stays empty. Refuse the untouched case rather than invert it.
    if (!mapping.sample && Object.keys(mapping.samples).length === 0 && !samplesEdited) {
      setError(
        'No sample columns are selected. Check at least one sample column, or map a sample column and a genotype column for a long table.',
      );
      return;
    }
    // An explicit TSV/CSV choice overrides delimiter detection; auto, custom
    // and the fixed-shape formats leave detection alone.
    const delimiter = formatChoice === 'tsv' ? '\t' : formatChoice === 'csv' ? ',' : undefined;
    const latest = beginRun();
    setBusy(true);
    setError(null);
    // Parsing is synchronous and a large file can freeze the dialog for
    // seconds: yield once so the busy state paints before the main thread is
    // blocked, then parse.
    window.setTimeout(() => {
      if (!latest()) return;
      try {
        // The toggle, the checkbox edits and the delimiter choice are
        // authoritative: detection must not quietly turn a chosen wide table long,
        // resurrect unchecked samples or re-split the columns.
        const outcome = applyMapping(source.text, mapping, {
          layout,
          samplesExplicit: samplesEdited,
          delimiter,
        });
        if (!outcome.ok) {
          setError(outcome.error);
          return;
        }
        // The toggle is authoritative for delimited tables, but VCF and PLINK
        // keep their fixed shapes whatever it says. If the shape read still
        // differs from the chosen one, say so instead of silently importing a
        // layout the user did not choose.
        const readLayout: Layout = outcome.result.format === 'long' ? 'long' : 'wide';
        if (readLayout !== layout) {
          setError(
            readLayout === 'long'
              ? 'This file reads as a long table (a sample column and a genotype column), not the wide shape chosen. Switch Table shape to Long to import it.'
              : 'This file reads as a wide table (one column per sample), not the long shape chosen. Switch Table shape to Wide to import it.',
          );
          return;
        }
        setError(null);
        setParsed(outcome.result);
        setValidation(validateParsed(outcome.result, mapping));
        setStep(3);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : 'The file could not be checked.');
      } finally {
        if (latest()) setBusy(false);
      }
    }, 0);
  };

  const startImport = () => {
    if (!parsed) return;
    setError(null);
    if (!api.pending) {
      const outcome = api.beginParsedImport(parsed, fileName);
      if (!outcome.ok) {
        setError(outcome.message);
        return;
      }
    }
    setStep(4);
  };

  const commit = async () => {
    const latest = beginRun();
    setBusy(true);
    try {
      const result = await api.commitImport(sampleMap);
      // The chart or the wizard may have been reset during the await: the
      // report belongs to the run that asked for it, not to the fresh one.
      if (!latest()) return;
      setReport(result);
      if (result.ok) committed.current = true;
    } finally {
      if (latest()) setBusy(false);
    }
  };

  const backFromImport = () => {
    if (api.pending) api.cancelImport();
    mappedSamples.current = '';
    setSampleMap(emptySampleMap());
    // A failed import's message must not reappear as the next attempt's verdict.
    setReport(null);
    setError(null);
    if (!source) {
      // The pending/demo path jumped straight to step 4 without a loaded
      // source here. There are no columns to map, so land back on the source
      // step with the file name cleared rather than a dead end.
      setFileName('');
      setParsed(null);
      setValidation(null);
      setStep(1);
      return;
    }
    // A parse only reaches step 4 unvalidated when the pending path jumped
    // it there. Recompute from the parse so step 3 is never a dead end; a
    // re-parse from step 2 replaces this the moment it runs.
    if (parsed && !validation) {
      setValidation(validateParsed(parsed, inferredMapping(parsed)));
    }
    setStep(3);
  };

  /** Leave the check step: back to the columns, or to the source when none. */
  const backFromCheck = () => {
    if (source) {
      setStep(2);
      return;
    }
    setFileName('');
    setParsed(null);
    setValidation(null);
    setStep(1);
  };

  const chosenFormat = FORMAT_OPTIONS.find((option) => option.id === formatChoice);
  const accept =
    formatChoice === 'custom'
      ? '.csv,.tsv,.tab,.txt,.vcf,.gz,.raw'
      : (chosenFormat?.accept ?? '');
  const header = suggestion?.header ?? [];
  // A header cell with no name names nothing: it cannot be mapped, and an
  // unlabelled chip or checkbox only looks like a broken control. The parser
  // already ignores empty sample labels, so they are left out of the controls.
  const headerColumns = header.filter((column) => column.trim() !== '');
  const unrecognised = mapping ? unclaimedColumns(header, mapping) : [];
  const claimed = mapping ? claimedColumns(mapping) : new Set<string>();
  // What applyMapping will actually use: a field the mapping leaves empty falls
  // back to detection, so showing the raw mapping would claim "Not in file" for
  // a column that is read anyway.
  const effectiveField = (field: MappingField): string =>
    mapping?.[field] ?? suggestion?.mapping[field] ?? '';
  const mappedCount = mappedSampleCount(sampleMap);
  const unmappedSamples = samples.filter((sample) => !Object.hasOwn(sampleMap, sample));

  const fileRow = (
    <ImportFileRow
      fileRef={fileRef}
      accept={accept}
      busy={busy}
      hasSource={Boolean(source)}
      fileName={fileName}
      onFile={readFile}
    />
  );

  return (
    <div className="gx-dialog-backdrop" role="presentation" onClick={close}>
      <div
        className="gx-dialog gx-wizard"
        role="dialog"
        aria-modal="true"
        aria-labelledby="gx-import-title"
        ref={dialogRef}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <ImportWizardHeader step={step} busy={busy} close={close} />

        <div className="gx-wizard-body" aria-busy={busy}>
          {step === 1 && (
            <ImportSourceStep
              formatChoice={formatChoice}
              setFormatChoice={setFormatChoice}
              onFileDragOver={onFileDragOver}
              onFileDrop={onFileDrop}
              fileRow={fileRow}
              error={error}
            />
          )}

          {step === 2 && (
            <ImportMappingStep
              source={source}
              fileName={fileName}
              onFileDragOver={onFileDragOver}
              onFileDrop={onFileDrop}
              fileRow={fileRow}
              template={template}
              header={header}
              headerColumns={headerColumns}
              unrecognised={unrecognised}
              layout={layout}
              changeLayout={changeLayout}
              effectiveField={effectiveField}
              setField={setField}
              suggestion={suggestion}
              mapping={mapping}
              claimed={claimed}
              toggleSample={toggleSample}
              configurations={configurations}
              configurationName={configurationName}
              setConfigurationName={setConfigurationName}
              saveConfiguration={saveConfiguration}
              applyConfiguration={applyConfiguration}
              removeConfiguration={removeConfiguration}
              error={error}
              notice={notice}
              canMap={canMap}
              busy={busy}
            />
          )}

          {step === 3 && (
            <ImportCheckStep
              parsed={parsed}
              fileName={fileName}
              validation={validation}
              error={error}
            />
          )}

          {step === 4 && (
            <ImportSamplesStep
              fileName={fileName}
              samples={samples}
              guessedCount={guessedCount}
              sampleStats={sampleStats}
              visibleSampleCount={visibleSampleCount}
              setVisibleSampleCount={setVisibleSampleCount}
              sampleMap={sampleMap}
              setSampleMap={setSampleMap}
              personOwner={personOwner}
              persons={api.persons}
              report={report}
              error={error}
            />
          )}
        </div>

        {/* One action bar for every step, outside the body: the body keeps a
            fixed reserved height and the buttons stay on the dialog floor. */}
        <ImportWizardActions
          step={step}
          source={source}
          fileName={fileName}
          suggestion={suggestion}
          busy={busy}
          canMap={canMap}
          validation={validation}
          report={report}
          mappedCount={mappedCount}
          samples={samples}
          unmappedSamples={unmappedSamples}
          onStep={setStep}
          previewValidation={previewValidation}
          startImport={startImport}
          backFromCheck={backFromCheck}
          backFromImport={backFromImport}
          clearSamples={() => setSampleMap(emptySampleMap())}
          close={close}
          commit={commit}
        />
      </div>
    </div>
  );
}
