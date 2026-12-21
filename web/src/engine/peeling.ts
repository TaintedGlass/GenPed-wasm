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
 * The factors are a tree whenever the pedigree is a tree with no couple
 * having two or more children (multiple partners are fine: they are separate
 * children through the same person). Pedigrees with consanguinity carry a
 * loop, and two children of one couple close a loop through their shared
 * parents; where tree peeling is not valid the same factors are eliminated
 * one variable at a time (bucket elimination), which is the general, exact
 * form of peeling. Both paths return identical quantities.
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
 * True when the factor graph is a forest.
 *
 * A union–find pass over factor↔person edges: any edge that closes a cycle
 * means tree peeling is not valid and the caller must use bucket elimination.
 * A consanguineous loop closes one, and so does a couple with two or more
 * children (their per-child transmission factors share both parents), so
 * ordinary sibling pedigrees eliminate instead of message-passing.
 */
function isForest(factors: Factor[], personCount: number): boolean {
  const factorCount = factors.length;
  const total = personCount + factorCount;
  const parent = new Int32Array(total);
  for (let i = 0; i < total; i += 1) parent[i] = i;
  const find = (x: number): number => {
    let root = x;
    while (at(parent, root) !== root) root = at(parent, root);
    while (at(parent, x) !== root) {
      const next = at(parent, x);
      parent[x] = root;
      x = next;
    }
    return root;
  };
  for (let f = 0; f < factorCount; f += 1) {
    const a = personCount + f;
    for (const v of at(factors, f).scope) {
      const ra = find(a);
      const rb = find(v);
      if (ra === rb) return false;
      parent[ra] = rb;
    }
  }
  return true;
}

interface Beliefs {
  beliefs: Float64Array[];
  component: Int32Array;
}

/**
 * Sum-product message passing on a factor forest — the classic peeling pass.
 *
 * One upward and one downward sweep produce every person's marginal at once,
 * instead of one elimination per person. This is what makes the 50+ person
 * path cheap; cyclic pedigrees fall back to bucket elimination.
 */
function messageBeliefs(
  factors: Factor[],
  card: number[],
  personCount: number,
  limit: number,
): Beliefs | null {
  // A message entry can overflow or underflow while the whole answer stays
  // ordinary; a non-finite belief would then leak Infinity or NaN into every
  // posterior. Report failure instead and let the caller eliminate per query.
  const issues: NumericIssues = { degraded: false };
  const factorCount = factors.length;
  const total = personCount + factorCount;
  const adjacency: number[][] = Array.from({ length: total }, () => []);
  for (let f = 0; f < factorCount; f += 1) {
    const node = personCount + f;
    for (const v of at(factors, f).scope) {
      at(adjacency, v).push(node);
      at(adjacency, node).push(v);
    }
  }

  const messages = new Map<number, Float64Array>();
  const messageKey = (from: number, to: number) => from * total + to;
  const put = (from: number, to: number, table: Float64Array) =>
    messages.set(messageKey(from, to), table);
  const get = (from: number, to: number) => messages.get(messageKey(from, to));

  const parent = new Int32Array(total).fill(-1);
  const component = new Int32Array(total).fill(-1);
  const order: number[] = [];
  const visited = new Uint8Array(total);
  let componentId = 0;

  for (let start = 0; start < total; start += 1) {
    if (visited[start]) continue;
    visited[start] = 1;
    component[start] = componentId;
    const queue = [start];
    // Head index instead of shift(): see isAcyclic.
    for (let head = 0; head < queue.length; head += 1) {
      const node = at(queue, head);
      order.push(node);
      for (const neighbour of at(adjacency, node)) {
        if (visited[neighbour]) continue;
        visited[neighbour] = 1;
        component[neighbour] = componentId;
        parent[neighbour] = node;
        queue.push(neighbour);
      }
    }
    componentId += 1;
  }

  const message = (from: number, to: number): Float64Array => {
    if (from >= personCount) {
      // Factor → variable: multiply the factor by every other variable's
      // message into it, then sum the other variables out.
      const f = from - personCount;
      const factor = at(factors, f);
      const parts: Factor[] = [factor];
      for (const u of factor.scope) {
        if (u === to) continue;
        const incoming = get(u, from);
        parts.push({
          scope: [u],
          table: incoming ?? new Float64Array(at(card, u)).fill(1),
        });
      }
      const merged = multiplyMany(parts, card, personCount, limit, issues);
      let reduced = merged;
      for (const u of merged.scope.filter((v) => v !== to)) {
        reduced = sumOut(reduced, u, card, personCount, issues);
      }
      return reduced.table;
    }
    // Variable → factor: product of every other neighbouring factor's message.
    const out = new Float64Array(at(card, from)).fill(1);
    for (const g of at(adjacency, from)) {
      if (g === to) continue;
      const incoming = get(g, from);
      if (!incoming) continue;
      for (let s = 0; s < out.length; s += 1) {
        out[s] = at(out, s) * at(incoming, s);
        if (!Number.isFinite(at(out, s))) issues.degraded = true;
      }
    }
    return out;
  };

  // Upward sweep: children before parents.
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const node = at(order, i);
    const p = at(parent, node);
    if (p >= 0) put(node, p, message(node, p));
  }
  // Downward sweep: parents before children.
  for (const node of order) {
    const p = at(parent, node);
    if (p >= 0) put(p, node, message(p, node));
  }

  const beliefs: Float64Array[] = [];
  for (let v = 0; v < personCount; v += 1) {
    const belief = new Float64Array(at(card, v)).fill(1);
    for (const neighbour of at(adjacency, v)) {
      const incoming = get(neighbour, v);
      if (!incoming) continue;
      for (let s = 0; s < belief.length; s += 1) {
        belief[s] = at(belief, s) * at(incoming, s);
        if (!Number.isFinite(at(belief, s))) issues.degraded = true;
      }
    }
    beliefs.push(belief);
  }
  if (issues.degraded) return null;
  return { beliefs, component };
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
  let countFactors = factors;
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
    countFactors = logGraph.map(toSupportFactor);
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
  const counts = guard(() =>
    eliminate(countFactors.map(toCountFactor), new Set(), card, personCount, limit),
  );
  const validAssignments = counts ? Math.round(counts.factor.table[0] ?? 0) : 0;
  if (counts) truncated = truncated || counts.truncated;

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
  // A forest gives every marginal in one upward/downward sweep. A cyclic
  // pedigree (consanguinity) needs one bucket elimination per query. The
  // underflow fallback skips the sweep: its messages would underflow too, and
  // one log elimination per accumulated person is exact.
  const forest =
    !marginalsNormalized && factors.length > 0 && isForest(factors, personCount)
      ? guard(() => messageBeliefs(factors, card, personCount, limit))
      : null;
  const componentZ = new Map<number, number>();
  if (forest) {
    for (let v = 0; v < personCount; v += 1) {
      const c = at(forest.component, v);
      if (componentZ.has(c)) continue;
      let total = 0;
      for (const value of at(forest.beliefs, v)) total += value;
      componentZ.set(c, total);
    }
  }

  for (const id of options.accumulate ?? []) {
    const personIndex = index.get(id);
    if (personIndex === undefined) continue;
    const bucket = new Map<string, number>();
    const space = at(spaces, personIndex);
    if (forest) {
      // Message beliefs are component-local; multiply by the partition
      // functions of the other components to get the whole-pedigree weight.
      const local = at(forest.beliefs, personIndex);
      const zComponent = componentZ.get(at(forest.component, personIndex)) ?? 0;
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
  const jointIds = options.accumulateJoint ?? [];
  if (jointIds.length === 2) {
    const a = index.get(at(jointIds, 0));
    const b = index.get(at(jointIds, 1));
    if (a !== undefined && b !== undefined) {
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
