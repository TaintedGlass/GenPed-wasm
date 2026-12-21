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
import {
  FORMAT_OPTIONS,
  readImportFile,
  type ImportFormat,
  type ReadImportFileResult,
} from '../genomics/formats';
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
  withoutSampleMapping,
} from '../genomics/sampleMap';
import {
  deleteImportConfiguration,
  loadImportConfigurations,
  saveImportConfiguration,
  type SavedImportConfiguration,
} from '../genomics/configurations';
import { takeImportIntent, type ImportIntent, type ImportTemplate } from './importIntent';
import { IconX } from './icons';
import { lockBodyScroll, useDialogFocus } from '../utils/dialogFocus';
import { plural } from '../utils/plural';

interface Props {
  api: GenomicsApi;
  open: boolean;
  onClose: () => void;
}

type Step = 1 | 2 | 3 | 4;
type FormatChoice = ImportFormat | 'custom';
type MappingField = Exclude<keyof ColumnMapping, 'samples' | 'samplesMapped'>;
type Layout = 'wide' | 'long';

const STEP_LABELS = ['Source', 'Columns', 'Check', 'Import'] as const;

/** A detected source described to the user: the internal `kind` stays internal. */
const SOURCE_KIND_LABELS: Record<ReadImportFileResult['kind'], string> = {
  vcf: 'VCF',
  table: 'delimited table',
  plink: 'PLINK .raw',
};

/** Sample rows step 4 mounts at once; the rest are added on request. */
const SAMPLE_PAGE = 100;

const FIELDS: { key: MappingField; label: string; required?: boolean }[] = [
  { key: 'chromosome', label: 'Chromosome', required: true },
  { key: 'position', label: 'Position', required: true },
  { key: 'rsid', label: 'rsID' },
  { key: 'markerId', label: 'Marker ID' },
  { key: 'gene', label: 'Gene' },
  { key: 'ref', label: 'Reference allele' },
  { key: 'alt', label: 'Alternate allele' },
  { key: 'assembly', label: 'Assembly' },
  { key: 'sample', label: 'Sample column' },
  { key: 'genotype', label: 'Genotype column' },
  { key: 'status', label: 'Status column' },
  { key: 'quality', label: 'Quality column' },
];

const LONG_ONLY: MappingField[] = ['sample', 'genotype', 'status', 'quality'];

const METADATA_HEADERS = new Set(['filter', 'info', 'format']);

function headerKey(value: string): string {
  return value.trim().replace(/^#/, '').toLowerCase();
}

function isMetadata(column: string): boolean {
  return METADATA_HEADERS.has(headerKey(column));
}

function claimedColumns(mapping: ColumnMapping): Set<string> {
  const claimed = new Set<string>();
  for (const field of FIELDS) {
    const value = mapping[field.key];
    if (value) claimed.add(headerKey(value));
  }
  for (const source of Object.keys(mapping.samples)) claimed.add(headerKey(source));
  return claimed;
}

function unclaimedColumns(header: string[], mapping: ColumnMapping): string[] {
  const claimed = claimedColumns(mapping);
  return header.filter((column) => {
    const key = headerKey(column);
    return key && !claimed.has(key) && !METADATA_HEADERS.has(key);
  });
}

function layoutOf(mapping: ColumnMapping): Layout {
  return mapping.sample || mapping.genotype ? 'long' : 'wide';
}

/** A null-prototype copy of a column -> label map: a column may be named "__proto__". */
function copySamples(samples: Record<string, string>): Record<string, string> {
  return Object.assign(Object.create(null), samples);
}

/**
 * The mapping a pending parse was read with, reconstructed from the parse
 * itself for validation-only use. `validateParsed` consults the mapping only
 * to name columns nobody claimed, and the columns a parse consumed are
 * exactly the ones it reports. Field names are recovered from `parsed.columns`
 * by the same canonical names the parsers recognised — an approximation, but
 * only ever used to decide which columns step 3 calls unmapped.
 */
function inferredMapping(parsed: ParsedImport): ColumnMapping {
  const columns = parsed.columns ?? [];
  const samples = copySamples({});
  const claimed = new Set<string>();
  const mapping: ColumnMapping = {
    chromosome: null,
    position: null,
    rsid: null,
    markerId: null,
    gene: null,
    ref: null,
    assembly: null,
    alt: null,
    sample: null,
    genotype: null,
    status: null,
    quality: null,
    samples,
  };
  type StringField = Exclude<keyof ColumnMapping, 'samples' | 'samplesMapped'>;
  const pick = (field: StringField, pattern: RegExp) => {
    const column = columns.find((candidate) => pattern.test(candidate.trim()));
    if (column) {
      mapping[field] = column;
      claimed.add(headerKey(column));
    }
  };
  pick('chromosome', /^(chr|chromosome)$/i);
  pick('position', /^(pos|position)$/i);
  pick('rsid', /^rsid$/i);
  pick('markerId', /^(marker|variant|id)$/i);
  pick('gene', /^gene$/i);
  pick('ref', /^(ref|reference)$/i);
  pick('alt', /^(alt|alternate)$/i);
  pick('assembly', /^(assembly|build|genome)$/i);
  pick('sample', /^(sample|individual|person|iid|subject)$/i);
  pick('genotype', /^(genotype|gt|call|alleles)$/i);
  pick('status', /^status$/i);
  pick('quality', /^(quality|qual)$/i);
  for (const column of columns) {
    if (column.trim() && !claimed.has(headerKey(column)) && !isMetadata(column)) {
      samples[column] = column;
    }
  }
  return mapping;
}

/** A template is a starting shape, not a claim about the file. */
function applyTemplate(
  suggestion: MappingSuggestion,
  template: ImportTemplate,
): { mapping: ColumnMapping; layout: Layout } {
  const mapping: ColumnMapping = { ...suggestion.mapping, samples: copySamples(suggestion.mapping.samples) };
  if (template === 'wide') {
    mapping.sample = null;
    mapping.genotype = null;
    mapping.status = null;
    mapping.quality = null;
    mapping.samples = copySamples({});
    const claimed = claimedColumns(mapping);
    for (const column of suggestion.header) {
      if (!column.trim() || isMetadata(column) || claimed.has(headerKey(column))) continue;
      mapping.samples[column] = column;
    }
    return { mapping, layout: 'wide' };
  }
  mapping.samples = copySamples({});
  const pick = (pattern: RegExp, fallback: string | null) =>
    suggestion.header.find((column) => pattern.test(column.trim())) ?? fallback;
  mapping.sample = mapping.sample ?? pick(/^(sample|individual|person|iid|subject)/i, null);
  mapping.genotype = mapping.genotype ?? pick(/^(genotype|gt|call|alleles)/i, null);
  return { mapping, layout: 'long' };
}

/**
 * Drop the fields and sample columns a mapping names that `header` does not
 * have, and respell the ones it does to the header's exact text.
 *
 * A saved configuration is a claim about meaning, not about this file: once
 * one of its columns is absent, leaving it set renders a blank select while
 * the mapping behind it still counts as mapped. What was dropped is returned
 * so the wizard can say which columns went.
 */
function reconcileMapping(
  mapping: ColumnMapping,
  header: string[],
): { mapping: ColumnMapping; dropped: string[] } {
  // The select options are the header text verbatim, so a case-insensitive
  // match must also rewrite the saved spelling to the current one.
  const byKey = new Map<string, string>();
  for (const column of header) {
    const key = headerKey(column);
    if (!byKey.has(key)) byKey.set(key, column);
  }
  const next: ColumnMapping = { ...mapping, samples: copySamples(mapping.samples) };
  const dropped: string[] = [];
  for (const field of FIELDS) {
    const value = next[field.key];
    if (value === null) continue;
    const current = byKey.get(headerKey(value));
    if (current === undefined) {
      dropped.push(value);
      next[field.key] = null;
    } else {
      next[field.key] = current;
    }
  }
  for (const column of Object.keys(next.samples)) {
    const current = byKey.get(headerKey(column));
    if (current === undefined) {
      dropped.push(column);
      delete next.samples[column];
    } else if (current !== column) {
      const label = next.samples[column];
      delete next.samples[column];
      if (label !== undefined) next.samples[current] = label;
    }
  }
  return { mapping: next, dropped };
}

/** Name the saved columns this file does not have, without listing forever. */
function droppedColumnsMessage(dropped: string[]): string {
  const listed = dropped.slice(0, 8);
  const rest = dropped.length - listed.length;
  return `Not in this file, so cleared from the saved mapping: ${listed.join(', ')}${
    rest > 0 ? ` and ${rest} more` : ''
  }.`;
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
    if (scopeRef.current === api.scope) return;
    scopeRef.current = api.scope;
    if (!open) return;
    // The pending parse, if any, belongs to the chart that started it.
    if (api.pending) api.cancelImport();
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api.scope, open]);

  // Each opening starts a fresh wizard. A pending parse is picked up where it
  // is, so "Explore sample data" can hand over an already-read table.
  useEffect(() => {
    // Anything started for another opening is stale now: a late read, check
    // or commit must not write into this one.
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
    if (api.pending) {
      setStep(4);
      setParsed(api.pending.parsed);
      // The pending parse skipped steps 1-3, so nothing has validated it yet.
      // Compute the validation now, from the parse itself, so Back from step 4
      // lands on a populated Validate step instead of an empty dead end.
      setValidation(validateParsed(api.pending.parsed, inferredMapping(api.pending.parsed)));
      setFileName(api.pending.fileName);
      setLayout(api.pending.parsed.format === 'long' ? 'long' : 'wide');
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    <div className="gx-file-row">
      <label htmlFor="gx-import-file">Genotype file</label>
      <input
        ref={fileRef}
        id="gx-import-file"
        type="file"
        accept={accept}
        className="gx-file"
        onChange={(event) => {
          void readFile(event.target.files?.[0]);
          event.target.value = '';
        }}
        disabled={busy}
      />
      {busy && <span className="gx-file-name">Reading…</span>}
      {!busy && source && fileName && <span className="gx-file-name">{fileName}</span>}
    </div>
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
        <header className="gx-dialog-head">
          <h2 id="gx-import-title">Import genotype data</h2>
          <button
            type="button"
            className="icon-button"
            onClick={close}
            aria-label="Close import"
            disabled={busy}
            title={busy ? 'Wait for the current read to finish' : undefined}
          >
            <IconX />
          </button>
        </header>

        {/* Mounted empty and filled later: a live region inserted together with
            its text is often not announced at all. */}
        <p className="visually-hidden" role="status" aria-live="polite">
          {busy
            ? step === 4
              ? 'Importing the mapped samples…'
              : step === 2
                ? 'Checking the data…'
                : 'Reading the file…'
            : ''}
        </p>

        <nav aria-label="Import steps">
          <ol className="gx-steps">
            {STEP_LABELS.map((label, index) => {
              const number = (index + 1) as Step;
              const state = number === step ? 'is-current' : number < step ? 'is-done' : '';
              return (
                <li
                  key={label}
                  className={`gx-step ${state}`}
                  aria-current={number === step ? 'step' : undefined}
                >
                  <span className="gx-step-num">{number}</span>
                  <span className="gx-step-label">{label}</span>
                </li>
              );
            })}
          </ol>
        </nav>

        <div className="gx-wizard-body" aria-busy={busy}>
          {step === 1 && (
            <section aria-label="Select a source">
              <h3 tabIndex={-1}>Select a source</h3>
              <p className="gx-muted">
                Nothing is uploaded: the file is read in this browser and stored in this browser.
              </p>
              <div className="gx-format-grid" role="group" aria-label="File format">
                {FORMAT_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={formatChoice === option.id}
                    className={`gx-format-card ${formatChoice === option.id ? 'is-active' : ''}`}
                    onClick={() => setFormatChoice(option.id)}
                  >
                    <strong>{option.label}</strong>
                    <span>{option.hint}</span>
                  </button>
                ))}
                <button
                  type="button"
                  aria-pressed={formatChoice === 'custom'}
                  className={`gx-format-card ${formatChoice === 'custom' ? 'is-active' : ''}`}
                  onClick={() => setFormatChoice('custom')}
                >
                  <strong>Custom mapping</strong>
                  <span>Read a delimited table as text and name every column yourself.</span>
                </button>
              </div>
              <div className="gx-dropzone" onDragOver={onFileDragOver} onDrop={onFileDrop}>
                {fileRow}
              </div>
              {error && (
                <p className="gx-error" role="alert">
                  {error}
                </p>
              )}
            </section>
          )}

          {step === 2 && (
            <section aria-label="Map columns">
              <h3 tabIndex={-1}>Map columns</h3>
              <p className="gx-muted">
                {source
                  ? `${fileName} · ${header.length} column${header.length === 1 ? '' : 's'}. Detected fields are editable; nothing is hidden.`
                  : 'Choose a file to fill this template, then correct any column it guessed wrong.'}
              </p>
              {!source && (
                <div className="gx-dropzone" onDragOver={onFileDragOver} onDrop={onFileDrop}>
                  {fileRow}
                  {template && (
                    <p className="gx-small gx-muted">
                      Template: {template === 'wide' ? 'wide table (one column per sample)' : 'long table (one row per call)'}.
                    </p>
                  )}
                </div>
              )}
              {source && (
                <>
                  <div className="gx-header-chips" role="group" aria-label="Detected header">
                    {headerColumns.map((column, index) => (
                      <span
                        key={`${column}-${index}`}
                        className={`gx-header-chip ${unrecognised.includes(column) ? 'is-unrecognised' : ''}`}
                        title={unrecognised.includes(column) ? 'Not mapped to a field or sample' : undefined}
                      >
                        {column}
                      </span>
                    ))}
                  </div>

                  <div className="gx-layout-toggle" role="radiogroup" aria-label="Table shape">
                    <span className="gx-small">Table shape</span>
                    <label className="gx-check">
                      <input
                        type="radio"
                        name="gx-layout"
                        checked={layout === 'wide'}
                        onChange={() => changeLayout('wide')}
                      />
                      Wide: one column per sample
                    </label>
                    <label className="gx-check">
                      <input
                        type="radio"
                        name="gx-layout"
                        checked={layout === 'long'}
                        onChange={() => changeLayout('long')}
                      />
                      Long: one row per call
                    </label>
                  </div>

                  <div className="gx-field-grid">
                    {FIELDS.filter((field) => layout === 'long' || !LONG_ONLY.includes(field.key)).map(
                      (field) => (
                        <div className="gx-field-row" key={field.key}>
                          <label htmlFor={`gx-map-${field.key}`}>
                            {field.label}
                            {field.required ? ' *' : ''}
                          </label>
                          <select
                            id={`gx-map-${field.key}`}
                            value={effectiveField(field.key)}
                            onChange={(event) => setField(field.key, event.target.value)}
                          >
                            {/* Detection refills a cleared field, so "Not in
                                file" is only offered where it is true. */}
                            <option
                              value=""
                              disabled={Boolean(suggestion?.mapping[field.key])}
                            >
                              Not in file
                            </option>
                            {headerColumns.map((column, index) => (
                              <option key={`${column}-${index}`} value={column}>
                                {column}
                              </option>
                            ))}
                          </select>
                        </div>
                      ),
                    )}
                  </div>

                  {layout === 'wide' ? (
                    <fieldset className="gx-sample-fieldset">
                      <legend className="gx-small">Sample columns</legend>
                      <div className="gx-sample-grid">
                        {headerColumns.map((column, index) => {
                          const checked = mapping ? Object.hasOwn(mapping.samples, column) : false;
                          const isField = claimed.has(headerKey(column)) && !checked;
                          return (
                            <label className="gx-check" key={`${column}-${index}`}>
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={isField || isMetadata(column)}
                                onChange={() => toggleSample(column)}
                              />
                              <span>{column}</span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>
                  ) : (
                    <p className="gx-small gx-muted">
                      {source.kind === 'plink'
                        ? 'PLINK .raw: IID names the sample and the remaining columns are variants. Only the sample column needs mapping.'
                        : 'A long table needs both a sample column and a genotype column. Rows without them stay in the validation report rather than being dropped silently.'}
                    </p>
                  )}

                  <p className="gx-small">
                    Unrecognised columns: {unrecognised.length === 0 ? 'none' : unrecognised.join(', ')}
                  </p>

                  <div className="gx-configs">
                    <div className="gx-file-row">
                      <label htmlFor="gx-config-name">Saved configuration</label>
                      <input
                        id="gx-config-name"
                        className="gx-config-name"
                        value={configurationName}
                        placeholder="Name this mapping"
                        onChange={(event) => setConfigurationName(event.target.value)}
                      />
                      <button
                        type="button"
                        className="small-button"
                        onClick={saveConfiguration}
                        disabled={!configurationName.trim() || !mapping}
                      >
                        Save
                      </button>
                    </div>
                    {configurations.length > 0 && (
                      <ul className="gx-config-list">
                        {configurations.map((configuration) => (
                          <li key={configuration.id}>
                            <span className="gx-config-name">
                              {configuration.name} <em>· {configuration.format}</em>
                            </span>
                            <button
                              type="button"
                              className="small-button"
                              onClick={() => applyConfiguration(configuration)}
                            >
                              Load
                            </button>
                            <button
                              type="button"
                              className="small-button danger"
                              onClick={() => {
                                if (
                                  window.confirm(
                                    `Delete saved configuration “${configuration.name}”?`,
                                  )
                                ) {
                                  removeConfiguration(configuration.id);
                                }
                              }}
                              aria-label={`Delete configuration ${configuration.name}`}
                            >
                              Delete
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </>
              )}
              {error && (
                <p className="gx-error" role="alert">
                  {error}
                </p>
              )}
              {notice && (
                <p className="gx-small gx-muted" role="status">
                  {notice}
                </p>
              )}
              {!canMap && !busy && (
                <p className="gx-small gx-muted">
                  {source?.kind === 'plink'
                    ? 'Choose the sample column before checking the data.'
                    : 'Choose the chromosome and position columns before checking the data.'}
                </p>
              )}
            </section>
          )}

          {step === 3 && (
            <section aria-label="Check the import">
              <h3 tabIndex={-1}>Check what was read</h3>
              {parsed && (
                <p className="gx-muted">
                  {fileName} · {parsed.markers.length} marker
                  {parsed.markers.length === 1 ? '' : 's'} · {parsed.samples.length} sample
                  {parsed.samples.length === 1 ? '' : 's'} · {parsed.format} layout
                </p>
              )}
              {validation && (
                <>
                  <div className="gx-counts">
                    <div className="gx-count">
                      <strong>{validation.records.toLocaleString()}</strong>
                      <span>records read</span>
                    </div>
                    <div className="gx-count">
                      <strong>{validation.valid.toLocaleString()}</strong>
                      <span>valid calls</span>
                    </div>
                    <div className={`gx-count ${validation.missingValues > 0 ? 'is-warn' : ''}`}>
                      <strong>{validation.missingValues.toLocaleString()}</strong>
                      <span>no genotype</span>
                    </div>
                    <div className={`gx-count ${validation.invalidGenotypes > 0 ? 'is-bad' : ''}`}>
                      <strong>{validation.invalidGenotypes.toLocaleString()}</strong>
                      <span>invalid genotypes</span>
                    </div>
                    <div className={`gx-count ${validation.duplicateMarkers.length > 0 ? 'is-warn' : ''}`}>
                      <strong>{validation.duplicateMarkers.length.toLocaleString()}</strong>
                      <span>duplicate markers</span>
                    </div>
                    <div className={`gx-count ${validation.unrecognisedColumns.length > 0 ? 'is-warn' : ''}`}>
                      <strong>{validation.unrecognisedColumns.length.toLocaleString()}</strong>
                      <span>unmapped columns</span>
                    </div>
                  </div>
                  {validation.duplicateMarkers.length > 0 && (
                    <p className="gx-small">
                      Duplicate marker ids: {validation.duplicateMarkers.slice(0, 10).join(', ')}
                      {validation.duplicateMarkers.length > 10
                        ? ` …and ${validation.duplicateMarkers.length - 10} more`
                        : ''}
                    </p>
                  )}
                  {validation.unrecognisedColumns.length > 0 && (
                    <p className="gx-small">
                      Columns not mapped: {validation.unrecognisedColumns.join(', ')}
                    </p>
                  )}
                  {validation.warnings.length > 0 && (
                    <details className="gx-warnings" open>
                      <summary>
                        {validation.warnings.length} warning
                        {validation.warnings.length === 1 ? '' : 's'}
                      </summary>
                      <ul>
                        {validation.warnings.map((warning) => (
                          <li key={warning}>{warning}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                  <p className="gx-note">
                    Nothing is discarded at this step. Missing and invalid calls are kept with their
                    status, and every unmapped column is named above.
                  </p>
                </>
              )}
              {error && (
                <p className="gx-error" role="alert">
                  {error}
                </p>
              )}
            </section>
          )}

          {step === 4 && (
            <section aria-label="Match samples to people">
              <h3 tabIndex={-1}>Which person is each sample?</h3>
              <p className="gx-muted">
                {fileName} · {samples.length} sample{samples.length === 1 ? '' : 's'}. Unmapped
                samples are skipped, never guessed.
              </p>
              {guessedCount > 0 && (
                <p className="gx-small gx-muted">
                  {plural(guessedCount, 'mapping was', 'mappings were')} suggested from the chart’s
                  first people. Every row stays editable.
                </p>
              )}
              <ul className="gx-mapping-list gx-mapping-import">
                <li className="gx-mapping-head" aria-hidden="true">
                  <span>Sample · records</span>
                  <span>Person</span>
                </li>
                {samples.slice(0, visibleSampleCount).map((sample, index) => {
                  const stats = sampleStats.get(sample);
                  return (
                  <li key={`${sample}-${index}`}>
                    <span className="gx-sample">
                      {sample}
                      {stats && (
                        <span className="gx-sample-meta">
                          {' '}
                          · {plural(stats.calls, 'call')}
                          {stats.missing > 0 ? `, ${stats.missing} no genotype` : ''}
                        </span>
                      )}
                    </span>
                    <select
                      aria-label={`Person for sample ${sample}`}
                      value={Object.hasOwn(sampleMap, sample) ? sampleMap[sample] : ''}
                      onChange={(event) =>
                        // withSampleMapping copies into a null-prototype object:
                        // a plain `{...current}` copy would lose a sample
                        // literally named "__proto__" (see genomics/sampleMap.ts).
                        setSampleMap((current) =>
                          event.target.value
                            ? withSampleMapping(current, sample, event.target.value)
                            : withoutSampleMapping(current, sample),
                        )
                      }
                    >
                      <option value="">Skip this sample</option>
                      {api.persons.map((person) => {
                        const owner = personOwner.get(person.id);
                        const takenBy = owner !== undefined && owner !== sample ? owner : null;
                        return (
                          <option key={person.id} value={person.id} disabled={takenBy !== null}>
                            {person.label}
                            {takenBy ? ` (already mapped to ${takenBy})` : ''}
                          </option>
                        );
                      })}
                    </select>
                  </li>
                  );
                })}
                {samples.length > visibleSampleCount && (
                  <li>
                    <button
                      type="button"
                      className="small-button"
                      onClick={() => setVisibleSampleCount((count) => count + SAMPLE_PAGE)}
                    >
                      Show {Math.min(SAMPLE_PAGE, samples.length - visibleSampleCount).toLocaleString()}{' '}
                      more of {samples.length.toLocaleString()} samples
                    </button>
                  </li>
                )}
              </ul>

              {report && (
                <div
                  className={`gx-report ${report.ok ? 'is-ok' : 'is-bad'}`}
                  // A failure is urgent and must be announced even though it
                  // mounts together with its text; success stays polite.
                  role={report.ok ? 'status' : 'alert'}
                >
                  <p>{report.message}</p>
                  {report.diff && (
                    <p className="gx-small gx-muted">
                      {report.diff.callsGained} calls gained · {report.diff.callsLost} lost ·{' '}
                      {report.diff.callsChanged} changed
                    </p>
                  )}
                  {report.warnings.length > 0 && (
                    <ul>
                      {report.warnings.slice(0, 8).map((warning) => (
                        <li key={warning}>{warning}</li>
                      ))}
                      {report.warnings.length > 8 && <li>…and {report.warnings.length - 8} more.</li>}
                    </ul>
                  )}
                </div>
              )}

              {error && (
                <p className="gx-error" role="alert">
                  {error}
                </p>
              )}
            </section>
          )}
        </div>

        {/* One action bar for every step, outside the body: the body keeps a
            fixed reserved height and the buttons stay on the dialog floor. */}
        <footer className="gx-wizard-actions">
          {step === 1 && (
            <>
              <span className="gx-wizard-summary">
                {source
                  ? `${fileName} · ${SOURCE_KIND_LABELS[source.kind]} · ${plural(suggestion?.header.length ?? 0, 'column')}`
                  : 'Choose a file to continue.'}
              </span>
              <button
                type="button"
                className="primary-button gx-wizard-next"
                onClick={() => setStep(2)}
                disabled={!source || !suggestion || busy}
              >
                Next: map columns
              </button>
            </>
          )}
          {step === 2 && (
            <>
              <button type="button" className="small-button" onClick={() => setStep(1)}>
                Back
              </button>
              <button
                type="button"
                className="primary-button gx-wizard-next"
                onClick={previewValidation}
                disabled={!canMap || busy}
              >
                {busy ? 'Checking…' : 'Check the data'}
              </button>
            </>
          )}
          {step === 3 && (
            <>
              <button
                type="button"
                className="small-button"
                onClick={() => {
                  if (source) {
                    setStep(2);
                    return;
                  }
                  setFileName('');
                  setParsed(null);
                  setValidation(null);
                  setStep(1);
                }}
              >
                Back
              </button>
              {!validation && (
                <span className="gx-wizard-summary">
                  Nothing has been checked yet — go Back and choose “Check the data”.
                </span>
              )}
              {validation?.valid === 0 && (
                <span className="gx-wizard-summary">
                  No usable calls were read, so there is nothing to match.
                </span>
              )}
              <button
                type="button"
                className="primary-button gx-wizard-next"
                onClick={startImport}
                disabled={!validation || validation.valid === 0}
                title={
                  !validation
                    ? 'Check the data first (Back, then “Check the data”)'
                    : validation.valid === 0
                      ? 'No usable calls were read'
                      : undefined
                }
              >
                Match samples
              </button>
            </>
          )}
          {step === 4 && (
            <>
              {!report?.ok && (
                <button type="button" className="small-button" onClick={backFromImport} disabled={busy}>
                  Back
                </button>
              )}
              <button
                type="button"
                className="small-button"
                onClick={() => setSampleMap(emptySampleMap())}
                disabled={busy || mappedCount === 0}
              >
                Clear all
              </button>
              <span className="gx-wizard-summary">
                {mappedCount} of {samples.length} sample{samples.length === 1 ? '' : 's'} mapped
                {unmappedSamples.length > 0
                  ? ` · ${unmappedSamples.slice(0, 5).join(', ')}${
                      unmappedSamples.length > 5 ? ` and ${unmappedSamples.length - 5} more` : ''
                    } will be skipped`
                  : ''}
              </span>
              {report?.ok ? (
                <button type="button" className="primary-button" onClick={close}>
                  Done
                </button>
              ) : (
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => void commit()}
                  disabled={busy || mappedCount === 0}
                >
                  {busy
                    ? 'Importing…'
                    : `Import ${mappedCount} sample${mappedCount === 1 ? '' : 's'}`}
                </button>
              )}
            </>
          )}
        </footer>
      </div>
    </div>
  );
}
