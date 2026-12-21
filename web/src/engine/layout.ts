import type { Person } from '../types/genetics';
import { pairMemoKey } from './relationships';
import { at } from '../utils/at';

export interface Point {
  x: number;
  y: number;
}

export interface LayoutResult {
  positions: Record<string, Point>;
  generationCount: number;
}

const NODE_GAP = 92;
const UNIT_GAP = 96;
/** Vertical distance between generation rows. */
export const ROW_HEIGHT = 152;
/** The y of generation 0's node centres; every row sits ROW_HEIGHT below. */
export const ROW_ORIGIN_Y = 92;

/** The node-centre y of a generation row. Canvas labels must use this too. */
export function rowY(generation: number): number {
  return ROW_ORIGIN_Y + generation * ROW_HEIGHT;
}

function romanValue(label: string): number | null {
  const match = /^([IVX]+)-\d+$/.exec(label.trim());
  const prefix = match?.[1];
  if (!prefix) return null;
  const values: Record<string, number> = { I: 1, V: 5, X: 10 };
  let total = 0;
  for (let i = 0; i < prefix.length; i += 1) {
    const current = values[at(prefix, i)] ?? 0;
    // The lookahead is genuinely optional at the last character.
    const nextChar = prefix[i + 1];
    const next = nextChar === undefined ? 0 : (values[nextChar] ?? 0);
    total += next && next > current ? -current : current;
  }
  return total > 0 ? total - 1 : null;
}

export function computeGenerations(persons: Person[]): Map<string, number> {
  const byId = new Map(persons.map((p) => [p.id, p]));
  const memo = new Map<string, number>();
  const visiting = new Set<string>();

  const parentsOf = (id: string): string[] => {
    const p = byId.get(id);
    return [p?.mother_id, p?.father_id].filter(
      (pid): pid is string => Boolean(pid) && byId.has(pid as string),
    );
  };
  const settle = (id: string, parentDepths: number[]): void => {
    const p = byId.get(id);
    const inherited = parentDepths.length ? 1 + Math.max(...parentDepths) : 0;
    // A stored or imported generation is an array index downstream, so a
    // fractional or negative value (a hand-edited file, an old tab) must not
    // reach the layout: unitsByGen[1.5] is undefined and the chart would throw.
    // The row is also clamped to the pedigree size: `generation: 1e9` in a file
    // would otherwise make layoutPedigree allocate a billion empty rows.
    const explicit =
      typeof p?.generation === 'number' && Number.isFinite(p.generation)
        ? Math.min(persons.length, Math.max(0, Math.round(p.generation)))
        : 0;
    const fromLabel = p ? romanValue(p.label) ?? 0 : 0;
    const value = Math.min(persons.length, Math.max(inherited, explicit, fromLabel));
    visiting.delete(id);
    memo.set(id, value);
  };

  // Iterative post-order over the same parent edges the recursive `depth`
  // walked: a stored or QuickAdded pedigree can chain thousands of parents,
  // and recursion overflowed the stack in render. Each frame holds the
  // parent depths already resolved for its person; an edge to a person
  // still on the stack (a cycle) contributes 0 without memoising, exactly
  // as the recursive visiting guard did. The pending edge into a pushed
  // parent is not consumed until that parent settles, so `parentDepths`
  // stays in parent order: depth is max() anyway, but the settled value is
  // read back from memo rather than from whichever frame happens to be
  // unwinding, which keeps cycle unwind order identical to the recursion.
  type Frame = { id: string; parents: string[]; next: number; parentDepths: number[] };
  for (const start of persons) {
    if (memo.has(start.id)) continue;
    const stack: Frame[] = [];
    const push = (id: string): void => {
      visiting.add(id);
      stack.push({ id, parents: parentsOf(id), next: 0, parentDepths: [] });
    };
    push(start.id);
    while (stack.length) {
      const frame = at(stack, stack.length - 1);
      if (frame.next >= frame.parents.length) {
        settle(frame.id, frame.parentDepths);
        stack.pop();
        continue;
      }
      const parentId = at(frame.parents, frame.next);
      const cached = memo.get(parentId);
      if (cached !== undefined) {
        frame.parentDepths.push(cached);
        frame.next += 1;
      } else if (visiting.has(parentId)) {
        // The recursive guard: a cycling edge contributes 0 and is not
        // memoised, so the ancestor on the stack settles first.
        frame.parentDepths.push(0);
        frame.next += 1;
      } else {
        // Descend now, but leave this edge's contribution to be read from
        // memo once the parent has settled, as in the recursive return.
        push(parentId);
      }
    }
  }
  return memo;
}

export function findPartners(
  persons: Person[],
  extra?: Array<[string, string]>,
): Map<string, string> {
  const byId = new Map(persons.map((p) => [p.id, p]));
  const partners = new Map<string, string>();
  // Couples with a shared child define the primary layout pair first; extra
  // links are used only for people who would otherwise be unpaired.
  for (const p of persons) {
    if (!p.mother_id || !p.father_id) continue;
    if (!byId.has(p.mother_id) || !byId.has(p.father_id)) continue;
    // A parent can have children with more than one partner. Pair only when
    // both are free, and always both ways: a one-sided entry is not an
    // involution, so layout could draw the already-paired parent with the
    // newcomer and split the real couple, depending on persons order.
    if (partners.has(p.mother_id) || partners.has(p.father_id)) continue;
    partners.set(p.mother_id, p.father_id);
    partners.set(p.father_id, p.mother_id);
  }
  if (extra) {
    for (const [a, b] of extra) {
      if (a === b || !byId.has(a) || !byId.has(b)) continue;
      // An extra link must not claim an already-paired partner, or it would
      // split a couple the shared-child pass formed.
      if (partners.has(a) || partners.has(b)) continue;
      partners.set(a, b);
      partners.set(b, a);
    }
  }
  return partners;
}

/** A layout unit: one person, or a couple placed side by side. */
interface LayoutUnit {
  members: string[];
}

/**
 * Order units so each twin pair sits side by side.
 *
 * The co-twin unit is pulled immediately after its twin's unit. Two lookups
 * (member id → unit, unit → its place in `ordered`) replace the scan of every
 * unit for every unit; when several members have twins, the earliest
 * still-unplaced unit in `ordered` wins, exactly as the old scan did.
 */
export function twinAdjacentOrder<T extends LayoutUnit>(
  ordered: T[],
  twinOf: (id: string) => string | null | undefined,
): T[] {
  const unitByMember = new Map<string, T>();
  const rank = new Map<T, number>();
  ordered.forEach((unit, index) => {
    rank.set(unit, index);
    for (const member of unit.members) {
      if (!unitByMember.has(member)) unitByMember.set(member, unit);
    }
  });
  const placed = new Set<T>();
  const result: T[] = [];
  for (const unit of ordered) {
    if (placed.has(unit)) continue;
    result.push(unit);
    placed.add(unit);
    let twinUnit: T | undefined;
    let twinRank = Number.POSITIVE_INFINITY;
    for (const member of unit.members) {
      const twinId = twinOf(member);
      if (!twinId) continue;
      const candidate = unitByMember.get(twinId);
      if (!candidate || placed.has(candidate)) continue;
      const at = rank.get(candidate) ?? Number.POSITIVE_INFINITY;
      if (at < twinRank) {
        twinUnit = candidate;
        twinRank = at;
      }
    }
    if (twinUnit) {
      result.push(twinUnit);
      placed.add(twinUnit);
    }
  }
  return result;
}

export function layoutPedigree(
  persons: Person[],
  extraCouples?: Array<[string, string]>,
): LayoutResult {
  const generations = computeGenerations(persons);
  const partners = findPartners(persons, extraCouples);
  const byId = new Map(persons.map((p) => [p.id, p]));
  const maxGen = persons.length ? Math.max(...persons.map((p) => generations.get(p.id) ?? 0)) : 0;

  const unitsByGen: { members: string[]; desired: number }[][] = Array.from(
    { length: maxGen + 1 },
    () => [],
  );

  const used = new Set<string>();
  for (const p of persons) {
    if (used.has(p.id)) continue;
    const gen = generations.get(p.id) ?? 0;
    const partnerId = partners.get(p.id);
    const partner = partnerId ? byId.get(partnerId) : undefined;
    const members = [p.id];
    used.add(p.id);
    if (
      partner &&
      !used.has(partner.id) &&
      (generations.get(partner.id) ?? 0) === gen
    ) {
      members.push(partner.id);
      used.add(partner.id);
    }
    // Male partner on the left in each couple.
    members.sort((a, b) => {
      const sexRank = (id: string) => {
        const sex = byId.get(id)?.sex;
        return sex === 'Male' ? 0 : sex === 'Female' ? 1 : 2;
      };
      return sexRank(a) - sexRank(b);
    });
    at(unitsByGen, gen).push({ members, desired: Number.NaN });
  }

  // A null prototype, because a person id is user data: `__proto__` would
  // otherwise set the object's prototype instead of a position, and the SVG
  // would read NaN for its geometry.
  const positions: Record<string, Point> = Object.create(null);
  const placedCenters = new Map<string, number>();

  const childIndexByParents = new Map<string, number>();
  const siblingCount = new Map<string, number>();
  for (const p of persons) {
    if (!p.mother_id || !p.father_id) continue;
    const key = pairMemoKey(p.mother_id, p.father_id);
    siblingCount.set(key, (siblingCount.get(key) ?? 0) + 1);
  }

  for (let gen = 0; gen <= maxGen; gen += 1) {
    const units = at(unitsByGen, gen);
    for (const unit of units) {
      const parentXs: number[] = [];
      for (const id of unit.members) {
        const p = byId.get(id);
        for (const parentId of [p?.mother_id, p?.father_id]) {
          if (!parentId) continue;
          const center = placedCenters.get(parentId);
          if (center !== undefined) parentXs.push(center);
        }
      }
      if (parentXs.length) {
        unit.desired = parentXs.reduce((a, b) => a + b, 0) / parentXs.length;
      }
    }

    // Spread siblings around their parents' centre.
    for (const unit of units) {
      if (!Number.isFinite(unit.desired)) continue;
      // Anchor on the member that actually has parents, whichever partner it is.
      const anchor = unit.members
        .map((id) => byId.get(id))
        .find((person) => person?.mother_id && person?.father_id);
      if (!anchor?.mother_id || !anchor.father_id) continue;
      const key = pairMemoKey(anchor.mother_id, anchor.father_id);
      const count = siblingCount.get(key) ?? 1;
      const index = childIndexByParents.get(key) ?? 0;
      childIndexByParents.set(key, index + 1);
      unit.desired += (index - (count - 1) / 2) * NODE_GAP;
    }

    const ordered = [...units].sort((a, b) => {
      const aVal = Number.isFinite(a.desired) ? a.desired : 1e9;
      const bVal = Number.isFinite(b.desired) ? b.desired : 1e9;
      if (aVal !== bVal) return aVal - bVal;
      return at(a.members, 0).localeCompare(at(b.members, 0));
    });

    // Twin group members stay side by side: after the usual ordering, pull the
    // co-twin's unit immediately after its twin's unit. A map from member id to
    // unit and from unit to its position in `ordered` replaces the scan of
    // every unit for every unit (O(n²) on a wide generation).
    const adjacent = twinAdjacentOrder(ordered, (memberId) => byId.get(memberId)?.twin?.id ?? null);

    let cursor = 0;
    const widths = adjacent.map((u) => (u.members.length - 1) * NODE_GAP);
    for (let i = 0; i < adjacent.length; i += 1) {
      const unit = at(adjacent, i);
      const width = at(widths, i);
      const desiredCenter = Number.isFinite(unit.desired) ? unit.desired : cursor + width / 2;
      // The first unit has nothing to its left, so it sits at its desired
      // centre even when that is negative: a sibling group is centred on the
      // parents' midpoint (a lone parent at 0 with three children desires
      // -92, 0, 92), and clamping to 0 would pin the parent to the leftmost
      // child. UNIT_GAP is only owed between consecutive units.
      const center = i === 0 ? desiredCenter : Math.max(desiredCenter, cursor + width / 2);
      unit.members.forEach((id, index) => {
        const x = center + (index - (unit.members.length - 1) / 2) * NODE_GAP;
        positions[id] = { x, y: rowY(gen) };
        placedCenters.set(id, x);
      });
      cursor = center + width / 2 + UNIT_GAP;
    }
  }

  // Centre the drawing around zero on the x axis.
  const xs = Object.values(positions).map((p) => p.x);
  if (xs.length) {
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const shift = (minX + maxX) / 2;
    for (const p of Object.values(positions)) p.x -= shift;
  }

  return { positions, generationCount: maxGen + 1 };
}

export function ancestorsOf(persons: Person[], id: string): Set<string> {
  const byId = new Map(persons.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const current = stack.pop();
    if (current === undefined) break;
    const p = byId.get(current);
    if (!p) continue;
    for (const parentId of [p.mother_id, p.father_id]) {
      if (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        stack.push(parentId);
      }
    }
  }
  return seen;
}

export function isConsanguineous(persons: Person[], aId: string, bId: string): boolean {
  const a = ancestorsOf(persons, aId);
  const b = ancestorsOf(persons, bId);
  // A direct parent–child union is consanguineous even with no shared ancestor.
  if (a.has(bId) || b.has(aId)) return true;
  for (const id of a) if (b.has(id)) return true;
  return false;
}

export function roman(n: number): string {
  const table: [number, string][] = [
    [10, 'X'],
    [9, 'IX'],
    [5, 'V'],
    [4, 'IV'],
    [1, 'I'],
  ];
  let value = n;
  let out = '';
  for (const [num, sym] of table) {
    while (value >= num) {
      out += sym;
      value -= num;
    }
  }
  return out || 'I';
}

/* ---------- The sheet the chart is drawn on ---------------------------------
 * The drawing surface is a finite rectangle in chart units, not an implicit
 * infinite plane. It is fitted to the pedigree once, then only ever changes
 * when the user asks for more room, so a dragged node can never slide off the
 * paper into blank space.
 */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One press of a grow control adds a whole column or row. */
export const SHEET_STEP_X = 180;
export const SHEET_STEP_Y = ROW_HEIGHT;

export type SheetDirection = 'left' | 'right' | 'up' | 'down';

const snapOut = (value: number, cell: number) => Math.floor(value / cell) * cell;
const snapUp = (value: number, cell: number) => Math.ceil(value / cell) * cell;

/**
 * The smallest whole-cell sheet that holds the pedigree.
 *
 * Snapping keeps the paper a countable size instead of an arbitrary rectangle
 * that changes on every drag.
 */
export function fitSheet(points: Point[]): Rect {
  if (!points.length) {
    return { x: -2 * SHEET_STEP_X, y: 0, width: 4 * SHEET_STEP_X, height: 2 * SHEET_STEP_Y };
  }
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  // Half-cell fit: the initial sheet hugs the pedigree instead of wasting a
  // whole column on rounding. Growth still moves in whole cells.
  const left = snapOut(Math.min(...xs) - 110, SHEET_STEP_X / 2);
  const top = snapOut(Math.min(0, Math.min(...ys) - 96), SHEET_STEP_Y / 2);
  const right = snapUp(Math.max(...xs) + 110, SHEET_STEP_X / 2);
  const bottom = snapUp(Math.max(...ys) + 86, SHEET_STEP_Y / 2);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function unionRect(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

export function rectContains(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

export function growSheet(rect: Rect, direction: SheetDirection): Rect {
  switch (direction) {
    case 'left':
      return { ...rect, x: rect.x - SHEET_STEP_X, width: rect.width + SHEET_STEP_X };
    case 'right':
      return { ...rect, width: rect.width + SHEET_STEP_X };
    case 'up':
      return { ...rect, y: rect.y - SHEET_STEP_Y, height: rect.height + SHEET_STEP_Y };
    default:
      return { ...rect, height: rect.height + SHEET_STEP_Y };
  }
}
