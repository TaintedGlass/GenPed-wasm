/**
 * Consanguinity, computed from the pedigree alone.
 *
 * The solver handles a mating between relatives as a graph with a loop and
 * integrates that loop exactly by variable elimination; it just does not report
 * the loop itself. The inbreeding coefficient shown here is a summary of the
 * pedigree's shared ancestry, not part of the likelihood, and it is distinct
 * from the solver's `founder_inbreeding` F: that is a founder setting wired
 * through `founder_prior`. This module answers the question a reader of a
 * pedigree actually asks: how much shared ancestry do this person's parents
 * have, and what does that do to a recessive risk that was computed assuming
 * unrelated founders?
 *
 * Kinship is the standard recursive definition: two founders are unrelated, a
 * person with themselves carries half their own alleles that are identical by
 * descent, and a child inherits half of each parent's kinship to anyone else.
 * Nothing here is a diagnosis, and a coefficient of relationship is not a risk.
 */
import { pairMemoKey } from './relationships';
import type { Person } from '../types/genetics';
import { at } from '../utils/at';

/** Everyone is worked from ids, because parents are recorded as ids. */
type PersonLike = Pick<Person, 'id' | 'mother_id' | 'father_id'>;

export interface Consanguinity {
  individualId: string;
  /**
   * Inbreeding coefficient of this person: the probability that the two alleles
   * at one locus are identical by descent. Equal to the kinship of the parents.
   * `null` when the pedigree has a loop that makes the recursion ill-defined.
   */
  inbreeding: number | null;
  /** True when the parents have a known shared ancestor. */
  parentsRelated: boolean;
  /** How many parents are recorded: 0, 1 or 2. */
  parents: number;
  /**
   * Extra chance that this person is affected by a recessive condition, on top
   * of the unrelated-founder calculation: roughly `q * F` for a rare allele.
   * An addition, never a total, and it assumes the allele is rare enough that
   * `q^2` and higher terms can be dropped.
   */
  extraRecessiveRisk: number | null;
  /** Set when the pedigree contains a loop that the coefficients cannot cross. */
  cycle: boolean;
}

/** Kinship coefficients, memoised, with a guard for pedigrees that loop. */
class Kinship {
  private readonly parents = new Map<string, string[]>();
  private readonly memo = new Map<string, number>();
  private readonly running = new Set<string>();
  private readonly depths = new Map<string, number>();
  private readonly depthRunning = new Set<string>();
  private cycle = false;

  constructor(persons: PersonLike[]) {
    for (const person of persons) {
      const list = [person.mother_id, person.father_id].filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      );
      this.parents.set(person.id, list);
    }
    // A loop in the parent graph makes the coefficients ill-defined even when
    // the recursive walk never re-enters a running pair: an even cycle (a's
    // parent b, b's parent a) is absorbed by the depth steering, which settles
    // a plausible-looking number instead of flagging the loop. Detect the
    // loop structurally, once, independent of the walk's path.
    if (this.hasParentCycle()) this.cycle = true;
  }

  /**
   * True when following parent edges from someone returns to them through at
   * least one other person.
   *
   * A one-slot self-parent (`s` is its own only recorded parent) is not a
   * loop the coefficients cannot cross: the missing other parent is treated
   * as an unrelated founder, so F_s = 0 and φ(s, s) = 1/2 is computed without
   * recursion. It is excluded here, matching that documented assumption; a
   * self-parent in both slots is still flagged by the walk itself.
   */
  private hasParentCycle(): boolean {
    const ON_STACK = 1;
    const DONE = 2;
    const state = new Map<string, number>();
    for (const root of this.parents.keys()) {
      if (state.has(root)) continue;
      state.set(root, ON_STACK);
      const stack: Array<{ id: string; next: number }> = [{ id: root, next: 0 }];
      while (stack.length) {
        const frame = at(stack, stack.length - 1);
        const parents = this.parents.get(frame.id) ?? [];
        if (frame.next >= parents.length) {
          state.set(frame.id, DONE);
          stack.pop();
          continue;
        }
        const parentId = at(parents, frame.next);
        frame.next += 1;
        const seen = state.get(parentId);
        if (seen === ON_STACK) {
          if (parentId !== frame.id) return true;
          continue;
        }
        if (seen === DONE) continue;
        state.set(parentId, ON_STACK);
        stack.push({ id: parentId, next: 0 });
      }
    }
    return false;
  }

  get hasCycle(): boolean {
    return this.cycle;
  }

  /** φ(a, b): the chance that one allele from each is identical by descent. */
  of(a: string, b: string): number {
    // Iterative post-order over the same pair-expansion the recursion took:
    // a pedigree can chain thousands of parents, and the descent from one
    // end of a 5000-deep chain to the other overflowed the call stack
    // before any value could come back. Each frame is one pair still being
    // resolved, holding the parent coefficients already gathered for it; an
    // edge to a pair still on the stack (a loop) contributes 0 and flags
    // the cycle exactly as the recursive running-set guard did, without
    // memoising that pair, so the ancestor pair settles first. The pending
    // edge into a pushed pair is not consumed until that pair settles — the
    // settled value is then read back from the memo — so parent
    // coefficients arrive in the same order the recursion's averaging
    // summed them, and the unwind order (hence every settled coefficient,
    // cycle classification included) is identical. `of` is the only
    // resolver now: it is only ever entered with an empty stack (the
    // lookup and the report start fresh walks), and the stack holds
    // exactly the pairs `running` held in the recursion.
    const key = pairMemoKey(a, b);
    const cached = this.memo.get(key);
    if (cached !== undefined) return cached;
    if (this.running.has(key)) {
      // The walk came back to a pair it is already resolving: the pedigree
      // loops, so this coefficient has no value we can defend. (Unreachable
      // from a public entry point, which always starts with an empty stack;
      // kept so the guard's meaning survives the rewrite.)
      this.cycle = true;
      return 0;
    }
    type Frame =
      | { kind: 'pair'; a: string; b: string; key: string }
      | {
          kind: 'expand';
          a: string;
          b: string;
          key: string;
          /** Parents of the side chosen to expand, in slot order. */
          expanded: string[];
          /** The person the other side of the pair was kept as. */
          other: string;
          /** Coefficients gathered so far for `expanded`, in slot order. */
          gathered: number[];
          next: number;
        }
      | {
          kind: 'self';
          a: string;
          key: string;
          /** The two parents whose pair gives this person's inbreeding. */
          mother: string;
          father: string;
          /** The parents' coefficient once `child` has settled. */
          childKey: string;
        };
    const stack: Frame[] = [];
    // Records a settled coefficient: out of the running set, into the memo.
    // Popping is left to the loop branch that owns the frame, so a pair
    // settled synchronously while its caller is still on the stack never
    // disturbs that caller — the caller re-reads the memo on its next pass.
    const settle = (frameKey: string, value: number): void => {
      this.running.delete(frameKey);
      this.memo.set(frameKey, value);
    };
    const pushSelf = (id0: string): void => {
      // φ(id, id) = (1 + φ(parents))/2: the parents' pair is this frame's
      // child, resolved by the same walk rather than a nested `of` call, so
      // no pair is ever resolved inside another `of` invocation. Both of a
      // person's parents being the same person nests self-pairs, so this
      // loops down that chain pushing one self frame per level instead of
      // recursing.
      let id = id0;
      for (;;) {
        const frameKey = pairMemoKey(id, id);
        this.running.add(frameKey);
        const [mother, father] = this.parents.get(id) ?? [];
        if (!mother || !father) {
          settle(frameKey, (1 + 0) / 2);
          return;
        }
        const childKey = pairMemoKey(mother, father);
        const childCached = this.memo.get(childKey);
        if (childCached !== undefined) {
          settle(frameKey, (1 + childCached) / 2);
          return;
        }
        if (this.running.has(childKey)) {
          // The parents' pair is already on the stack: the pedigree loops,
          // the inbreeding half contributes 0, and the cycle is flagged —
          // exactly as the recursion's guard on this same call.
          this.cycle = true;
          settle(frameKey, (1 + 0) / 2);
          return;
        }
        stack.push({ kind: 'self', a: id, key: frameKey, mother, father, childKey });
        if (mother !== father) {
          this.running.add(childKey);
          stack.push({ kind: 'pair', a: mother, b: father, key: childKey });
          return;
        }
        id = mother;
      }
    };
    const push = (x: string, y: string): void => {
      if (x === y) {
        pushSelf(x);
        return;
      }
      const frameKey = pairMemoKey(x, y);
      this.running.add(frameKey);
      stack.push({ kind: 'pair', a: x, b: y, key: frameKey });
    };
    push(a, b);
    while (stack.length) {
      const top = at(stack, stack.length - 1);
      if (top.kind === 'pair') {
        // First sight of this pair: settle its value directly, or choose
        // the side to expand. A founder has no parents, so kinship to
        // anyone else is zero; whoever does have parents is averaged over,
        // and an unrecorded parent contributes nothing — the
        // unrelated-founder assumption stated above. When both have
        // parents, the younger one expands: expanding an ancestor of the
        // other person would only count paths through the ancestor's own
        // parents and miss the direct descent path, which gives half the
        // right answer. Equal depths expand the second side.
        const fromA = this.parents.get(top.a) ?? [];
        const fromB = this.parents.get(top.b) ?? [];
        if (fromA.length === 0 && fromB.length === 0) {
          settle(top.key, 0);
          stack.pop();
          continue;
        }
        let expanded: string[];
        let other: string;
        if (fromA.length === 0) {
          expanded = fromB;
          other = top.a;
        } else if (fromB.length === 0) {
          expanded = fromA;
          other = top.b;
        } else if (this.depthOf(top.a) > this.depthOf(top.b)) {
          expanded = fromA;
          other = top.b;
        } else {
          expanded = fromB;
          other = top.a;
        }
        stack[stack.length - 1] = {
          kind: 'expand',
          a: top.a,
          b: top.b,
          key: top.key,
          expanded,
          other,
          gathered: [],
          next: 0,
        };
        continue;
      }
      if (top.kind === 'self') {
        // Back from the parents' pair: φ(id, id) = (1 + F)/2.
        const child = this.memo.get(top.childKey);
        settle(top.key, (1 + (child ?? 0)) / 2);
        stack.pop();
        continue;
      }
      if (top.next >= top.expanded.length) {
        // Every parent coefficient is in: average them, halve, memoise and
        // unwind, exactly as the recursive return did.
        const value = top.gathered.reduce((total, v) => total + v, 0) / 2;
        settle(top.key, value);
        stack.pop();
        continue;
      }
      const parentId = at(top.expanded, top.next);
      const childKey = pairMemoKey(parentId, top.other);
      const childCached = this.memo.get(childKey);
      if (childCached !== undefined) {
        top.gathered.push(childCached);
        top.next += 1;
      } else if (this.running.has(childKey)) {
        // The recursive guard: the walk came back to a pair it is already
        // resolving, so the pedigree loops. This edge contributes 0, the
        // cycle is flagged, and the ancestor pair still settles first —
        // exactly the recursion's unwind.
        this.cycle = true;
        top.gathered.push(0);
        top.next += 1;
      } else {
        // Descend now, but leave this edge's contribution to be read from
        // the memo once the pair has settled, as in the recursive return.
        push(parentId, top.other);
      }
    }
    // The root was pushed first and settles last, so its value is the
    // memoised coefficient the recursion would have returned to the caller.
    const settled = this.memo.get(key);
    if (settled === undefined) {
      throw new Error(`Kinship ${key} was never settled`);
    }
    return settled;
  }

  /**
   * How many generations above the top of the pedigree a person sits.
   *
   * Used to decide which side of a pair to expand: expanding an ancestor of the
   * other person loses the direct path between them.
   *
   * Iterative post-order over the same parent edges the recursive walk took:
   * a pedigree can chain thousands of parents, and the recursion overflowed
   * the call stack on a 5000-deep chain (the depth descent is as deep as the
   * pedigree). Each frame holds the parent depths already resolved for its
   * person; an edge to a person still on the stack (a cycle) contributes 0
   * without memoising, exactly as the recursive running-set guard did, so
   * the ancestor settles first. The pending edge into a pushed parent is not
   * consumed until that parent settles — the settled value is then read back
   * from the memo — so parent contributions arrive in the same order the
   * recursion's `Math.max(...parents.map(depthOf))` evaluated them, and the
   * unwind order (hence every settled depth, cycle included) is identical.
   * Memoisation is unchanged: a settled depth is read back, never recomputed,
   * and `depthRunning` still holds exactly the ids on the stack.
   */
  private depthOf(id: string): number {
    const cached = this.depths.get(id);
    if (cached !== undefined) return cached;
    if (this.depthRunning.has(id)) return 0;
    type Frame = { id: string; parents: string[]; next: number; parentDepths: number[] };
    const stack: Frame[] = [];
    const push = (parentId: string): void => {
      this.depthRunning.add(parentId);
      stack.push({
        id: parentId,
        parents: this.parents.get(parentId) ?? [],
        next: 0,
        parentDepths: [],
      });
    };
    push(id);
    while (stack.length) {
      const frame = at(stack, stack.length - 1);
      if (frame.next >= frame.parents.length) {
        // Post-order settle, as the recursive return did: no recorded
        // parents (a founder, or an id never in the pedigree) settles at 0,
        // otherwise one above the deepest parent.
        const depth = frame.parentDepths.length
          ? 1 + Math.max(...frame.parentDepths)
          : 0;
        this.depthRunning.delete(frame.id);
        this.depths.set(frame.id, depth);
        stack.pop();
        continue;
      }
      const parentId = at(frame.parents, frame.next);
      const parentCached = this.depths.get(parentId);
      if (parentCached !== undefined) {
        frame.parentDepths.push(parentCached);
        frame.next += 1;
      } else if (this.depthRunning.has(parentId)) {
        // The recursive guard: a back-edge to a person still being resolved
        // contributes 0 and is not memoised, so that person settles first.
        frame.parentDepths.push(0);
        frame.next += 1;
      } else {
        // Descend now, but leave this edge's contribution to be read from
        // the memo once the parent has settled, as in the recursive return.
        push(parentId);
      }
    }
    // The root was pushed first and settles last, so its depth is the memoised
    // value the recursion would have returned to its caller.
    const settled = this.depths.get(id);
    if (settled === undefined) {
      throw new Error(`Depth of ${id} was never settled`);
    }
    return settled;
  }

  parentsOf(id: string): string[] | undefined {
    return this.parents.get(id);
  }

  inbreedingOf(id: string): number {
    const [mother, father] = this.parents.get(id) ?? [];
    if (!mother || !father) return 0;
    return this.of(mother, father);
  }
}

/**
 * Reusable pairwise kinship, for comparing a drawn pedigree with genotype
 * estimates. One lookup keeps the coefficients memoised across pairs.
 */
export interface KinshipLookup {
  /** φ(a, b), or null when the pedigree loops and the value is ill-defined. */
  of(a: string, b: string): number | null;
  readonly cycle: boolean;
}

export function kinshipLookup(persons: PersonLike[]): KinshipLookup {
  const kinship = new Kinship(persons);
  return {
    of(a: string, b: string) {
      const value = kinship.of(a, b);
      return kinship.hasCycle ? null : value;
    },
    get cycle() {
      return kinship.hasCycle;
    },
  };
}

/**
 * Consanguinity for every person in the pedigree.
 *
 * `alleleFreqQ` is the founder allele frequency the solver was given; it turns a
 * coefficient into the size of the recessive contribution the model leaves out.
 */
export function consanguinityReport(
  persons: PersonLike[],
  options: { alleleFreqQ: number } = { alleleFreqQ: 0 },
): Consanguinity[] {
  const kinship = new Kinship(persons);
  const q = Number.isFinite(options.alleleFreqQ) && options.alleleFreqQ > 0 ? options.alleleFreqQ : 0;

  // Reachability over the recorded parent graph: who a person descends from,
  // themselves included. Used to answer "do these parents share ancestry?"
  // without trusting a floating-point coefficient: φ is a sum of powers of
  // two, and on a deep enough pedigree (the repo's 5000-deep tests reach it)
  // it underflows to exactly 0 even though the ancestry is unmistakably shared.
  const byId = new Map(persons.map((person) => [person.id, person]));
  const ancestry = (id: string): Set<string> => {
    const seen = new Set<string>([id]);
    const stack = [id];
    while (stack.length) {
      const current = stack.pop();
      if (current === undefined) break;
      const person = byId.get(current);
      if (!person) continue;
      for (const parentId of [person.mother_id, person.father_id]) {
        if (typeof parentId !== 'string' || parentId.length === 0 || seen.has(parentId)) continue;
        seen.add(parentId);
        stack.push(parentId);
      }
    }
    return seen;
  };
  const shareAncestry = (a: string, b: string): boolean => {
    if (a === b) return true;
    const fromA = ancestry(a);
    for (const id of ancestry(b)) if (fromA.has(id)) return true;
    return false;
  };

  // Every coefficient is computed before any of them is reported. A cycle is
  // discovered partway through the recursion, so reporting as we go would give
  // the people walked before the loop a number and the people walked after it a
  // refusal — the same pedigree answered two ways, depending on array order.
  const computed = persons.map((person) => {
    const parents = kinship.parentsOf(person.id) ?? [];
    return {
      individualId: person.id,
      inbreeding: kinship.inbreedingOf(person.id),
      parents: parents.length,
      mother: parents[0],
      father: parents[1],
    };
  });

  return computed.map((row) => ({
    individualId: row.individualId,
    inbreeding: kinship.hasCycle ? null : row.inbreeding,
    parentsRelated:
      !kinship.hasCycle &&
      row.parents >= 2 &&
      (row.inbreeding > 0 ||
        (row.mother !== undefined && row.father !== undefined
          ? shareAncestry(row.mother, row.father)
          : false)),
    extraRecessiveRisk: kinship.hasCycle ? null : row.inbreeding * q,
    parents: row.parents,
    cycle: kinship.hasCycle,
  }));
}

/** How a coefficient is put into words. Never a verdict, never a risk. */
export function describeConsanguinity(entry: Consanguinity): string {
  if (entry.cycle) {
    return 'The pedigree contains a loop, so the inbreeding coefficient cannot be computed';
  }
  if (entry.parents < 2) {
    // One recorded parent, or none: there is no pair to have shared ancestry.
    return entry.parents === 0
      ? 'No parents are recorded for this person'
      : 'Only one parent is recorded, so no pair can share ancestry';
  }
  if (!entry.parentsRelated) {
    return 'No shared ancestry is recorded for these parents';
  }
  return `The parents share an ancestor, so F = ${entry.inbreeding?.toFixed(4)}`;
}
