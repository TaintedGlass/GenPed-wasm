/**
 * One-click loading of the bundled demonstration dataset.
 *
 * The sample goes through the same parser, validation and sample-mapping code
 * as a user's own file; nothing here bypasses a check. Samples are mapped to
 * the active chart's people using the same hint-then-first-person fallback the
 * import wizard uses, and the first marker is returned so the caller can
 * declare it as demo evidence in the Inheritance workspace.
 */
import { parseGenomicFile, suggestSampleMap } from './import';
import { withSampleMapping } from './sampleMap';
import type { GenomicsApi } from './useGenomics';

export interface BundledDemoResult {
  ok: boolean;
  message: string;
  /** The first marker id in the imported demo, for one-click evidence. */
  markerId?: string;
}

export async function loadBundledDemo(api: GenomicsApi): Promise<BundledDemoResult> {
  if (api.persons.length === 0) {
    return {
      ok: false,
      message: 'Add at least one person to the chart before loading the bundled demo, so samples have someone to map to.',
    };
  }
  try {
    const response = await fetch(`${import.meta.env.BASE_URL}demo/genomics-sample.csv`);
    if (!response.ok) {
      return { ok: false, message: `The bundled sample could not be read (${response.status}).` };
    }
    const text = await response.text();
    const outcome = parseGenomicFile(text);
    if (!outcome.ok) return { ok: false, message: outcome.error };
    const parsed = outcome.result;

    let sampleMap = suggestSampleMap(parsed.samples, api.persons);
    const taken = new Set(Object.values(sampleMap));
    let next = 0;
    for (const sample of parsed.samples) {
      if (sampleMap[sample]) continue;
      while (next < api.persons.length && taken.has(api.persons[next]?.id ?? '')) next += 1;
      const person = api.persons[next];
      if (!person) break;
      sampleMap = withSampleMapping(sampleMap, sample, person.id);
      taken.add(person.id);
    }
    if (Object.keys(sampleMap).length === 0) {
      return { ok: false, message: 'No demo sample could be mapped to a person on this chart.' };
    }

    const begin = api.beginParsedImport(parsed, 'genomics-sample.csv');
    if (!begin.ok) return { ok: false, message: begin.message };
    const report = await api.commitImport(sampleMap);
    if (!report.ok) return { ok: false, message: report.message };
    return {
      ok: true,
      message: report.message,
      markerId: parsed.markers[0]?.id,
    };
  } catch (cause) {
    return {
      ok: false,
      message: cause instanceof Error ? cause.message : 'The bundled sample could not be read.',
    };
  }
}
