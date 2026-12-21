/**
 * The curated marker catalogue.
 *
 * Clinical significance, mode of inheritance and the diseases a marker is
 * linked to come from public NCBI and Orphanet sources, curated offline by
 * `scripts/curate-markers.py`:
 *
 *   - ClinVar  (variant_summary)  clinical significance, review status, coords
 *   - MedGen   (MGREL, NAMES)     disease names, gene-to-disease mapping
 *   - ORDO     (via EBI OLS4)     mode of inheritance per disease
 *
 * The catalogue is a reading aid, not a diagnosis. A marker listed here is
 * known to be associated with a disease; it says nothing about whether any
 * person in this pedigree carries it, and nothing about what should be done.
 *
 * ponytail: two files, loaded at different times. The gene table is small and
 * answers "what kind of disease is this gene for?", which the pedigree screen
 * wants. The marker table is large and answers "what does the catalogue say
 * about this rsID?", which only a user who opens a marker asks. A live NCBI
 * lookup would put a rate limit between the user and the answer.
 */
import type { InheritanceMode } from '../types/genetics';
import { MARKER_SHARD_RANGES, markerShardLoaders } from './curated-marker-shards';
import { at } from '../utils/at';

export interface CuratedCoordinates {
  assembly: 'GRCh37' | 'GRCh38';
  chromosome: string;
  position: number;
  ref: string;
  alt: string;
}

export interface CuratedDisease {
  omim: string;
  cui: string;
  name: string;
  inheritance: InheritanceMode[];
}

/** One gene's standing in the catalogue. */
export interface CuratedGene {
  gene: string;
  /** Every mode any of this gene's diseases carries. */
  inheritance: InheritanceMode[];
  diseases: CuratedDisease[];
  /** rsIDs the catalogue holds for this gene. */
  markers: string[];
}

/** One marker, with everything ClinVar and MedGen say about it. */
export interface CuratedMarker {
  rs: string;
  /** ClinVar's variant type: SNV, Deletion, Duplication, … */
  type: string;
  significance: string;
  /** ClinVar's review status, e.g. "practice guideline". */
  reviewStatus: string;
  submitters: number | null;
  /** The conditions ClinVar names for this allele. */
  phenotypes: string[];
  /** The modes of inheritance the linked diseases carry. */
  inheritance: InheritanceMode[];
  diseases: { omim: string; name: string; inheritance: InheritanceMode[] }[];
  coordinates: CuratedCoordinates;
}

interface GeneFile {
  schema: number;
  generated: string;
  sources: string[];
  genes: CuratedGene[];
}

interface MarkerFile {
  schema: number;
  generated: string;
  markers: Record<string, CuratedMarker>;
}

/** How a mode of inheritance is written on screen. */
export const INHERITANCE_LABEL: Record<InheritanceMode, string> = {
  AutosomalDominant: 'Autosomal dominant',
  AutosomalRecessive: 'Autosomal recessive',
  XLinkedDominant: 'X-linked dominant',
  XLinkedRecessive: 'X-linked recessive',
  YLinked: 'Y-linked',
  Mitochondrial: 'Mitochondrial',
};

/** How a ClinVar significance is written on screen. */
export function significanceLabel(significance: string): string {
  switch (significance) {
    case 'Pathogenic':
      return 'Pathogenic';
    case 'Likely pathogenic':
      return 'Likely pathogenic';
    case 'Pathogenic/Likely pathogenic':
      return 'Pathogenic / likely pathogenic';
    case 'Likely benign':
      return 'Likely benign';
    case 'Benign':
      return 'Benign';
    case 'Uncertain significance':
      return 'Uncertain significance';
    default:
      return significance;
  }
}

/**
 * The gene half of the catalogue, keyed for lookup.
 *
 * This is the half that loads eagerly: the pedigree screen wants to know
 * which modes of inheritance a family could plausibly be under, and that
 * question is answered from genes.
 */
export class GeneCatalogue {
  readonly generated: string;
  readonly sources: string[];
  private readonly byGene = new Map<string, CuratedGene>();

  constructor(file: GeneFile) {
    this.generated = file.generated;
    this.sources = file.sources;
    for (const gene of file.genes) {
      // ClinVar writes -1 for "no rsID". The curator now drops it, but the
      // shipped catalogue predates that fix, and a sentinel listed as a real
      // marker would be counted and shown as one.
      const markers = gene.markers.filter((rs) => /^\d+$/.test(rs) && Number(rs) > 0);
      this.byGene.set(gene.gene, { ...gene, markers });
    }
  }

  /** Every gene in the catalogue. */
  listGenes(): CuratedGene[] {
    return [...this.byGene.values()];
  }

  /** What the catalogue says about one gene, or null. */
  gene(symbol: string): CuratedGene | null {
    return this.byGene.get(symbol) ?? null;
  }

  /**
   * Genes whose diseases carry this mode of inheritance.
   *
   * Used to suggest which models a chart should be run under: a family with
   * CFTR calls has a reason to look at autosomal recessive.
   */
  genesForMode(mode: InheritanceMode): CuratedGene[] {
    return this.listGenes().filter((gene) => gene.inheritance.includes(mode));
  }

  /** Every mode any gene in the catalogue carries. */
  modesInUse(): InheritanceMode[] {
    const modes = new Set<InheritanceMode>();
    for (const gene of this.byGene.values()) {
      for (const mode of gene.inheritance) modes.add(mode);
    }
    return [...modes];
  }

  /**
   * The genes the dataset actually touches.
   *
   * A catalogue of four thousand genes is noise; the dozen in this family's
   * data is the point.
   */
  genesInUse(genes: Iterable<string>): CuratedGene[] {
    const found: CuratedGene[] = [];
    for (const symbol of genes) {
      const gene = this.byGene.get(symbol);
      if (gene) found.push(gene);
    }
    return found.sort((a, b) => a.gene.localeCompare(b.gene));
  }
}

let geneCatalogue: GeneCatalogue | null = null;
const markerShards = new Map<string, Promise<MarkerFile | null>>();

/**
 * The gene half of the catalogue, loaded once.
 *
 * The import is dynamic so the JSON is a separate chunk: a pedigree chart
 * works from phenotypes alone and must not wait for a database it may never
 * use.
 */
export async function loadGeneCatalogue(): Promise<GeneCatalogue> {
  if (geneCatalogue) return geneCatalogue;
  const data = await import('./curated-genes.json');
  geneCatalogue = new GeneCatalogue(data.default as unknown as GeneFile);
  return geneCatalogue;
}

/** The gene catalogue if it has been loaded, else null. Never triggers a load. */
export function loadedGeneCatalogue(): GeneCatalogue | null {
  return geneCatalogue;
}

/** One lookup's outcome: failed distinguishes a read error from a missing entry. */
export interface CuratedMarkerLookup {
  ok: boolean;
  marker: CuratedMarker | null;
}

/** The bare numeric key for an rsID, or null when the input is not an rsID. */
function markerKey(rs: string): string | null {
  const text = rs.trim();
  for (const candidate of [text, text.replace(/^rs/i, '')]) {
    if (/^\d+$/.test(candidate)) {
      // Shards are keyed by the bare canonical number: `rs0661` and `661` are
      // the same variant, and a verbatim `0661` lookup would miss it. Strip
      // the zeros as text rather than via Number, which would round an
      // over-long id.
      return candidate.replace(/^0+(?=\d)/, '');
    }
  }
  return null;
}

function shardFor(key: number): number | null {
  let low = 0;
  let high = MARKER_SHARD_RANGES.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const [first, last] = at(MARKER_SHARD_RANGES, mid);
    if (key < first) high = mid - 1;
    else if (key > last) low = mid + 1;
    else return mid;
  }
  return null;
}

async function loadMarkerShard(index: number): Promise<MarkerFile | null> {
  const name = String(index).padStart(2, '0');
  let load = markerShards.get(name);
  if (!load) {
    const loader = markerShardLoaders[name];
    if (!loader) return null;
    load = loader()
      .then((data) => data.default as unknown as MarkerFile)
      .catch(() => {
        // One transient chunk failure must not disable the shard for the whole
        // session: clear the cached promise so the next lookup retries.
        markerShards.delete(name);
        return null;
      });
    markerShards.set(name, load);
  }
  return load;
}

/**
 * What the catalogue says about one rsID, loading only its range shard.
 *
 * `ok: false` means the shard could not be fetched — a failed lookup, not a
 * missing association. Non-numeric inputs and keys outside every range are a
 * valid "no entry".
 */
export async function lookupCuratedMarker(rs: string): Promise<CuratedMarkerLookup> {
  const key = markerKey(rs);
  if (!key) return { ok: true, marker: null };
  const index = shardFor(Number(key));
  if (index === null) return { ok: true, marker: null };
  const name = String(index).padStart(2, '0');
  if (!markerShardLoaders[name]) return { ok: true, marker: null };
  const shard = await loadMarkerShard(index);
  if (!shard) return { ok: false, marker: null };
  return {
    ok: true,
    marker: Object.hasOwn(shard.markers, key) ? (shard.markers[key] ?? null) : null,
  };
}
