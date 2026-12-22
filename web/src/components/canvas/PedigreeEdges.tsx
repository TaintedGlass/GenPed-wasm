import { useMemo } from 'react';
import type { Person } from '../../types/genetics';
import { isConsanguineous, type Point } from '../../engine/layout';
import { coupleKey, type CoupleEdge } from '../../engine/relationships';
import { at } from '../../utils/at';
import type { ThemeColors } from '../../theme';
import { topOf } from './PedigreeNodes';

interface Couple {
  mother: Person;
  father: Person;
  children: Person[];
}

interface PedigreeEdgesProps {
  persons: Person[];
  positions: Record<string, Point>;
  extraCouples?: CoupleEdge[];
  colors: ThemeColors;
}

/**
 * The union lines under the nodes: one bar per couple (doubled for a
 * consanguineous union), the sibling bus and its drops, and the half-links of
 * a child with only one recorded parent.
 */
export function PedigreeEdges({ persons, positions, extraCouples, colors }: PedigreeEdgesProps) {
  const couples = useMemo(() => {
    const byId = new Map(persons.map((p) => [p.id, p]));
    const map = new Map<string, Couple>();
    const linked = new Set<string>();
    for (const p of persons) {
      if (!p.mother_id || !p.father_id) continue;
      const mother = byId.get(p.mother_id);
      const father = byId.get(p.father_id);
      if (!mother || !father) continue;
      const key = `${mother.id}|${father.id}`;
      const existing = map.get(key);
      if (existing) existing.children.push(p);
      else map.set(key, { mother, father, children: [p] });
      linked.add(coupleKey(mother.id, father.id));
    }
    if (extraCouples) {
      for (const [a, b] of extraCouples) {
        if (a === b) continue;
        const pairKey = coupleKey(a, b);
        if (linked.has(pairKey)) continue;
        const personA = byId.get(a);
        const personB = byId.get(b);
        if (!personA || !personB) continue;
        linked.add(pairKey);
        const mother =
          personA.sex === 'Female' ? personA : personB.sex === 'Female' ? personB : personA;
        const father = mother.id === personA.id ? personB : personA;
        map.set(pairKey, { mother, father, children: [] });
      }
    }
    return [...map.values()];
  }, [persons, extraCouples]);

  /**
   * Which unions are consanguineous, one pass per chart change.
   *
   * `isConsanguineous` walks both partners' ancestor graphs and allocates two
   * sets per call. Computed in the render body it ran for every couple on every
   * pan and drag frame; the key is the same unordered pair key the couple map
   * is built on.
   */
  const consanguineousCouples = useMemo(() => {
    const keys = new Set<string>();
    for (const { mother, father } of couples) {
      if (isConsanguineous(persons, mother.id, father.id)) {
        keys.add(coupleKey(mother.id, father.id));
      }
    }
    return keys;
  }, [couples, persons]);

  const singleParents = useMemo(() => {
    const byId = new Map(persons.map((p) => [p.id, p]));
    return persons
      .map((child) => {
        const hasMother = child.mother_id ? byId.get(child.mother_id) : undefined;
        const hasFather = child.father_id ? byId.get(child.father_id) : undefined;
        if (Boolean(hasMother) === Boolean(hasFather)) return null;
        return { child, parent: hasMother ?? hasFather! };
      })
      .filter((entry): entry is { child: Person; parent: Person } => Boolean(entry));
  }, [persons]);

  return (
    <g aria-hidden="true" pointerEvents="none">
      {couples.map(({ mother, father, children }) => {
        const a = positions[mother.id];
        const b = positions[father.id];
        if (!a || !b) return null;
        const consanguineous = consanguineousCouples.has(coupleKey(mother.id, father.id));
        const midX = (a.x + b.x) / 2;
        const unionY = Math.max(a.y, b.y);
        // A polyline keeps the union readable when partners sit on different
        // rows, as in parent–child or other consanguineous matings.
        const unionPath =
          a.y === b.y
            ? `M ${a.x} ${a.y} L ${b.x} ${b.y}`
            : `M ${a.x} ${a.y} L ${midX} ${a.y} L ${midX} ${b.y} L ${b.x} ${b.y}`;
        const childPoints = children
          .map((c) => ({ person: c, point: positions[c.id] }))
          .filter((c): c is { person: Person; point: Point } => Boolean(c.point))
          .sort((c1, c2) => c1.point.x - c2.point.x);
        if (!childPoints.length) {
          return (
            <g key={`extra-${mother.id}-${father.id}`}>
              {consanguineous ? (
                <>
                  <path d={unionPath} transform="translate(0 -3)" stroke={colors.line} strokeWidth={1.4} fill="none" />
                  <path d={unionPath} transform="translate(0 3)" stroke={colors.line} strokeWidth={1.4} fill="none" />
                </>
              ) : (
                <path d={unionPath} stroke={colors.line} strokeWidth={1.4} fill="none" />
              )}
            </g>
          );
        }
        const busY = Math.min(...childPoints.map((c) => c.point.y)) - 42;
        return (
          <g key={`${mother.id}-${father.id}`}>
            {consanguineous ? (
              <>
                <path d={unionPath} transform="translate(0 -3)" stroke={colors.line} strokeWidth={1.4} fill="none" />
                <path d={unionPath} transform="translate(0 3)" stroke={colors.line} strokeWidth={1.4} fill="none" />
              </>
            ) : (
              <path d={unionPath} stroke={colors.line} strokeWidth={1.4} fill="none" />
            )}
            <line x1={midX} x2={midX} y1={unionY} y2={busY} stroke={colors.line} strokeWidth={1.4} />
            <line
              x1={Math.min(midX, at(childPoints, 0).point.x)}
              x2={Math.max(midX, at(childPoints, childPoints.length - 1).point.x)}
              y1={busY}
              y2={busY}
              stroke={colors.line}
              strokeWidth={1.4}
            />
            {childPoints.map(({ person, point }) => (
              <line
                key={`drop-${person.id}`}
                x1={point.x}
                x2={point.x}
                y1={busY}
                y2={point.y - topOf(person)}
                stroke={colors.line}
                strokeWidth={1.4}
              />
            ))}
          </g>
        );
      })}
      {singleParents.map(({ child, parent }) => {
        const a = positions[parent.id];
        const b = positions[child.id];
        if (!a || !b) return null;
        const busY = b.y - 42;
        return (
          <g key={`single-${child.id}`}>
            <line x1={a.x} x2={a.x} y1={a.y} y2={busY} stroke={colors.line} strokeWidth={1.4} />
            <line x1={a.x} x2={b.x} y1={busY} y2={busY} stroke={colors.line} strokeWidth={1.4} />
            <line x1={b.x} x2={b.x} y1={busY} y2={b.y - topOf(child)} stroke={colors.line} strokeWidth={1.4} />
          </g>
        );
      })}
    </g>
  );
}
