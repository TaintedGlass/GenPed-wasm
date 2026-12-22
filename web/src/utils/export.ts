import type {
  CouplePair,
  Person,
  SolverConfig,
  TwinLink,
  TwinZygosity,
} from '../types/genetics';
import { DEFAULT_CONFIG } from '../types/genetics';
import { PEDIGREE_SCHEMA, validateJsonSchema } from './schemaValidate';
import {
  canBePartners,
  coupleFromKey,
  coupleKey,
  parentCycleProblem,
  personIdProblem,
} from '../engine/relationships';
import { personCapRefusal } from './families';
import { resolveColors } from '../theme';
import { at } from './at';

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** A filename that survives a file system, from whatever the user typed. */
export function slug(name: string): string {
  // Unicode letters and digits are kept: an ASCII-only class collapsed every
  // Chinese, Arabic or Cyrillic title to "pedigree", so they all collided.
  const cleaned = name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/(^-|-$)/g, '');
  // Filesystems cap one name component at 255 bytes; 80 characters leaves
  // room for the extension and for multi-byte letters. Count code points so
  // a cut never splits a surrogate pair.
  return Array.from(cleaned).slice(0, 80).join('').replace(/-$/, '') || 'pedigree';
}

export function downloadText(filename: string, text: string, type: string): void {
  downloadBlob(filename, new Blob([text], { type }));
}

/** The presentation properties that decide how the chart paints. */
const PAINT_PROPERTIES = [
  'display',
  'visibility',
  'opacity',
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-linecap',
  'stroke-linejoin',
  'paint-order',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
] as const;

/**
 * Copy computed paint values onto the export clone.
 *
 * The chart is styled partly by classes in the app's stylesheets, which an
 * exported SVG does not carry: `.overlay-pill` lost its fill and
 * `.has-evidence-role` its stroke, so the file looked different from the
 * screen. `read` is the browser's computed-style lookup, injectable so the
 * copy rule is tested without a DOM. Both trees have the same shape at this
 * point (nodes are removed only afterwards), so they pair by index.
 */
export function inlineComputedPaint(
  source: readonly Element[],
  clone: readonly Element[],
  read: (element: Element, property: string) => string,
): void {
  const count = Math.min(source.length, clone.length);
  for (let index = 0; index < count; index += 1) {
    const target = clone[index] as Element & { style?: CSSStyleDeclaration };
    if (!target.style) continue;
    for (const property of PAINT_PROPERTIES) {
      const value = read(at(source, index), property);
      if (value) target.style.setProperty(property, value);
    }
  }
}

function cleanClone(svg: SVGSVGElement): SVGSVGElement {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  // One style resolution per element: 18 properties × every node otherwise.
  const computed = new Map<Element, CSSStyleDeclaration>();
  inlineComputedPaint(
    [svg, ...svg.querySelectorAll('*')],
    [clone, ...clone.querySelectorAll('*')],
    (element, property) => {
      let style = computed.get(element);
      if (!style) {
        style = window.getComputedStyle(element);
        computed.set(element, style);
      }
      return style.getPropertyValue(property);
    },
  );
  clone.querySelectorAll('[data-export="exclude"]').forEach((node) => node.remove());
  clone.querySelectorAll('[tabindex]').forEach((node) => node.removeAttribute('tabindex'));
  clone.querySelectorAll('[role="button"]').forEach((node) => node.removeAttribute('role'));
  clone.querySelectorAll('[aria-pressed]').forEach((node) => node.removeAttribute('aria-pressed'));
  clone.querySelectorAll('title').forEach((node) => {
    if (node.parentElement?.tagName.toLowerCase() === 'svg') return;
    node.remove();
  });
  const viewBox = clone.getAttribute('viewBox');
  if (viewBox) {
    const parts = viewBox.split(/\s+/).map(Number);
    const width = parts[2];
    const height = parts[3];
    if (width !== undefined && height !== undefined) {
      clone.setAttribute('width', String(Math.round(width)));
      clone.setAttribute('height', String(Math.round(height)));
    }
  }
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
  return clone;
}

/**
 * The chart's own extent, independent of the current zoom.
 *
 * The live `viewBox` tracks the zoom viewport, so exporting it would export a
 * cropped fragment of a chart the user had zoomed into. The SVG carries the
 * unzoomed extent in `data-chart-box` so exports always cover the whole
 * pedigree.
 */
function chartBox(svg: SVGSVGElement): { x: number; y: number; width: number; height: number } {
  // SVG allows comma as well as whitespace between viewBox numbers.
  const box = (raw: string | null): number[] | null => {
    if (!raw) return null;
    const parts = raw.trim().split(/[\s,]+/).map(Number);
    return parts.length === 4 && parts.every((n) => Number.isFinite(n)) ? parts : null;
  };
  const declared = box(svg.getAttribute('data-chart-box'));
  if (declared) {
    return {
      x: at(declared, 0),
      y: at(declared, 1),
      width: at(declared, 2),
      height: at(declared, 3),
    };
  }
  const [x, y, width, height] = box(svg.getAttribute('viewBox')) ?? [0, 0, 600, 400];
  return {
    x: x || 0,
    y: y || 0,
    width: width || 600,
    height: height || 400,
  };
}

function serializeSvg(svg: SVGSVGElement): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${printSvgMarkup(svg)}`;
}

/**
 * The chart's clean, unzoomed SVG markup with computed paint inlined, for the
 * print report. No XML declaration: it is injected into the page DOM.
 */
export function printSvgMarkup(svg: SVGSVGElement): string {
  const clone = cleanClone(svg);
  const box = chartBox(svg);
  clone.setAttribute('viewBox', `${box.x} ${box.y} ${box.width} ${box.height}`);
  clone.setAttribute('width', String(Math.round(box.width)));
  clone.setAttribute('height', String(Math.round(box.height)));
  return new XMLSerializer().serializeToString(clone);
}

export function exportSvg(svg: SVGSVGElement, name = 'genped-pedigree'): void {
  downloadText(`${name}.svg`, serializeSvg(svg), 'image/svg+xml');
}

/**
 * Largest canvas a PNG export may allocate, in pixels.
 *
 * A fixed 2x scale is four bytes per drawing unit squared: a 6000x4000-unit
 * chart would ask for a 12000x8000 canvas (about 384 MB) and could exhaust a
 * phone. The scale shrinks for huge charts instead of failing outright.
 */
const MAX_PNG_PIXELS = 16_000_000;

export async function exportPng(svg: SVGSVGElement, name = 'genped-pedigree'): Promise<void> {
  const clone = cleanClone(svg);
  const box = chartBox(svg);
  const width = box.width;
  const height = box.height;
  const scale = Math.min(2, Math.sqrt(MAX_PNG_PIXELS / Math.max(1, width * height)));
  clone.setAttribute('viewBox', `${box.x} ${box.y} ${width} ${height}`);
  clone.setAttribute('width', String(width));
  clone.setAttribute('height', String(height));
  const source = `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`;
  // A blob URL, unlike a percent-encoded data URL, does not keep a second
  // encoded copy of the whole SVG in memory, and it can be revoked afterwards.
  const url = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml' }));

  try {
    await new Promise<void>((resolve, reject) => {
      const image = new Image();
      image.onload = () => {
        // An error thrown in this handler (a tainted canvas, a failed
        // toBlob) would otherwise escape to the window and leave the
        // returned promise pending forever.
        try {
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(width * scale));
          canvas.height = Math.max(1, Math.round(height * scale));
          const context = canvas.getContext('2d');
          if (!context) {
            reject(new Error('Canvas is unavailable in this browser.'));
            return;
          }
          context.fillStyle = resolveColors().paper;
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.drawImage(image, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((blob) => {
            if (!blob) {
              reject(new Error('PNG encoding failed.'));
              return;
            }
            downloadBlob(`${name}.png`, blob);
            resolve();
          }, 'image/png');
        } catch (error) {
          reject(error instanceof Error ? error : new Error('The chart could not be rasterised.'));
        }
      };
      image.onerror = () => reject(new Error('The chart could not be rasterised.'));
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Why these people cannot form a readable pedigree, or null.
 *
 * The JSON importer refuses each of these, and the exporter must not write a
 * file the importer would refuse: a stored chart can carry a dangling parent
 * id (`normalizePersons` keeps any string), a self-parent, two same-sex
 * parents or a parent cycle. One check for both directions keeps what is
 * written and what is read back agreeing on what a valid pedigree is.
 */
function structureProblem(persons: Person[]): string | null {
  const byId = new Map(persons.map((person) => [person.id, person]));
  for (const person of persons) {
    for (const parentId of [person.mother_id, person.father_id]) {
      // `''` is not "no parent": the importer refuses it, so the exporter
      // must not write a stored chart that carries it.
      if (parentId === '') {
        return `"${person.label}" has an empty parent id; a parent must be null or a non-empty id.`;
      }
      if (parentId && !byId.has(parentId)) {
        return `"${person.label}" references missing parent "${parentId}".`;
      }
    }
    if (person.mother_id === person.id || person.father_id === person.id) {
      return `"${person.label}" cannot be their own parent.`;
    }
    if (person.mother_id && person.mother_id === person.father_id) {
      return `"${person.label}" lists the same person as both parents.`;
    }
  }

  // Two men, or two women, cannot reproduce, so a child cannot have two
  // parents of the same sex.
  for (const person of persons) {
    if (!person.mother_id || !person.father_id) continue;
    const mother = byId.get(person.mother_id);
    const father = byId.get(person.father_id);
    if (!mother || !father) continue;
    if (!canBePartners(mother.sex, father.sex)) {
      return `"${person.label}" has two ${mother.sex === 'Male' ? 'male' : 'female'} parents (${mother.label} and ${father.label}), which cannot reproduce.`;
    }
  }

  // The same cycle refusal the PED import applies, through the one shared
  // check in relationships.ts, before a cycle can reach layout or the solver.
  return parentCycleProblem(persons);
}

/**
 * Why this chart cannot be written as a PED table, or a file the app could
 * read back. One message per offending person id, plus one for broken parent
 * links.
 *
 * The PED writer and the JSON writer both serve the app's own importers, and
 * both importers refuse a `|`, whitespace or a bare `0` in an id, a dangling
 * or impossible parent link, and a parent cycle. A stored chart can still
 * contain them (it was written by an older build before the import refused
 * them), so export must refuse rather than write a file that reimports as an
 * error or as a different pedigree.
 */
export function pedigreeExportBlockers(persons: Person[]): string[] {
  // The importers refuse a file with no people, so exporting one would write a
  // file the app itself cannot read back.
  if (persons.length === 0) {
    return ['This chart has no people, so there is no pedigree to export.'];
  }
  const blockers = persons.flatMap((person) => {
    const problem = personIdProblem(person.id);
    return problem
      ? [`Person id “${person.id}” ${problem}; a pedigree file holding it could not be imported again.`]
      : [];
  });
  const structure = structureProblem(persons);
  if (structure) {
    blockers.push(
      `This chart cannot be imported again: ${structure} Fix the parent links before exporting.`,
    );
  }
  return blockers;
}

/**
 * What a PED table cannot carry that this chart actually uses, one sentence
 * per loss, or an empty list when the table round-trips.
 *
 * The six PED columns hold ids, parents, sex and phenotype only. Everything
 * else the chart can express — labels that differ from ids, carrier and
 * deceased status, an explicit generation, twin links, childless partner
 * links, and the solver config — is silently absent from the table and from
 * the chart read back from it. The caller should tell the user before they
 * write the file; the JSON export is the round-tripping format.
 */
export function pedRoundTripLosses(
  persons: Person[],
  config: SolverConfig,
  couples: string[],
): string[] {
  const losses: string[] = [];
  const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

  const renamed = persons.filter((person) => person.label !== person.id).length;
  if (renamed) {
    losses.push(
      `${count(renamed, 'label differs', 'labels differ')} from the id, so ${renamed === 1 ? 'it is' : 'they are'} lost (PED has no label column).`,
    );
  }
  const carriers = persons.filter((person) => person.obligate_carrier).length;
  if (carriers) {
    losses.push(`${count(carriers, 'obligate carrier status is', 'obligate carrier states are')} lost.`);
  }
  const deceased = persons.filter((person) => person.deceased).length;
  if (deceased) {
    losses.push(`${count(deceased, 'deceased flag is', 'deceased flags are')} lost.`);
  }
  const generations = persons.filter(
    (person) => person.generation !== null && person.generation !== undefined,
  ).length;
  if (generations) {
    losses.push(
      `${count(generations, 'explicit generation is', 'explicit generations are')} lost; rows are read back in pedigree order.`,
    );
  }
  const twins = persons.filter((person) => person.twin).length;
  if (twins) {
    losses.push(`${count(twins, 'twin link is', 'twin links are')} lost (PED has no twin columns).`);
  }

  // A couple a shared child implies survives, because both parents are on the
  // child's row. An explicit couple with no child does not.
  const implied = new Set<string>();
  for (const person of persons) {
    if (person.mother_id && person.father_id) {
      implied.add(coupleKey(person.mother_id, person.father_id));
    }
  }
  const explicit = new Set<string>();
  for (const key of couples) {
    const pair = coupleFromKey(key);
    if (!pair) continue;
    const normalized = coupleKey(pair[0], pair[1]);
    if (!implied.has(normalized)) explicit.add(normalized);
  }
  if (explicit.size) {
    losses.push(
      `${count(explicit.size, 'explicit couple without a shared child is', 'explicit couples without a shared child are')} lost.`,
    );
  }

  const changed = (
    [
      ['penetrance', 'penetrance'],
      ['phenocopy_rate', 'phenocopy rate'],
      ['de_novo_rate', 'de novo rate'],
      ['allele_freq_q', 'allele frequency q'],
      ['founder_inbreeding', 'founder inbreeding'],
    ] as const
  )
    .filter(([field]) => config[field] !== DEFAULT_CONFIG[field])
    .map(([, label]) => label);
  if (changed.length) {
    losses.push(
      `The solver config (${changed.join(', ')}) is not exported; a PED import uses the defaults.`,
    );
  }
  return losses;
}

/**
 * The six-column PED table, as text, so import can be tested against it.
 *
 * PED has no column for a label that differs from the id, carrier or deceased
 * status, an explicit generation, twins, or a childless explicit couple, and
 * the reader rebuilds its own default config. All of those are lost here; the
 * JSON export is the round-tripping format. `pedRoundTripLosses` names the
 * losses a particular chart would suffer.
 */
export function pedText(persons: Person[], familyId = 'FAM'): string {
  if (persons.length === 0) {
    throw new Error('This chart has no people, so there is no pedigree to export.');
  }
  const byId = new Map(persons.map((p) => [p.id, p]));
  // PED is whitespace-delimited, so any whitespace inside a field would become
  // a column or a row. This replacement is defence in depth, not a silent
  // rename: `pedigreeExportBlockers` is what refuses such an id before export.
  const field = (value: string): string => value.replace(/\s+/g, '_');
  const rows = persons.map((p) => {
    const father = p.father_id && byId.has(p.father_id) ? field(p.father_id) : '0';
    const mother = p.mother_id && byId.has(p.mother_id) ? field(p.mother_id) : '0';
    const sex = p.sex === 'Male' ? '1' : p.sex === 'Female' ? '2' : '0';
    // PED phenotype: 2 affected, 1 unaffected, 0 unknown. A person whose
    // phenotype was never recorded must not be exported as unaffected.
    const phenotype = p.affected === true ? '2' : p.affected === false ? '1' : '0';
    return [field(familyId), field(p.id), father, mother, sex, phenotype].join('\t');
  });
  return `${rows.join('\n')}\n`;
}

export function exportPed(persons: Person[], familyId = 'FAM'): void {
  // The same gate the JSON writer applies: a caller other than App must not
  // get a table whose ids were silently rewritten (or whose rows collapsed
  // as duplicates) and which reimports as a different pedigree.
  const blockers = pedigreeExportBlockers(persons);
  if (blockers.length) throw new Error(blockers.join(' '));
  downloadText(`${familyId.toLowerCase()}-pedigree.ped`, pedText(persons, familyId), 'text/plain');
}

/** A parsed pedigree file in the app's in-memory shape: twin links nested. */
export interface PedigreeFile {
  schema_version: number;
  persons: Person[];
  config: SolverConfig;
  /** Explicit partner links that are not implied by a shared child. */
  couples: CouplePair[];
}

/**
 * One person as the FILE carries them.
 *
 * `schema/pedigree.json` declares the twin link as the flat
 * `twin_id`/`twin_zygosity` pair, not the nested `Person.twin` the app keeps in
 * memory; the reader accepts both, because older exports wrote the nested one.
 */
export interface PedigreeFilePerson extends Omit<Person, 'twin'> {
  twin_id?: string | null;
  twin_zygosity?: TwinZygosity | null;
}

/** The schema-v1 document written to disk. */
export interface PedigreeFileDocument {
  schema_version: number;
  persons: PedigreeFilePerson[];
  config: SolverConfig;
  couples: CouplePair[];
}

export function toPedigreeFile(
  persons: Person[],
  config: SolverConfig,
  couples: string[] = [],
): PedigreeFileDocument {
  const blockers = pedigreeExportBlockers(persons);
  if (blockers.length) throw new Error(blockers.join(' '));
  const byId = new Map(persons.map((p) => [p.id, p]));
  // A pair a shared child already implies is a couple on import without an
  // explicit line; writing it as explicit would contradict the field's
  // documented meaning (explicit links not implied by a shared child).
  const implied = new Set<string>();
  for (const person of persons) {
    if (person.mother_id && person.father_id) {
      implied.add(coupleKey(person.mother_id, person.father_id));
    }
  }
  const seen = new Set<string>();
  const linked: CouplePair[] = [];
  for (const key of couples) {
    // The shared reader returns null for an ambiguous key; guessing would
    // export a different couple than the chart holds.
    const pair = coupleFromKey(key);
    if (!pair) continue;
    const [a, b] = pair;
    if (!a || !b || a === b || !byId.has(a) || !byId.has(b)) continue;
    // The reader refuses a couple that cannot reproduce; writing one would
    // make this "round-tripping" file unimportable.
    const personA = byId.get(a);
    const personB = byId.get(b);
    if (!personA || !personB || !canBePartners(personA.sex, personB.sex)) continue;
    const normalized = coupleKey(a, b);
    if (seen.has(normalized) || implied.has(normalized)) continue;
    seen.add(normalized);
    const sorted = coupleFromKey(normalized);
    if (sorted) linked.push(sorted);
  }
  return {
    schema_version: 1,
    persons: persons.map((person) => {
      // JSON carries the twin link; the PED table below cannot. The file
      // schema writes it as the flat pair, so the nested in-memory link is
      // projected here instead of being spread through as an unknown field.
      const { twin, ...rest } = person;
      const record: PedigreeFilePerson = {
        ...rest,
        mother_id: person.mother_id ?? null,
        father_id: person.father_id ?? null,
      };
      if (twin) {
        record.twin_id = twin.id;
        record.twin_zygosity = twin.zygosity;
      }
      return record;
    }),
    config,
    couples: linked,
  };
}

/**
 * Fields of the solver wire payload (`schema/solver-input.json`) that are not
 * part of the pedigree file format. A file carrying one is a wire payload,
 * not a chart: reading it here would silently discard declared marker
 * evidence, so the import refuses instead.
 */
const WIRE_ONLY_FIELDS = [
  'marker_evidence',
  'target_modes',
  'target_individual_id',
  'target_partner_id',
] as const;

/**
 * A required config probability from a file: absent keeps the default an old
 * file was written against, anything present must be a finite number in
 * [0, 1]. The solver clamps out-of-range numbers when it is handed a payload
 * in memory, but a file is user data worth refusing over — silently changing
 * a penetrance the author wrote would be a different pedigree, not a repaired
 * one.
 */
function configNumber(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(
      `Config field "${field}" must be a finite number between 0 and 1, got ${String(value)}.`,
    );
  }
  return value;
}

/**
 * One person as the schema should judge them: with the reader's documented
 * fallbacks applied.
 *
 * The reader is deliberately lenient about fields an old file may omit (it
 * defaults a label to the id, a phenotype to "not recorded", flags to false,
 * parent/generation fields to null), so validating the raw omission would
 * refuse files the app has always read. Everything the reader does *not*
 * normalise stays as written and is what the schema now catches.
 */
function personSchemaView(person: unknown): unknown {
  if (!person || typeof person !== 'object' || Array.isArray(person)) return person;
  const record = person as Record<string, unknown>;
  const twin = record.twin;
  const twinRecord =
    twin && typeof twin === 'object' && !Array.isArray(twin)
      ? (twin as Record<string, unknown>)
      : null;
  const view: Record<string, unknown> = {
    ...record,
    label: record.label === undefined ? record.id : record.label,
    affected: record.affected === undefined ? null : record.affected,
    obligate_carrier:
      record.obligate_carrier === undefined ? false : record.obligate_carrier,
    deceased: record.deceased === undefined ? false : record.deceased,
    mother_id: record.mother_id ?? null,
    father_id: record.father_id ?? null,
    generation: record.generation ?? null,
    twin_id: record.twin_id ?? twinRecord?.id ?? null,
    twin_zygosity: record.twin_zygosity ?? twinRecord?.zygosity ?? null,
  };
  // The nested pair is the pre-schema spelling the reader still accepts; the
  // schema declares the flat pair above, so validate what it stands for.
  delete view.twin;
  return view;
}

/**
 * The document the schema should judge: what the reader will make of it.
 *
 * Same principle as `personSchemaView`: an absent config means the defaults,
 * an absent probability keeps its default, and the founder inbreeding
 * coefficient is clamped rather than refused, exactly as the reader does.
 */
function pedigreeSchemaView(raw: Record<string, unknown>): Record<string, unknown> {
  const config = raw.config;
  let configView: unknown = config;
  if (config === undefined || config === null) {
    configView = DEFAULT_CONFIG;
  } else if (typeof config === 'object' && !Array.isArray(config)) {
    const record = config as Record<string, unknown>;
    const founder = record.founder_inbreeding;
    configView = {
      ...record,
      penetrance: record.penetrance ?? DEFAULT_CONFIG.penetrance,
      phenocopy_rate: record.phenocopy_rate ?? DEFAULT_CONFIG.phenocopy_rate,
      de_novo_rate: record.de_novo_rate ?? DEFAULT_CONFIG.de_novo_rate,
      allele_freq_q: record.allele_freq_q ?? DEFAULT_CONFIG.allele_freq_q,
      founder_inbreeding:
        typeof founder === 'number' && Number.isFinite(founder)
          ? Math.min(1, Math.max(0, founder))
          : null,
    };
  }
  return {
    ...raw,
    config: configView,
    persons: Array.isArray(raw.persons) ? raw.persons.map(personSchemaView) : raw.persons,
  };
}

/** Problems shown before the rest are counted; one per person would be noise. */
const SCHEMA_PROBLEM_SAMPLE = 5;

function schemaProblemMessage(problems: string[]): string {
  const shown = problems.slice(0, SCHEMA_PROBLEM_SAMPLE);
  const rest = problems.length - shown.length;
  return (
    `This file does not match schema/pedigree.json, the pedigree file format: ${shown.join('; ')}` +
    `${rest > 0 ? `; and ${rest} more problem${rest === 1 ? '' : 's'}` : ''}. ` +
    'Fix the file, or open the chart JSON the app exported.'
  );
}

export function parsePedigreeFile(text: string): PedigreeFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(
      'This file is not valid JSON, so it cannot be read as a pedigree. PED tables are read from a .ped or .txt file.',
    );
  }
  if (!raw || typeof raw !== 'object') throw new Error('The file does not contain a JSON object.');
  const candidate = raw as Partial<PedigreeFile>;
  for (const field of WIRE_ONLY_FIELDS) {
    if (Object.hasOwn(candidate, field)) {
      throw new Error(
        `This file carries "${field}", which belongs to the solver payload (schema/solver-input.json), not the pedigree file format. Open the chart JSON the app exported instead.`,
      );
    }
  }
  if (!Array.isArray(candidate.persons)) throw new Error('Missing "persons" array.');
  const personCount = candidate.persons.length;
  if (candidate.schema_version !== 1) {
    throw new Error(
      `Unsupported schema_version ${String(candidate.schema_version ?? '(missing)')}. This build reads version 1.`,
    );
  }
  // The person cap, as soon as the count is known and before any per-person
  // validation or the cycle walk: the App re-checks with the real file name,
  // but this early throw is what refuses a hostile pick without validating or
  // walking its cast. The parser was never handed the name, so it says
  // "This file".
  const tooMany = personCapRefusal('This file', personCount);
  if (tooMany) throw new Error(tooMany);
  // A file with no people is not a chart. The PED reader refuses an empty
  // table; accepting `persons: []` here would make the two formats disagree
  // about what an empty file means.
  if (personCount === 0) throw new Error('The file holds no people.');
  // The file schema runs before the per-person reader below. Its problems are
  // held until the reader has had its say: the reader names the person and the
  // field ("invalid mother_id"), which is more useful than a generic path, but
  // a document the reader accepts and the schema refuses is still rejected
  // before this function returns. The person cap above runs first, so a
  // hostile cast is refused before it is validated person by person.
  const schemaProblems = validateJsonSchema(
    pedigreeSchemaView(raw as Record<string, unknown>),
    PEDIGREE_SCHEMA,
  );
  const seen = new Set<string>();
  const persons = candidate.persons.map((person, index) => {
    if (!person || typeof person !== 'object') throw new Error(`Person ${index} is not an object.`);
    const p = person as Person;
    if (!p.id || typeof p.id !== 'string') throw new Error(`Person ${index} is missing a string id.`);
    const idProblem = personIdProblem(p.id);
    if (idProblem) {
      throw new Error(
        `Person id "${p.id}" ${idProblem}; such an id cannot survive partner links or a PED table.`,
      );
    }
    if (seen.has(p.id)) throw new Error(`Duplicate id "${p.id}".`);
    seen.add(p.id);
    if (!['Male', 'Female', 'Unknown'].includes(p.sex)) {
      throw new Error(`Person "${p.label || p.id}" has an invalid sex value.`);
    }
    const generationLabel = typeof p.label === 'string' ? p.label : p.id;
    // A parent id is null (no parent) or a non-empty string: `''` and `0` are
    // neither, and coercing them to null would silently reparent a child. An
    // absent field is an old file and stays "no parent".
    const parentId = (value: unknown, field: string): string | null => {
      if (value === undefined || value === null) return null;
      if (typeof value !== 'string' || value === '') {
        throw new Error(
          `Person "${generationLabel}" has an invalid ${field} ${String(value)}; a parent must be null or a non-empty id.`,
        );
      }
      return value;
    };
    // A boolean-or-absent flag is read strictly: `"false"` used to become true
    // by truthiness, which inverts the author's meaning. Absent means false.
    const flag = (value: unknown, field: string): boolean => {
      if (value === undefined) return false;
      if (typeof value !== 'boolean') {
        throw new Error(
          `Person "${generationLabel}" has an invalid ${field} ${String(value)}; it must be true or false.`,
        );
      }
      return value;
    };
    // The phenotype is evidence: a wrong type used to become null ("not
    // recorded") and silently removed it, while every sibling field refuses.
    const affected = (value: unknown): boolean | null => {
      if (value === undefined || value === null) return null;
      if (typeof value !== 'boolean') {
        throw new Error(
          `Person "${generationLabel}" has an invalid affected ${String(value)}; it must be true, false or null.`,
        );
      }
      return value;
    };
    // generation becomes an array index in layout, so it must be a whole row
    // number: absent/null is fine, but a fraction, a negative, or a value past
    // one row per person would freeze or garble the chart. Refuse it here
    // rather than clamp a number the author may have meant literally.
    const rawGeneration = (person as Partial<Person>).generation;
    if (
      rawGeneration !== undefined &&
      rawGeneration !== null &&
      (typeof rawGeneration !== 'number' ||
        !Number.isInteger(rawGeneration) ||
        rawGeneration < 0 ||
        rawGeneration > personCount)
    ) {
      throw new Error(
        `Person "${generationLabel}" has an invalid generation ${String(rawGeneration)}; it must be a whole number between 0 and ${personCount}.`,
      );
    }
    const readTwin = (): { twin: TwinLink } | null => {
      const stored = person as Person & { twin_id?: unknown; twin_zygosity?: unknown };
      const twinId =
        typeof stored.twin?.id === 'string' && stored.twin.id
          ? stored.twin.id
          : typeof stored.twin_id === 'string' && stored.twin_id
            ? stored.twin_id
            : null;
      if (twinId === null) return null;
      const zygosity = stored.twin?.zygosity ?? stored.twin_zygosity;
      return { twin: { id: twinId, zygosity: zygosity === 'MZ' ? 'MZ' : 'DZ' } };
    };
    return {
      id: p.id,
      label: typeof p.label === 'string' ? p.label : p.id,
      sex: p.sex,
      // Keep the tri-state: null is "not recorded", not "unaffected".
      affected: affected(p.affected),
      obligate_carrier: flag(p.obligate_carrier, 'obligate_carrier'),
      deceased: flag(p.deceased, 'deceased'),
      mother_id: parentId(p.mother_id, 'mother_id'),
      father_id: parentId(p.father_id, 'father_id'),
      generation: rawGeneration ?? null,
      // The nested link, or the flat pair older files wrote. A recorded id
      // with no zygosity reads as DZ, which is how the solver treated it; a
      // zygosity with no id names no pair.
      ...(readTwin() ?? {}),
    };
  });
  const byId = new Map(persons.map((p) => [p.id, p]));
  const structure = structureProblem(persons);
  if (structure) throw new Error(structure);

  // Absent or null is "no couples" (the schema allows null); anything else
  // present must be an array. A string such as "a|b" used to read as no
  // couples at all, while a malformed element inside an array was refused:
  // the two spellings of the same mistake disagreed.
  if (
    candidate.couples !== undefined &&
    candidate.couples !== null &&
    !Array.isArray(candidate.couples)
  ) {
    throw new Error('The "couples" field must be an array of partner pairs.');
  }
  const rawCouples = candidate.couples ?? [];
  const coupleSeen = new Set<string>();
  const couples: CouplePair[] = [];
  rawCouples.forEach((pair, index) => {
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw new Error(`Couple ${index} must be a pair of person ids.`);
    }
    const [a, b] = pair;
    if (typeof a !== 'string' || typeof b !== 'string' || !seen.has(a) || !seen.has(b)) {
      throw new Error(`Couple ${index} references a missing person.`);
    }
    if (a === b) throw new Error(`Couple ${index} links a person to themselves.`);
    const personA = byId.get(a);
    const personB = byId.get(b);
    if (personA && personB && !canBePartners(personA.sex, personB.sex)) {
      throw new Error(
        `Couple ${index} links ${personA.label} and ${personB.label}, who are both ${
          personA.sex === 'Male' ? 'male' : 'female'
        } and cannot reproduce.`,
      );
    }
    const key = coupleKey(a, b);
    if (coupleSeen.has(key)) return;
    coupleSeen.add(key);
    // The pair as read, never round-tripped through the key: a `|` in an id
    // would split it into a different couple (the import above rejects those
    // ids, and old files still deserve exact pairs).
    couples.push(a < b ? [a, b] : [b, a]);
  });

  // A couple that shares a child is a couple even without an explicit line,
  // and the PED reader stores exactly that. Deriving the same union here keeps
  // `state.couples` and the imported-chart fingerprint identical for the same
  // pedigree whichever format it arrived in. Explicit lines come first, so a
  // file's own order is preserved.
  for (const person of persons) {
    if (!person.mother_id || !person.father_id) continue;
    const key = coupleKey(person.mother_id, person.father_id);
    if (coupleSeen.has(key)) continue;
    coupleSeen.add(key);
    couples.push(
      person.mother_id < person.father_id
        ? [person.mother_id, person.father_id]
        : [person.father_id, person.mother_id],
    );
  }

  const config = candidate.config;
  // Absent or null keeps the defaults an old file was written against; a
  // present config must be an object. A string or array used to read as all
  // defaults, so a typo'd file imported as a different pedigree silently.
  if (
    config !== undefined &&
    config !== null &&
    (typeof config !== 'object' || Array.isArray(config))
  ) {
    throw new Error('The "config" field must be an object of solver settings.');
  }
  if (schemaProblems.length > 0) throw new Error(schemaProblemMessage(schemaProblems));
  const founderInbreeding = config?.founder_inbreeding;
  return {
    schema_version: 1,
    persons,
    config: {
      penetrance: configNumber(config?.penetrance, 'penetrance', 1),
      phenocopy_rate: configNumber(config?.phenocopy_rate, 'phenocopy_rate', 0),
      de_novo_rate: configNumber(config?.de_novo_rate, 'de_novo_rate', 0),
      allele_freq_q: configNumber(config?.allele_freq_q, 'allele_freq_q', 0.01),
      // Optional: an old file without the field, or null, is off. A number is
      // kept in [0, 1]; anything else is off rather than rejecting the import.
      founder_inbreeding:
        typeof founderInbreeding === 'number' && Number.isFinite(founderInbreeding)
          ? Math.min(1, Math.max(0, founderInbreeding))
          : null,
    },
    couples,
  };
}
