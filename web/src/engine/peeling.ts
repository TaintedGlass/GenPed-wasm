/**
 * Peeling engine: exact inference without enumerating assignments.
 *
 * The old solver walked every complete genotype assignment (`g^n`) and summed
 * the weights it reached. This module replaces that search with factor-graph
 * peeling:
 *
 *   · one base factor per person  — founder prior, or transmission given parents
 *   · one phenotype factor per person — penetrance / phenocopy / obligate carrier
 *   · multiply and sum out people in a good order (Elston–Stewart)
 *
 * Genotype *states* are small integer indices, held in `Int32Array`; the
 * probability tables they index are `Float64Array`. That is the representation
 * the 50+ person path needs, and it is the same maths for every inheritance
 * mode.
 *
 * The fast path is the general form of peeling: the min-size elimination
 * order, replayed symbolically, gives a clique tree. One collect and one
 * distribute sweep over it produce every person's marginal and the couple
 * joint at once. A factor forest is the case where the cliques are tiny; a
 * couple with two or more children (whose transmission factors close a
 * sibling 4-cycle) only makes them slightly larger, and a consanguinity loop
 * peels exactly through the same tree because variable elimination is exact
 * for it.
 */

import type { Person, Sex } from '../types/genetics';
import { at } from '../utils/at';

/** One genotype space: an index → genotype-label table for a person. */
export interface PeelModel {
  /** The genotype space for a person, in a stable order. Its entries are the state labels. */
  stateSpace: (sex: Sex) => string[];
  /**
   * Founder prior, or P(child | parents), already including the unknown-sex
   * half prior. `hasParent` is false when neither parent is in the pedigree.
   */
  baseWeight: (
    sex: Sex,
    genotype: string,
    motherGenotype: string | null,
    fatherGenotype: string | null,
    hasParent: boolean,
  ) => number;
  /** Phenotype likelihood for one genotype, including obligate-carrier. */
  phenotypeWeight: (person: Person, genotype: string) => number;
  /**
   * Observed-genotype likelihood for one genotype. Absent means "no assays",
   * which is what every model returned before markers existed, so the numbers
   * are unchanged unless a caller supplies evidence.
   */
  genotypeWeight?: (person: Person, genotype: string) => number;
  /**
   * Natural log of `genotypeWeight`, used by the underflow fallback. Supplied
   * when the evidence product itself can underflow: taking the log of an
   * already-zero product would not help.
   */
  logGenotypeWeight?: (person: Person, genotype: string) => number;
}

export interface PeelOptions {
  /** People whose phenotype is left unconstrained. */
  ignorePhenotypes?: Set<string>;
  /** Person ids whose marginal genotype distribution is accumulated. */
  accumulate?: string[];
  /**
   * Person ids whose joint distribution is accumulated, in order. Exactly two
   * ids are read; any other length is ignored.
   */
  accumulateJoint?: string[];
  /**
   * Only the likelihood is wanted.
   *
   * Skips the marginal and joint queries and the exact support count, which
   * are the expensive extras of a peel. A caller that reads only `z`/`logZ`
   * (a feasibility check, a leave-one-out score) does not use them, so the
   * returned `marginals` and `joint` are empty and `validAssignments` is zero.
   */
  likelihoodOnly?: boolean;
  /**
   * Skip only the exact support count.
   *
   * The caller reads the likelihood and selected marginals but not
   * `validAssignments`, so the second elimination over the support table is
   * wasted work; `validAssignments` is zero.
   */
  skipCounts?: boolean;
  /**
   * Largest intermediate factor table allowed, in entries. Defaults to 8M.
   * A table above it is refused before allocation, and the result is marked
   * `truncated` and `tooComplex` with a reason.
   */
  maxFactorEntries?: number;
  /**
   * Pairs of person indices that must hold the same genotype, as monozygotic
   * twins do. For each pair one member's base factor (founder prior or
   * transmission) is skipped, because the equality factor fixes it; both
   * phenotype/evidence factors stay, and one 0/1 equality factor is added over
   * the pair. The equality compares genotype *labels*, so an unknown-sex twin
   * with a larger space can still equal a known-sex co-twin. When exactly one
   * member's sex is unknown, that member's base factor is the skipped one: the
   * shared zygote's sex is fixed by the known co-twin, and keeping the half
   * prior would make the answer depend on person order.
   */
  sameGenotypePairs?: Array<[number, number]>;
}

export interface PeelResult {
  /**
   * The marginal likelihood. It is `exp(logZ)`, so it underflows to zero on
   * data extreme enough to need the log-space fallback: read `logZ` for
   * feasibility and model comparison.
   */
  z: number;
  /** The marginal likelihood as a natural log; -Infinity when impossible. */
  logZ: number;
  /**
   * True when `z` underflowed and the fallback ran. The marginals and joint are
   * then already normalised probabilities, not unnormalised weights.
   *
   * A single bucket whose linear query lost entries is redone in log space and
   * rescaled by `z`, so when this is false every bucket is still an
   * unnormalised weight that sums to the same `z` the readers divide by.
   */
  marginalsNormalized: boolean;
  validAssignments: number;
  truncated: boolean;
  /** True when a factor table above the memory cap was refused. */
  tooComplex?: boolean;
  /** Why the answer is partial, when it is. */
  truncationReason?: string;
  /**
   * Keyed by the genotype labels of the two accumulate ids joined with "|",
   * the first id's genotype first (the keys the couple risk reads).
   */
  joint: Map<string, number>;
  /** Marginal genotype weight per person id. */
  marginals: Map<string, Map<string, number>>;
}

interface Factor {
  /** Person indices, ascending and unique. */
  scope: number[];
  table: Float64Array;
}

/**
 * Set when a linear table lost entries: a product underflowed to zero with
 * every input positive, or an entry overflowed to Infinity or NaN.
 *
 * The final z can still look ordinary after such a loss, so the caller reruns
 * the graph in log space whenever this is set, instead of trusting z alone.
 */
interface NumericIssues {
  degraded: boolean;
}

/**
 * The default largest intermediate factor table, in entries.
 *
 * This is a memory cap, not a reporting threshold: the size of the next table
 * is computed first, and a table above the cap is refused instead of being
 * allocated. A refused solve returns a structured too-complex result
 * (`truncated` plus a reason) rather than exhausting the worker's memory.
 * `PeelOptions.maxFactorEntries` overrides it.
 */
const MAX_FACTOR_ENTRIES = 8_000_000;

/**
 * A factor table that would have been allocated above the memory cap.
 *
 * Thrown from the allocation helpers and caught at the top of `peel`, where a
 * partial result is assembled: aborting in the middle of a bucket elimination
 * is the only way to guarantee the allocation never happens.
 */
export class FactorTooLargeError extends Error {
  constructor(
    readonly entries: number,
    readonly limit: number,
  ) {
    super(`A factor table of ${entries} entries exceeds the ${limit}-entry cap.`);
    this.name = 'FactorTooLargeError';
  }
}

function factorTooLargeReason(entries: number, limit: number): string {
  return `The exact answer needs a factor table of ${entries.toLocaleString('en-US')} entries, above the ${limit.toLocaleString('en-US')}-entry memory cap.`;
}

function sizeOf(scope: number[], card: number[]): number {
  // Saturate instead of wrapping: an overflowing product means the factor is
  // impossibly large, and a wrapped small value would allocate a short table
  // that the state indexing then reads out of bounds.
  let size = 1;
  for (const v of scope) {
    const next = size * (card[v] ?? 1);
    if (!Number.isSafeInteger(next)) return Number.MAX_SAFE_INTEGER;
    size = next;
  }
  return size;
}

function stridesOf(scope: number[], card: number[]): number[] {
  const strides = new Array<number>(scope.length);
  let stride = 1;
  for (let k = scope.length - 1; k >= 0; k -= 1) {
    strides[k] = stride;
    stride *= card[at(scope, k)] ?? 1;
  }
  return strides;
}

/**
 * Build one base/phenotype/equality factor.
 *
 * No memory cap applies here: these scopes are bounded by the pedigree
 * structure (a person plus their two parents, or an MZ pair), so the table is
 * tiny. The cap guards the elimination's intermediate products, exactly as the
 * Rust engine does, where the base factors are built without a limit check.
 */
function buildFactor(
  scope: number[],
  card: number[],
  personCount: number,
  fill: (states: Int32Array) => number,
): Factor {
  const sorted = [...new Set(scope)].sort((a, b) => a - b);
  const size = sizeOf(sorted, card);
  const table = new Float64Array(size);
  const strides = stridesOf(sorted, card);
  const states = new Int32Array(personCount);
  for (let index = 0; index < table.length; index += 1) {
    let rest = index;
    for (let k = 0; k < sorted.length; k += 1) {
      const stride = at(strides, k);
      const value = Math.floor(rest / stride);
      states[at(sorted, k)] = value;
      rest -= value * stride;
    }
    table[index] = fill(states);
  }
  return { scope: sorted, table };
}

function multiplyMany(
  factors: Factor[],
  card: number[],
  personCount: number,
  limit: number,
  issues?: NumericIssues,
): Factor {
  if (factors.length === 0) return { scope: [], table: Float64Array.of(1) };
  if (factors.length === 1) return at(factors, 0);

  const union = new Set<number>();
  for (const factor of factors) for (const v of factor.scope) union.add(v);
  const scope = [...union].sort((a, b) => a - b);
  const size = sizeOf(scope, card);
  if (size > limit) throw new FactorTooLargeError(size, limit);
  const table = new Float64Array(size);
  const strides = stridesOf(scope, card);
  const localStrides = factors.map((factor) => stridesOf(factor.scope, card));
  const states = new Int32Array(personCount);

  for (let index = 0; index < table.length; index += 1) {
    let rest = index;
    for (let k = 0; k < scope.length; k += 1) {
      const stride = at(strides, k);
      const value = Math.floor(rest / stride);
      states[at(scope, k)] = value;
      rest -= value * stride;
    }
    let product = 1;
    for (let f = 0; f < factors.length; f += 1) {
      const factor = at(factors, f);
      const factorStrides = at(localStrides, f);
      let local = 0;
      for (let k = 0; k < factor.scope.length; k += 1) {
        local += at(states, at(factor.scope, k)) * at(factorStrides, k);
      }
      const value = at(factor.table, local);
      product *= value;
      if (!Number.isFinite(product)) {
        // Infinity or NaN poisons every belief and joint entry built from it.
        if (issues) issues.degraded = true;
        break;
      }
      if (product === 0) {
        // A genuine zero is a genuine zero, but a positive product that became
        // zero underflowed: the terms it dropped are gone for good.
        if (value > 0 && issues) issues.degraded = true;
        break;
      }
    }
    table[index] = product;
  }
  return { scope, table };
}

function sumOut(
  factor: Factor,
  variable: number,
  card: number[],
  personCount: number,
  issues?: NumericIssues,
): Factor {
  const scope = factor.scope.filter((v) => v !== variable);
  const table = new Float64Array(sizeOf(scope, card));
  const strides = stridesOf(scope, card);
  const localStrides = stridesOf(factor.scope, card);
  const states = new Int32Array(personCount);

  for (let index = 0; index < table.length; index += 1) {
    let rest = index;
    for (let k = 0; k < scope.length; k += 1) {
      const stride = at(strides, k);
      const value = Math.floor(rest / stride);
      states[at(scope, k)] = value;
      rest -= value * stride;
    }
    let sum = 0;
    for (let s = 0; s < at(card, variable); s += 1) {
      states[variable] = s;
      let local = 0;
      for (let k = 0; k < factor.scope.length; k += 1) {
        local += at(states, at(factor.scope, k)) * at(localStrides, k);
      }
      sum += at(factor.table, local);
    }
    if (!Number.isFinite(sum) && issues) issues.degraded = true;
    table[index] = sum;
  }
  return { scope, table };
}

interface EliminationResult {
  factor: Factor;
  truncated: boolean;
}

/* ------------------------------------------------------------------ */
/* Log-space fallback                                                  */
/* ------------------------------------------------------------------ */

/**
 * The linear tables above underflow on extreme data: 1100 markers at error
 * 0.5 multiply to 0.5^1100, which is below the smallest double, so a possible
 * model reads as `z = 0` and is reported RuledOut. When that happens the same
 * factor graph is eliminated again with every table holding natural logs
 * (impossible states are -Infinity), products become sums and sums become
 * log-sum-exp. The fallback only runs when the linear answer is zero, so every
 * ordinary solve keeps the exact numbers the fixtures pin.
 */
const NEG_INF = Number.NEGATIVE_INFINITY;

/** Like buildFactor, but `fill` returns a natural log (or -Infinity). */
function buildLogFactor(
  scope: number[],
  card: number[],
  personCount: number,
  fill: (states: Int32Array) => number,
): Factor {
  const sorted = [...new Set(scope)].sort((a, b) => a - b);
  const size = sizeOf(sorted, card);
  const table = new Float64Array(size);
  const strides = stridesOf(sorted, card);
  const states = new Int32Array(personCount);
  for (let index = 0; index < table.length; index += 1) {
    let rest = index;
    for (let k = 0; k < sorted.length; k += 1) {
      const stride = at(strides, k);
      const value = Math.floor(rest / stride);
      states[at(sorted, k)] = value;
      rest -= value * stride;
    }
    table[index] = fill(states);
  }
  return { scope: sorted, table };
}

function multiplyManyLog(
  factors: Factor[],
  card: number[],
  personCount: number,
  limit: number,
): Factor {
  if (factors.length === 0) return { scope: [], table: Float64Array.of(0) };
  if (factors.length === 1) return at(factors, 0);

  const union = new Set<number>();
  for (const factor of factors) for (const v of factor.scope) union.add(v);
  const scope = [...union].sort((a, b) => a - b);
  const size = sizeOf(scope, card);
  if (size > limit) throw new FactorTooLargeError(size, limit);
  const table = new Float64Array(size);
  const strides = stridesOf(scope, card);
  const localStrides = factors.map((factor) => stridesOf(factor.scope, card));
  const states = new Int32Array(personCount);

  for (let index = 0; index < table.length; index += 1) {
    let rest = index;
    for (let k = 0; k < scope.length; k += 1) {
      const stride = at(strides, k);
      const value = Math.floor(rest / stride);
      states[at(scope, k)] = value;
      rest -= value * stride;
    }
    let product = 0; // log(1)
    for (let f = 0; f < factors.length; f += 1) {
      const factor = at(factors, f);
      const factorStrides = at(localStrides, f);
      let local = 0;
      for (let k = 0; k < factor.scope.length; k += 1) {
        local += at(states, at(factor.scope, k)) * at(factorStrides, k);
      }
      product += at(factor.table, local);
      if (product === NEG_INF) break;
    }
    table[index] = product;
  }
  return { scope, table };
}

function sumOutLog(factor: Factor, variable: number, card: number[], personCount: number): Factor {
  const scope = factor.scope.filter((v) => v !== variable);
  const table = new Float64Array(sizeOf(scope, card));
  const strides = stridesOf(scope, card);
  const localStrides = stridesOf(factor.scope, card);
  const states = new Int32Array(personCount);

  for (let index = 0; index < table.length; index += 1) {
    let rest = index;
    for (let k = 0; k < scope.length; k += 1) {
      const stride = at(strides, k);
      const value = Math.floor(rest / stride);
      states[at(scope, k)] = value;
      rest -= value * stride;
    }
    // log-sum-exp over the eliminated variable: max first, then the sum.
    let max = NEG_INF;
    for (let s = 0; s < at(card, variable); s += 1) {
      states[variable] = s;
      let local = 0;
      for (let k = 0; k < factor.scope.length; k += 1) {
        local += at(states, at(factor.scope, k)) * at(localStrides, k);
      }
      const value = at(factor.table, local);
      if (value > max) max = value;
    }
    if (max === NEG_INF) {
      table[index] = NEG_INF;
      continue;
    }
    let sum = 0;
    for (let s = 0; s < at(card, variable); s += 1) {
      states[variable] = s;
      let local = 0;
      for (let k = 0; k < factor.scope.length; k += 1) {
        local += at(states, at(factor.scope, k)) * at(localStrides, k);
      }
      const value = at(factor.table, local);
      if (value !== NEG_INF) sum += Math.exp(value - max);
    }
    table[index] = max + Math.log(sum);
  }
  return { scope, table };
}

function eliminateLog(
  factors: Factor[],
  keep: Set<number>,
  card: number[],
  personCount: number,
  limit: number,
): EliminationResult {
  let pool = factors.slice();

  for (;;) {
    const candidates = new Set<number>();
    for (const factor of pool) {
      for (const v of factor.scope) {
        if (!keep.has(v)) candidates.add(v);
      }
    }
    if (candidates.size === 0) break;

    let best = -1;
    let bestSize = Infinity;
    for (const v of candidates) {
      const union = new Set<number>();
      for (const factor of pool) {
        if (!factor.scope.includes(v)) continue;
        for (const x of factor.scope) union.add(x);
      }
      const size = sizeOf([...union], card);
      if (size < bestSize) {
        bestSize = size;
        best = v;
      }
    }

    const involved = pool.filter((factor) => factor.scope.includes(best));
    const merged = multiplyManyLog(involved, card, personCount, limit);
    const reduced = sumOutLog(merged, best, card, personCount);
    pool = pool.filter((factor) => !involved.includes(factor));
    pool.push(reduced);
  }

  // The cap is enforced by the allocation helpers above: a refused table
  // throws instead of being kept, so there is no partial elimination to report
  // here. Matches the Rust engine, whose eliminate is always untruncated.
  return { factor: multiplyManyLog(pool, card, personCount, limit), truncated: false };
}

/** The support of a log factor as a linear 0/1 factor, for the exact count. */
function toSupportFactor(factor: Factor): Factor {
  const table = new Float64Array(factor.table.length);
  for (const [i, value] of factor.table.entries()) table[i] = value === NEG_INF ? 0 : 1;
  return { scope: factor.scope, table };
}

/**
 * Sum out every variable outside `keep`, leaving a factor over `keep`.
 *
 * The next variable is the one whose elimination creates the smallest
 * intermediate table (minimum-degree on the factor graph). Keeping the query
 * variables out of the order is what turns one elimination into a marginal.
 */
function eliminate(
  factors: Factor[],
  keep: Set<number>,
  card: number[],
  personCount: number,
  limit: number,
  issues?: NumericIssues,
): EliminationResult {
  let pool = factors.slice();

  for (;;) {
    const candidates = new Set<number>();
    for (const factor of pool) {
      for (const v of factor.scope) {
        if (!keep.has(v)) candidates.add(v);
      }
    }
    if (candidates.size === 0) break;

    let best = -1;
    let bestSize = Infinity;
    for (const v of candidates) {
      const union = new Set<number>();
      for (const factor of pool) {
        if (!factor.scope.includes(v)) continue;
        for (const x of factor.scope) union.add(x);
      }
      const size = sizeOf([...union], card);
      if (size < bestSize) {
        bestSize = size;
        best = v;
      }
    }

    const involved = pool.filter((factor) => factor.scope.includes(best));
    const merged = multiplyMany(involved, card, personCount, limit, issues);
    const reduced = sumOut(merged, best, card, personCount, issues);
    pool = pool.filter((factor) => !involved.includes(factor));
    pool.push(reduced);
  }

  // See eliminateLog: a refused table throws, so a returned elimination is
  // never truncated. Matches the Rust engine.
  return {
    factor: multiplyMany(pool, card, personCount, limit, issues),
    truncated: false,
  };
}

/** Parents that are actually present in the pedigree. */
function presentParent(
  id: string | null | undefined,
  index: Map<string, number>,
): number {
  if (!id) return -1;
  return index.get(id) ?? -1;
}

/** Kahn's algorithm: false when the parent links contain a cycle. */
function isAcyclic(persons: Person[]): boolean {
  const index = new Map(persons.map((p, i) => [p.id, i]));
  const indegree = new Array<number>(persons.length).fill(0);
  const children: number[][] = persons.map(() => []);
  for (let i = 0; i < persons.length; i += 1) {
    const person = at(persons, i);
    for (const parentId of [person.mother_id, person.father_id]) {
      const parent = presentParent(parentId, index);
      if (parent >= 0) {
        indegree[i] = at(indegree, i) + 1;
        at(children, parent).push(i);
      }
    }
  }
  const queue = indegree.map((d, i) => (d === 0 ? i : -1)).filter((i) => i >= 0);
  let visited = 0;
  // A head index instead of shift(): dequeuing by shift is O(n) per element.
  for (let head = 0; head < queue.length; head += 1) {
    const node = at(queue, head);
    visited += 1;
    for (const child of at(children, node)) {
      indegree[child] = at(indegree, child) - 1;
      if (at(indegree, child) === 0) queue.push(child);
    }
  }
  return visited === persons.length;
}

function toCountFactor(factor: Factor): Factor {
  const table = new Float64Array(factor.table.length);
  for (const [i, value] of factor.table.entries()) table[i] = value > 0 ? 1 : 0;
  return { scope: factor.scope, table };
}

/**
 * A clique of the junction tree: one elimination step.
 *
 * `vars` is the union scope of the factors merged when the step's variable was
 * eliminated; `separator` is that scope without the variable, the message this
 * clique sends to its parent.
 */
interface Clique {
  vars: number[];
  separator: number[];
  parent: number;
  children: number[];
}

/**
 * The clique tree of the min-size elimination order.
 *
 * Exported with `calibrateCliqueTree` for the peeling tests, which assert that
 * a nuclear family with siblings (a couple with two or more children closes a
 * 4-cycle in the raw factor graph) takes the two-pass path; the engine itself
 * calls both from `peel`.
 */
export interface CliqueTree {
  cliques: Clique[];
  /** The clique that eliminated each person. */
  position: number[];
  /** The component id of every clique. */
  componentOf: number[];
  /** The number of connected components. */
  components: number;
}

/**
 * Build the clique tree by replaying the bucket elimination's min-size order
 * on scopes only.
 *
 * Candidate discovery (pool order, then scope order) and the strict-less
 * tie-break are the same as `eliminate`'s, but adjacency lists make a
 * candidate's merge scope cost its degree instead of a pool rescan.
 */
export function buildCliqueTree(factors: Factor[], card: number[], personCount: number): CliqueTree {
  const pool: Array<number[] | null> = factors.map((factor) => [...factor.scope]);
  const varFactors: number[][] = Array.from({ length: personCount }, () => []);
  pool.forEach((scope, f) => {
    if (!scope) return;
    for (const v of scope) at(varFactors, v).push(f);
  });
  const position = new Array<number>(personCount).fill(-1);
  const cliqueVars: number[][] = [];
  const separators: number[][] = [];
  const mark = new Array<number>(personCount).fill(-1);
  const seen = new Array<number>(personCount).fill(-1);
  let stamp = 0;

  for (;;) {
    // Candidates in pool order, exactly as the elimination finds them.
    stamp += 1;
    const candidates: number[] = [];
    for (const scope of pool) {
      if (!scope) continue;
      for (const v of scope) {
        if (at(seen, v) !== stamp) {
          seen[v] = stamp;
          candidates.push(v);
        }
      }
    }
    if (candidates.length === 0) break;

    let best = -1;
    let bestSize = Infinity;
    let bestUnion: number[] = [];
    for (const v of candidates) {
      stamp += 1;
      const union: number[] = [];
      for (const f of at(varFactors, v)) {
        const scope = pool[f];
        if (!scope) continue;
        for (const x of scope) {
          if (at(mark, x) !== stamp) {
            mark[x] = stamp;
            union.push(x);
          }
        }
      }
      const size = sizeOf(union, card);
      if (size < bestSize) {
        bestSize = size;
        best = v;
        bestUnion = union;
      }
    }

    position[best] = cliqueVars.length;
    const vars = [...bestUnion].sort((a, b) => a - b);
    const separator = vars.filter((v) => v !== best);
    for (const f of at(varFactors, best)) pool[f] = null;
    const newIndex = pool.length;
    pool.push([...separator]);
    for (const v of separator) at(varFactors, v).push(newIndex);
    cliqueVars.push(vars);
    separators.push(separator);
  }

  // The parent is the clique that eliminates the earliest variable left in the
  // separator; it contains the whole separator because the elimination merged
  // every factor sharing that variable, the separator included.
  const parent = new Array<number>(cliqueVars.length).fill(-1);
  separators.forEach((separator, i) => {
    let chosen = -1;
    let chosenPosition = Infinity;
    for (const v of separator) {
      const p = at(position, v);
      if (p < chosenPosition) {
        chosenPosition = p;
        chosen = p;
      }
    }
    parent[i] = chosen;
  });
  const children: number[][] = cliqueVars.map(() => []);
  parent.forEach((p, i) => {
    if (p >= 0) at(children, p).push(i);
  });
  // Component ids from the roots. Descending order visits a parent before its
  // children (parent index > child index), so one pass is enough.
  const componentOf = new Array<number>(cliqueVars.length).fill(0);
  let components = 0;
  for (let c = cliqueVars.length - 1; c >= 0; c -= 1) {
    const p = at(parent, c);
    if (p < 0) {
      componentOf[c] = components;
      components += 1;
    } else {
      componentOf[c] = at(componentOf, p);
    }
  }

  const cliques: Clique[] = cliqueVars.map((vars, i) => ({
    vars,
    separator: at(separators, i),
    parent: at(parent, i),
    children: at(children, i),
  }));
  return { cliques, position, componentOf, components };
}

/** The result of one collect + distribute sweep. */
export interface Calibration {
  /** Per person, the summed-out clique belief: weights that sum to the component's partition function. */
  beliefs: Float64Array[];
  /** The component id of each person. */
  component: number[];
  /** The partition function of each component, read from the beliefs. */
  componentZ: number[];
  /** The calibrated joint of the requested pair, when both share a clique. */
  joint: Factor | null;
}

/**
 * One collect (upward) and one distribute (downward) sweep over the clique
 * tree: every clique sends exactly one message to its parent and receives
 * exactly one from it, so all beliefs come out of a single two-pass run.
 *
 * Returns null when a message entry overflowed or underflowed: the caller then
 * falls back to one exact elimination per query instead of trusting non-finite
 * beliefs. A table above the memory cap throws `FactorTooLargeError`.
 */
export function calibrateCliqueTree(
  tree: CliqueTree,
  factors: Factor[],
  card: number[],
  personCount: number,
  limit: number,
  jointPair?: [number, number],
): Calibration | null {
  const cliqueCount = tree.cliques.length;
  if (cliqueCount === 0) {
    // No factors at all: every assignment weighs one.
    const beliefs = card.map((size) => new Float64Array(size).fill(1));
    const componentZ = personCount > 0 ? at(beliefs, 0).reduce((sum, value) => sum + value, 0) : 1;
    return {
      beliefs,
      component: new Array<number>(personCount).fill(0),
      componentZ: [componentZ],
      joint: null,
    };
  }
  const issues: NumericIssues = { degraded: false };

  // Assign every factor to the clique that eliminates the earliest variable in
  // its scope. That clique contains the whole scope (the factor was in the pool
  // at that step), and every clique receives at least the factor that created
  // it, so the initial potential is the product of the assigned factors.
  const assigned: number[][] = tree.cliques.map(() => []);
  factors.forEach((factor, f) => {
    let target = -1;
    let targetPosition = Infinity;
    for (const v of factor.scope) {
      const p = at(tree.position, v);
      if (p < targetPosition) {
        targetPosition = p;
        target = p;
      }
    }
    if (target >= 0) at(assigned, target).push(f);
  });
  const potentials = assigned.map((selected) =>
    multiplyMany(
      selected.map((f) => at(factors, f)),
      card,
      personCount,
      limit,
      issues,
    ),
  );

  // Collect: children before parents. A clique's index is below its parent's
  // (the parent eliminates a later variable), so ascending order is a
  // post-order.
  const up: Array<Factor | null> = tree.cliques.map(() => null);
  for (let c = 0; c < cliqueCount; c += 1) {
    const clique = at(tree.cliques, c);
    if (clique.parent < 0) continue;
    const parts: Factor[] = [at(potentials, c)];
    for (const child of clique.children) {
      const message = at(up, child);
      if (message) parts.push(message);
    }
    const merged = multiplyMany(parts, card, personCount, limit, issues);
    const others = merged.scope.filter((v) => !clique.separator.includes(v));
    let message = merged;
    for (const v of others) message = sumOut(message, v, card, personCount, issues);
    up[c] = message;
  }

  // Distribute: parents before children, i.e. descending index.
  const down: Array<Factor | null> = tree.cliques.map(() => null);
  for (let c = cliqueCount - 1; c >= 0; c -= 1) {
    const clique = at(tree.cliques, c);
    const parent = clique.parent;
    if (parent < 0) continue;
    const parentClique = at(tree.cliques, parent);
    const parts: Factor[] = [at(potentials, parent)];
    const downMessage = at(down, parent);
    if (downMessage) parts.push(downMessage);
    for (const sibling of parentClique.children) {
      if (sibling === c) continue;
      const message = at(up, sibling);
      if (message) parts.push(message);
    }
    const merged = multiplyMany(parts, card, personCount, limit, issues);
    const others = merged.scope.filter((v) => !clique.separator.includes(v));
    let message = merged;
    for (const v of others) message = sumOut(message, v, card, personCount, issues);
    down[c] = message;
  }

  // Every person's marginal is one calibrated clique belief summed down to
  // the person's variable; the couple joint is read from the same belief when
  // a clique holds both.
  let jointClique: { clique: number; a: number; b: number } | null = null;
  if (jointPair) {
    const [a, b] = jointPair;
    const found = tree.cliques.findIndex(
      (clique) => clique.vars.includes(a) && clique.vars.includes(b),
    );
    if (found >= 0) jointClique = { clique: found, a, b };
  }
  let joint: Factor | null = null;
  const beliefs: Float64Array[] = [];
  for (let v = 0; v < personCount; v += 1) {
    const c = at(tree.position, v);
    const clique = at(tree.cliques, c);
    const parts: Factor[] = [at(potentials, c)];
    const downMessage = at(down, c);
    if (downMessage) parts.push(downMessage);
    for (const child of clique.children) {
      const message = at(up, child);
      if (message) parts.push(message);
    }
    const merged = multiplyMany(parts, card, personCount, limit, issues);
    if (jointClique && jointClique.clique === c) {
      let reduced = merged;
      const others = merged.scope.filter((x) => x !== jointClique.a && x !== jointClique.b);
      for (const x of others) reduced = sumOut(reduced, x, card, personCount, issues);
      joint = reduced;
    }
    let reduced = merged;
    const others = merged.scope.filter((x) => x !== v);
    for (const x of others) reduced = sumOut(reduced, x, card, personCount, issues);
    beliefs.push(reduced.table);
  }

  // Component ids come from the tree; the first person seen in a component
  // carries that component's total in its belief.
  const component = Array.from({ length: personCount }, (_, v) =>
    at(tree.componentOf, at(tree.position, v)),
  );
  const componentZ = new Array<number>(tree.components).fill(0);
  const filled = new Array<boolean>(tree.components).fill(false);
  for (let v = 0; v < personCount; v += 1) {
    const c = at(component, v);
    if (!at(filled, c)) {
      filled[c] = true;
      componentZ[c] = at(beliefs, v).reduce((sum, value) => sum + value, 0);
    }
  }

  if (issues.degraded) return null;
  return { beliefs, component, componentZ, joint };
}

function emptyResult(): PeelResult {
  return {
    z: 0,
    logZ: Number.NEGATIVE_INFINITY,
    marginalsNormalized: false,
    validAssignments: 0,
    truncated: false,
    joint: new Map(),
    marginals: new Map(),
  };
}

/**
 * Run exact peeling for one inheritance model.
 *
 * The returned quantities are the same ones the old enumeration produced:
 * `z` (the marginal likelihood), unnormalised marginals, the couple joint,
 * and the number of non-zero-weight complete assignments.
 */
export function peel(
  persons: Person[],
  model: PeelModel,
  options: PeelOptions = {},
): PeelResult {
  if (persons.length === 0) {
    // The old search visited the single empty assignment with weight one.
    return {
      z: 1,
      logZ: 0,
      marginalsNormalized: false,
      validAssignments: 1,
      truncated: false,
      joint: new Map(),
      marginals: new Map(),
    };
  }
  if (!isAcyclic(persons)) return emptyResult();

  const personCount = persons.length;
  const index = new Map(persons.map((p, i) => [p.id, i]));
  if (index.size !== personCount) {
    // Duplicate ids make the id-keyed marginals ambiguous: one person's bucket
    // would overwrite another's. Malformed input gets no answer, exactly like a
    // cyclic pedigree.
    return emptyResult();
  }
  const spaces = persons.map((person) => model.stateSpace(person.sex));
  const card = spaces.map((space) => space.length);
  if (card.some((size) => size === 0)) return emptyResult();

  const ignore = options.ignorePhenotypes ?? new Set<string>();
  const limit = options.maxFactorEntries ?? MAX_FACTOR_ENTRIES;

  // Out-of-range, self and non-integer MZ pairs are ignored, as the Rust engine
  // does: a pair naming no person has no states to index, and its equality
  // factor would read past the genotype spaces.
  const sameGenotypePairs = (options.sameGenotypePairs ?? []).filter(
    ([a, b]) =>
      a !== b &&
      Number.isInteger(a) &&
      Number.isInteger(b) &&
      a >= 0 &&
      a < personCount &&
      b >= 0 &&
      b < personCount,
  );

  /** The linear factors, or the same graph with log tables for the fallback. */
  const buildFactors = (log: boolean): Factor[] => {
    const factors: Factor[] = [];
    const asLog = (weight: number): number => (weight > 0 ? Math.log(weight) : NEG_INF);
    const build = (
      scope: number[],
      fill: (states: Int32Array) => number,
    ): Factor =>
      log
        ? buildLogFactor(scope, card, personCount, fill)
        : buildFactor(scope, card, personCount, fill);
    // The equality factors fix every member of an MZ class to one genotype, so
    // the class contributes one base factor: one prior, not one per member and
    // not one per pair. Overlapping pairs (a person linked twice) are unioned
    // into classes first: choosing per pair independently could keep two full
    // priors or skip the same person twice.
    //
    // Which member is kept must not depend on person order. An MZ class is one
    // zygote with one sex: if any member's sex is recorded, the class keeps the
    // smallest-index recorded-sex member's base factor, because an unknown-sex
    // member's half prior is for a sex the class already fixes. With no
    // recorded sex the half prior is kept once, at the smallest index.
    const mzParent = Array.from({ length: personCount }, (_, i) => i);
    const findMz = (x: number): number => {
      let root = x;
      while (at(mzParent, root) !== root) root = at(mzParent, root);
      while (at(mzParent, x) !== root) {
        const next = at(mzParent, x);
        mzParent[x] = root;
        x = next;
      }
      return root;
    };
    for (const [a, b] of sameGenotypePairs) {
      const ra = findMz(a);
      const rb = findMz(b);
      if (ra !== rb) mzParent[ra] = rb;
    }
    const mzClasses = new Map<number, number[]>();
    for (let i = 0; i < personCount; i += 1) {
      const root = findMz(i);
      const members = mzClasses.get(root) ?? [];
      members.push(i);
      mzClasses.set(root, members);
    }
    const skippedBase = new Set<number>();
    for (const members of mzClasses.values()) {
      if (members.length < 2) continue;
      const kept =
        members.find((i) => at(persons, i).sex !== 'Unknown') ?? at(members, 0);
      for (const member of members) if (member !== kept) skippedBase.add(member);
    }
    for (let i = 0; i < personCount; i += 1) {
      const person = at(persons, i);
      const mother = presentParent(person.mother_id, index);
      const father = presentParent(person.father_id, index);
      const hasParent = mother >= 0 || father >= 0;

      if (skippedBase.has(i)) {
        // This person's base weight is supplied by the MZ equality factor.
      } else if (!hasParent) {
        factors.push(
          build([i], (states) => {
            const weight = model.baseWeight(
              person.sex,
              at(at(spaces, i), at(states, i)),
              null,
              null,
              false,
            );
            return log ? asLog(weight) : weight;
          }),
        );
      } else {
        const scope = [i];
        if (mother >= 0) scope.push(mother);
        if (father >= 0) scope.push(father);
        factors.push(
          build(scope, (states) => {
            const motherGenotype =
              mother >= 0 ? at(at(spaces, mother), at(states, mother)) : null;
            const fatherGenotype =
              father >= 0 ? at(at(spaces, father), at(states, father)) : null;
            const weight = model.baseWeight(
              person.sex,
              at(at(spaces, i), at(states, i)),
              motherGenotype,
              fatherGenotype,
              true,
            );
            return log ? asLog(weight) : weight;
          }),
        );
      }

      const phenotypeIgnored = ignore.has(person.id);
      const genotypeWeight = model.genotypeWeight;
      const logGenotypeWeight = model.logGenotypeWeight;
      if (!phenotypeIgnored || genotypeWeight || logGenotypeWeight) {
        factors.push(
          build([i], (states) => {
            const genotype = at(at(spaces, i), at(states, i));
            const phenotype = phenotypeIgnored ? 1 : model.phenotypeWeight(person, genotype);
            if (!log) {
              return phenotype * (genotypeWeight ? genotypeWeight(person, genotype) : 1);
            }
            if (!(phenotype > 0)) return NEG_INF;
            const genotypeLog = logGenotypeWeight
              ? logGenotypeWeight(person, genotype)
              : genotypeWeight
                ? asLog(genotypeWeight(person, genotype))
                : 0;
            return Math.log(phenotype) + genotypeLog;
          }),
        );
      }
    }
    // One equality factor per MZ pair: 1 when the genotype labels agree, 0
    // otherwise. Labels, not state indices, because an unknown-sex person's
    // space is larger than a known-sex co-twin's.
    for (const [a, b] of sameGenotypePairs) {
      factors.push(
        build([a, b], (states) => {
          const equal =
            at(at(spaces, a), at(states, a)) === at(at(spaces, b), at(states, b));
          if (!log) return equal ? 1 : 0;
          return equal ? 0 : NEG_INF;
        }),
      );
    }
    return factors;
  };

  /**
   * Run one allocation-heavy step, turning a memory refusal into a partial
   * answer instead of an exception. Anything else still throws.
   */
  let tooComplex = false;
  let truncationReason: string | undefined;
  let truncated = false;
  const guard = <T,>(run: () => T): T | null => {
    try {
      return run();
    } catch (error) {
      if (!(error instanceof FactorTooLargeError)) throw error;
      tooComplex = true;
      // The answer is partial: the refused section is missing.
      truncated = true;
      truncationReason ??= factorTooLargeReason(error.entries, error.limit);
      return null;
    }
  };

  const factors = buildFactors(false);
  const likelihoodIssues: NumericIssues = { degraded: false };
  const likelihood = guard(() =>
    eliminate(factors, new Set(), card, personCount, limit, likelihoodIssues),
  );
  if (!likelihood) {
    // Nothing could be computed. Say so: a refused solve must never read as a
    // verdict about the model.
    return {
      ...emptyResult(),
      truncated: true,
      tooComplex: true,
      truncationReason,
    };
  }
  let z = likelihood.factor.table[0] ?? 0;
  truncated = truncated || likelihood.truncated;

  // When the linear answer underflowed or overflowed, redo the same graph in
  // log space. The floor catches subnormals too: a value that small has
  // already lost terms to underflow, so its likelihood and posteriors would be
  // inaccurate even though they are not exactly zero. A model whose product
  // overflowed to Infinity is just as unusable: its posteriors would be
  // Infinity/Infinity = NaN. In log space a possible model has a finite logZ
  // instead of reading as impossible; a truly impossible one is -Infinity.
  //
  // An intermediate table can also lose entries while the final z stays
  // ordinary: a product that underflows to zero is flagged by the elimination
  // (NumericIssues), and the log rerun recovers the dropped terms.
  const UNDERFLOW_FLOOR = 1e-300;
  let logZ = z > 0 ? Math.log(z) : NEG_INF;
  let marginalsNormalized = false;
  let countFactors: Factor[] | null = null;
  let logFactors: Factor[] | null = null;
  if (likelihoodIssues.degraded || !Number.isFinite(z) || !(z > UNDERFLOW_FLOOR)) {
    const logGraph = buildFactors(true);
    logFactors = logGraph;
    const logLikelihoodResult = guard(() =>
      eliminateLog(logGraph, new Set(), card, personCount, limit),
    );
    if (logLikelihoodResult) {
      truncated = truncated || logLikelihoodResult.truncated;
      logZ = logLikelihoodResult.factor.table[0] ?? NEG_INF;
      z = Number.isFinite(logZ) ? Math.exp(logZ) : 0;
      marginalsNormalized = Number.isFinite(logZ);
    } else {
      // The overflow could not be resolved in log space either. Keep no
      // usable likelihood: the too-complex flag carries the truth.
      logZ = NEG_INF;
      z = 0;
      marginalsNormalized = false;
    }
    // Count from the log factors whether or not the log likelihood was
    // refused: the linear factors underflowed, and their zero entries would
    // read as impossible states, undercounting validAssignments. The Rust
    // engine counts the same support factors; if the count is refused too, the
    // guard reports TooComplex and the count stays zero in both engines.
    if (!options.skipCounts) countFactors = logGraph.map(toSupportFactor);
  }

  // A caller that only reads the likelihood pays for neither the marginals
  // nor the exact count: the second elimination below is the whole cost of
  // `validAssignments`, and the query eliminations are the whole cost of the
  // marginals and the joint.
  if (options.likelihoodOnly) {
    return {
      z,
      logZ,
      marginalsNormalized,
      validAssignments: 0,
      truncated,
      tooComplex,
      truncationReason,
      joint: new Map(),
      marginals: new Map(),
    };
  }

  // The count is a second elimination over the support of the same factors.
  // It replaces the old "visited assignments" counter exactly: a complete
  // assignment contributed to `z` iff every one of its local factors was > 0.
  let validAssignments = 0;
  if (!options.skipCounts) {
    const counts = guard(() =>
      eliminate(
        (countFactors ?? factors).map(toCountFactor),
        new Set(),
        card,
        personCount,
        limit,
      ),
    );
    validAssignments = counts ? Math.round(counts.factor.table[0] ?? 0) : 0;
    if (counts) truncated = truncated || counts.truncated;
  }

  /**
   * One query elimination in log space, for a linear query that lost entries.
   *
   * The log graph is rebuilt on demand and the result is read the way the
   * fallback reads it, normalised by logZ: z is already the exact likelihood
   * on this path, so a log query is directly comparable.
   */
  const queryInLog = (keep: Set<number>): Factor | null => {
    const built = logFactors ?? buildFactors(true);
    const result = guard(() => eliminateLog(built, keep, card, personCount, limit));
    return result ? result.factor : null;
  };

  const marginals = new Map<string, Map<string, number>>();
  // The clique tree gives every marginal -- and the couple joint, when the
  // pair shares a clique -- from one collect and one distribute pass. The old
  // forest gate rejected any couple with two or more children; the clique tree
  // is the general form and stays exact on consanguinity loops too. The
  // underflow fallback skips the sweep: its messages would underflow too, and
  // one log elimination per accumulated person is exact.
  let jointPair: [number, number] | null = null;
  const jointIdsForCalibration = options.accumulateJoint ?? [];
  if (jointIdsForCalibration.length === 2) {
    const a = index.get(at(jointIdsForCalibration, 0));
    const b = index.get(at(jointIdsForCalibration, 1));
    if (a !== undefined && b !== undefined) jointPair = [a, b];
  }
  const calibration =
    !marginalsNormalized &&
    factors.length > 0 &&
    ((options.accumulate ?? []).length > 0 || jointPair !== null)
      ? guard(() =>
          calibrateCliqueTree(
            buildCliqueTree(factors, card, personCount),
            factors,
            card,
            personCount,
            limit,
            jointPair ?? undefined,
          ),
        )
      : null;

  for (const id of options.accumulate ?? []) {
    const personIndex = index.get(id);
    if (personIndex === undefined) continue;
    const bucket = new Map<string, number>();
    const space = at(spaces, personIndex);
    if (calibration) {
      // Clique beliefs are component-local; scale by the partition functions
      // of the other components to get the whole-pedigree weight.
      const local = at(calibration.beliefs, personIndex);
      const zComponent = at(calibration.componentZ, at(calibration.component, personIndex));
      const scale = zComponent > 0 ? z / zComponent : 0;
      for (let s = 0; s < space.length; s += 1) {
        bucket.set(at(space, s), at(local, s) * scale);
      }
    } else if (logFactors) {
      // Already normalised: exp(log marginal - logZ).
      const logGraph = logFactors;
      const query = guard(() =>
        eliminateLog(logGraph, new Set([personIndex]), card, personCount, limit),
      );
      if (!query) continue;
      truncated = truncated || query.truncated;
      // A refused log likelihood is -Infinity; exp(value - logZ) would be
      // Infinity and later Infinity/Infinity = NaN.
      if (!Number.isFinite(logZ)) continue;
      for (let s = 0; s < space.length; s += 1) {
        const value = at(query.factor.table, s);
        bucket.set(at(space, s), value === NEG_INF ? 0 : Math.exp(value - logZ));
      }
    } else {
      const keep = new Set([personIndex]);
      const issues: NumericIssues = { degraded: false };
      let fromLog = false;
      let query = guard(() =>
        eliminate(factors, keep, card, personCount, limit, issues),
      );
      if (query && issues.degraded) {
        // The linear query lost entries to underflow or overflow; the same
        // query in log space is exact.
        const redone = Number.isFinite(logZ) ? queryInLog(keep) : null;
        if (!redone) query = null;
        else {
          query = { factor: redone, truncated: query.truncated };
          fromLog = true;
        }
      }
      if (!query) continue;
      truncated = truncated || query.truncated;
      if (fromLog) {
        if (!Number.isFinite(logZ)) continue;
        // The log query is normalised by logZ, but this result is not globally
        // normalised (the likelihood never fell back), so every other bucket
        // is an unnormalised weight and readers divide by z. Rescale by z so
        // this bucket is not inflated by 1/z when z != 1.
        for (let s = 0; s < space.length; s += 1) {
          const value = at(query.factor.table, s);
          bucket.set(at(space, s), value === NEG_INF ? 0 : Math.exp(value - logZ) * z);
        }
      } else {
        for (let s = 0; s < space.length; s += 1) {
          bucket.set(at(space, s), at(query.factor.table, s));
        }
      }
    }
    marginals.set(id, bucket);
  }

  const joint = new Map<string, number>();
  if (jointPair) {
    const [a, b] = jointPair;
    if (calibration?.joint) {
      // The calibrated clique belief already holds the joint: read it off the
      // same two-pass run. Clique beliefs are component-local, like the
      // marginals, so scale by the other components' partition functions.
      const query = calibration.joint;
      const zComponent = at(calibration.componentZ, at(calibration.component, a));
      const scale = zComponent > 0 ? z / zComponent : 0;
      const strides = stridesOf(query.scope, card);
      const states = new Int32Array(personCount);
      for (let entry = 0; entry < query.table.length; entry += 1) {
        const weight = at(query.table, entry) * scale;
        if (!(weight > 0)) continue;
        let rest = entry;
        for (let k = 0; k < query.scope.length; k += 1) {
          const stride = at(strides, k);
          const value = Math.floor(rest / stride);
          states[at(query.scope, k)] = value;
          rest -= value * stride;
        }
        const key = `${at(at(spaces, a), at(states, a))}|${at(at(spaces, b), at(states, b))}`;
        joint.set(key, (joint.get(key) ?? 0) + weight);
      }
    } else {
      // No clique holds both people: one targeted elimination.
      const keep = new Set([a, b]);
      const issues: NumericIssues = { degraded: false };
      const logGraph = logFactors;
      let fromLog = logGraph !== null;
      let query = guard(() =>
        logGraph
          ? eliminateLog(logGraph, keep, card, personCount, limit)
          : eliminate(factors, keep, card, personCount, limit, issues),
      );
      if (query && issues.degraded) {
        // See the marginal loop: a lost linear query is redone in log space.
        const redone = Number.isFinite(logZ) ? queryInLog(keep) : null;
        if (!redone) query = null;
        else {
          query = { factor: redone, truncated: query.truncated };
          fromLog = true;
        }
      }
      if (query && (!fromLog || Number.isFinite(logZ))) {
        truncated = truncated || query.truncated;
        const scope = query.factor.scope;
        const strides = stridesOf(scope, card);
        const states = new Int32Array(personCount);
        for (let entry = 0; entry < query.factor.table.length; entry += 1) {
          let rest = entry;
          for (let k = 0; k < scope.length; k += 1) {
            const stride = at(strides, k);
            const value = Math.floor(rest / stride);
            states[at(scope, k)] = value;
            rest -= value * stride;
          }
          const raw = at(query.factor.table, entry);
          // The old search only ever recorded a joint pair it reached with a
          // positive weight; a zero entry means the mode is impossible, and the
          // UI must not offer an offspring risk for it.
          const weight = fromLog ? (raw === NEG_INF ? 0 : Math.exp(raw - logZ)) : raw;
          if (!(weight > 0)) continue;
          const key = `${at(at(spaces, a), at(states, a))}|${at(at(spaces, b), at(states, b))}`;
          joint.set(key, (joint.get(key) ?? 0) + weight);
        }
      }
    }
  }

  return {
    z,
    logZ,
    marginalsNormalized,
    validAssignments,
    truncated,
    tooComplex,
    truncationReason,
    joint,
    marginals,
  };
}
