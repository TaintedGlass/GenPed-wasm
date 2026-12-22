import {
  memo,
  useMemo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent,
} from 'react';
import { phenotypeLabel, type Person } from '../../types/genetics';
import { CALL_STATUS_CODE, CALL_STATUS_LABEL, type MarkerOverlay } from '../../types/genomics';
import type { Point } from '../../engine/layout';
import { at } from '../../utils/at';
import type { ThemeColors } from '../../theme';

const NODE_HALF = 21;

/**
 * Split into grapheme clusters and truncate by estimated display width.
 *
 * A CJK character or emoji is roughly twice as wide as a Latin one, and
 * slicing a string by code units can split a multi-codepoint emoji. The budget
 * is expressed in Latin-character widths.
 */
const labelSegmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

function labelGraphemes(text: string): string[] {
  if (labelSegmenter) return Array.from(labelSegmenter.segment(text), (part) => part.segment);
  return Array.from(text);
}

function labelWidth(grapheme: string): number {
  // A combining mark has no width of its own: it decorates a base character.
  // Measuring the whole cluster as 0 made `e` + U+0301 (and every decomposed
  // accented name) weightless, so the label was never truncated and its
  // invisible hit rect collapsed to the 24px floor under a full-width label.
  // Measure the base characters instead; a cluster that is only marks stays 0.
  const base = grapheme.replace(/\p{Mark}/gu, '');
  if (base === '') return 0;
  if (/\p{Extended_Pictographic}/u.test(base)) return 2;
  if (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u.test(base)) {
    return 2;
  }
  return 1;
}

/** Estimated label width in the same Latin-character units as the slot budget. */
function labelDisplayWidth(text: string): number {
  return labelGraphemes(text).reduce((sum, grapheme) => sum + labelWidth(grapheme), 0);
}

export function truncateLabel(label: string, budget: number): string {
  const parts = labelGraphemes(label);
  let used = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const width = labelWidth(at(parts, index));
    if (used + width > budget) {
      if (index === 0) return `${at(parts, 0)}…`;
      let cut = index;
      let kept = used;
      while (cut > 1 && kept + 1 > budget) {
        cut -= 1;
        kept -= labelWidth(at(parts, cut));
      }
      return `${parts.slice(0, cut).join('')}…`;
    }
    used += width;
  }
  return label;
}

function shapeFor(person: Person, fill: string, colors: ThemeColors) {
  const strokeProps = {
    stroke: colors.ink,
    strokeWidth: 1.7,
    fill,
    className: 'node-shape',
    // The phenotype is also a data attribute, so a forced-colours stylesheet
    // can tell affected, unaffected and unknown apart by fill vs open vs dashed
    // even when every author colour has been replaced by a system colour.
    'data-phenotype':
      person.affected === null ? 'unknown' : person.affected ? 'affected' : 'unaffected',
    // A phenotype that was never recorded is drawn with a dashed outline. It is a
    // shape difference, not a colour one, so it survives greyscale and colour
    // blindness, and it cannot be mistaken for "unaffected".
    ...(person.affected === null ? { strokeDasharray: '5 3' } : {}),
  };

  if (person.sex === 'Male') {
    return <rect x={-18} y={-20} width={36} height={40} rx={0.5} {...strokeProps} />;
  }
  if (person.sex === 'Female') {
    return <circle cx={0} cy={0} r={20.5} {...strokeProps} />;
  }
  return <path d="M0 -23 L23 0 L0 23 L-23 0 Z" {...strokeProps} />;
}

/** How far the shape reaches above its centre, for an edge that must stop at it. */
export function topOf(person: Person): number {
  return person.sex === 'Unknown' ? 23 : 21;
}

interface PedigreeNodeProps {
  person: Person;
  position: Point;
  colors: ThemeColors;
  selected: boolean;
  roving: boolean;
  evidenceRole?: string;
  conflicting: boolean;
  overlay: MarkerOverlay['byIndividual'][string] | null;
  markerId: string | null;
  twinZygosity: string | null;
  twinLabel: string | null;
  labelText: string;
  labelFontSize: number;
  labelOpacity: number;
  registerRef: (element: SVGGElement | null) => void;
  onPointerDown: (event: PointerEvent<SVGGElement>, id: string) => void;
  onClick: (event: ReactMouseEvent<SVGGElement>, id: string) => void;
  onKeyDown: (event: ReactKeyboardEvent<SVGGElement>, id: string) => void;
  onContextMenu?: (event: ReactMouseEvent<SVGGElement>, id: string) => void;
}

/**
 * One person's node, memoized.
 *
 * A pan changes the viewBox and a drag changes one person's position, so
 * reconciling every node's subtree on each pointer frame is pure waste. Every
 * prop is a primitive or a stable identity (the person and position objects,
 * the theme colours, the per-node ref callback and the event handlers), so
 * `memo` skips every node the gesture did not touch.
 */
const PedigreeNode = memo(function PedigreeNode({
  person,
  position,
  colors,
  selected,
  roving,
  evidenceRole,
  conflicting,
  overlay,
  markerId,
  twinZygosity,
  twinLabel,
  labelText,
  labelFontSize,
  labelOpacity,
  registerRef,
  onPointerDown,
  onClick,
  onKeyDown,
  onContextMenu,
}: PedigreeNodeProps) {
  const affected = person.affected === true;
  const unknownPhenotype = person.affected === null;
  // Shaded = affected, open = unaffected, dashed outline = phenotype not
  // recorded, open with a centre dot = known carrier. The dot cannot be
  // used for "unknown" because it already means carrier, which is why
  // unknown is a dashed outline and not a fourth fill.
  const fill = affected ? colors.ink : colors.paper;
  const twinText = twinZygosity
    ? twinZygosity === 'TW'
      ? `, twin of ${twinLabel}`
      : `, ${twinZygosity} twin of ${twinLabel}`
    : '';
  const markerText = markerId !== null
    ? `, ${markerId}: ${
        overlay
          ? overlay.genotype
            ? `genotype ${overlay.genotype.split('').join('/')}`
            : CALL_STATUS_LABEL[overlay.status]
          : 'no record'
      }`
    : '';
  // The label font is counter-scaled with the chart, so the hit rect follows
  // the same factor as the drawn text.
  const labelHitWidth = Math.max(
    24,
    labelDisplayWidth(labelText) * 6.4 * (labelFontSize / 12),
  );

  return (
    <g
      transform={`translate(${position.x} ${position.y})`}
      className={`ped-node ${evidenceRole ? 'has-evidence-role' : ''} ${selected ? 'is-target' : ''}`}
      data-evidence-role={evidenceRole}
      role="button"
      tabIndex={roving ? 0 : -1}
      ref={registerRef}
      aria-label={`${person.label}, ${person.sex}, ${phenotypeLabel(person)}${
        person.obligate_carrier ? ', known carrier' : ''
      }${person.deceased ? ', deceased' : ''}${twinText}${markerText}`}
      aria-pressed={selected}
      aria-haspopup={onContextMenu ? 'menu' : undefined}
      onPointerDown={(event) => onPointerDown(event, person.id)}
      onClick={(event) => onClick(event, person.id)}
      onKeyDown={(event) => onKeyDown(event, person.id)}
      onContextMenu={onContextMenu ? (event) => onContextMenu(event, person.id) : undefined}
    >
      <title>
        {person.label} · {person.sex.toLowerCase()} · {phenotypeLabel(person)}
        {person.deceased ? ' · deceased' : ''}
        {twinText}
        {markerId !== null
          ? ` · ${markerId}: ${
              overlay ? (overlay.genotype ?? CALL_STATUS_LABEL[overlay.status]) : 'no record'
            }`
          : ''}
      </title>
      {conflicting && (
        <g data-export="exclude" pointerEvents="none">
          <circle r={NODE_HALF + 8} fill="none" stroke={colors.alert} strokeWidth={2.2} />
          <circle cx={NODE_HALF + 4} cy={-NODE_HALF - 4} r={8.5} fill={colors.alert} />
          <text
            x={NODE_HALF + 4}
            y={-NODE_HALF - 0.8}
            textAnchor="middle"
            fontSize={11}
            fontWeight={700}
            fill={colors.onAlert}
          >
            !
          </text>
        </g>
      )}
      {selected && (
        <circle
          r={NODE_HALF + 13}
          fill="none"
          stroke={colors.accent}
          strokeWidth={2}
          data-export="exclude"
          pointerEvents="none"
        />
      )}
      {shapeFor(person, fill, colors)}
      {twinZygosity && (
        <g pointerEvents="none">
          <rect
            x={NODE_HALF - 8}
            y={-NODE_HALF - 18}
            width={26}
            height={15}
            rx={4}
            fill={colors.paper}
            stroke={colors.ink}
            strokeWidth={1}
          />
          <text
            x={NODE_HALF + 5}
            y={-NODE_HALF - 6}
            textAnchor="middle"
            fontSize={11}
            fontWeight={600}
            fill={colors.ink}
          >
            {twinZygosity}
          </text>
        </g>
      )}
      {unknownPhenotype && (
        <text
          x={0}
          y={4}
          textAnchor="middle"
          fontSize={11}
          fill={colors.muted}
          pointerEvents="none"
        >
          ?
        </text>
      )}
      {person.obligate_carrier && !affected && (
        <circle cx={0} cy={0} r={4.6} fill={colors.ink} pointerEvents="none" />
      )}
      {person.deceased && (
        <line
          x1={-NODE_HALF - 2}
          y1={NODE_HALF + 2}
          x2={NODE_HALF + 2}
          y2={-NODE_HALF - 2}
          stroke={colors.ink}
          strokeWidth={1.7}
          pointerEvents="none"
        />
      )}
      {selected && (
        <g pointerEvents="none">
          <line x1={-52} y1={-44} x2={-27} y2={-19} stroke={colors.accent} strokeWidth={1.8} />
          <path d="M-27 -19 L-38 -22 L-30 -30 Z" fill={colors.accent} />
        </g>
      )}
      {/*
        The name is the obvious click target, but the text itself is not
        hittable: an invisible rect limited to the label's own width makes the
        label part of the node's hit area without stealing a neighbour's.
      */}
      {labelText ? (
        <rect
          x={-labelHitWidth / 2}
          y={32}
          width={labelHitWidth}
          height={18}
          fill="none"
          pointerEvents="all"
          data-export="exclude"
        />
      ) : null}
      <text
        x={0}
        y={45}
        textAnchor="middle"
        fontSize={labelFontSize}
        fontFamily="var(--sans, ui-sans-serif, system-ui, 'Segoe UI Symbol', 'Apple Symbols', 'Public Sans', 'DejaVu Sans', 'Noto Sans', sans-serif)"
        fill={colors.inkSoft}
        opacity={labelOpacity}
        pointerEvents="none"
      >
        {labelText}
      </text>
      {markerId !== null && (
        <g pointerEvents="none" data-export="include">
          <rect
            x={-27}
            y={51}
            width={54}
            height={15}
            rx={4}
            className={`overlay-pill overlay-${overlay ? overlay.status : 'Absent'}`}
          />
          <text
            x={0}
            y={62}
            textAnchor="middle"
            fontSize={11}
            fontWeight={600}
            fontFamily="var(--sans, ui-sans-serif, system-ui, 'Segoe UI Symbol', 'Apple Symbols', 'Public Sans', 'DejaVu Sans', 'Noto Sans', sans-serif)"
            fill={colors.ink}
          >
            {overlay
              ? overlay.genotype
                ? overlay.genotype.split('').join('/')
                : CALL_STATUS_CODE[overlay.status]
              : 'n/r'}
          </text>
        </g>
      )}
    </g>
  );
});

export interface PedigreeNodesProps {
  persons: Person[];
  positions: Record<string, Point>;
  colors: ThemeColors;
  selectedId: string | null;
  evidenceRoles: Record<string, string>;
  conflictIds: string[];
  showConflicts: boolean;
  markerOverlay: MarkerOverlay | null;
  rovingId: string | null;
  labelSlots: Map<string, number>;
  labelFontSize: number;
  labelOpacity: number;
  registerNodeRef: (id: string) => (element: SVGGElement | null) => void;
  onPointerDown: (event: PointerEvent<SVGGElement>, id: string) => void;
  onClick: (event: ReactMouseEvent<SVGGElement>, id: string) => void;
  onKeyDown: (event: ReactKeyboardEvent<SVGGElement>, id: string) => void;
  onContextMenu?: (event: ReactMouseEvent<SVGGElement>, id: string) => void;
}

/** Every person's node, drawn on top of the edges. */
export function PedigreeNodes({
  persons,
  positions,
  colors,
  selectedId,
  evidenceRoles,
  conflictIds,
  showConflicts,
  markerOverlay,
  rovingId,
  labelSlots,
  labelFontSize,
  labelOpacity,
  registerNodeRef,
  onPointerDown,
  onClick,
  onKeyDown,
  onContextMenu,
}: PedigreeNodesProps) {
  const conflictSet = new Set(showConflicts ? conflictIds : []);
  const personById = useMemo(() => new Map(persons.map((p) => [p.id, p])), [persons]);
  return (
    <g>
      {persons.map((person) => {
        const position = positions[person.id];
        if (!position) return null;
        // A badge only when the link is mutual: a dangling or one-sided link
        // is a data problem the inspector and the solver warnings report.
        const twin = person.twin ? personById.get(person.twin.id) : undefined;
        const twinZygosity =
          twin && twin.twin?.id === person.id ? person.twin?.zygosity ?? 'TW' : null;
        const labelSlot = labelSlots.get(person.id) ?? 24;
        return (
          <PedigreeNode
            key={person.id}
            person={person}
            position={position}
            colors={colors}
            selected={selectedId === person.id}
            roving={person.id === rovingId}
            evidenceRole={evidenceRoles[person.id]}
            conflicting={conflictSet.has(person.id)}
            overlay={markerOverlay ? (markerOverlay.byIndividual[person.id] ?? null) : null}
            markerId={markerOverlay ? markerOverlay.markerId : null}
            twinZygosity={twinZygosity}
            twinLabel={twin?.label ?? null}
            labelText={truncateLabel(person.label, labelSlot)}
            labelFontSize={labelFontSize}
            labelOpacity={labelOpacity}
            registerRef={registerNodeRef(person.id)}
            onPointerDown={onPointerDown}
            onClick={onClick}
            onKeyDown={onKeyDown}
            onContextMenu={onContextMenu}
          />
        );
      })}
    </g>
  );
}
