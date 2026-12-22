import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent,
  type RefObject,
} from 'react';
import { phenotypeLabel, type Person } from '../types/genetics';
import { CALL_STATUS_CODE, CALL_STATUS_LABEL, type MarkerOverlay } from '../types/genomics';
import {
  computeGenerations,
  fitSheet,
  isConsanguineous,
  roman,
  rowY,
  type Point,
  type Rect,
} from '../engine/layout';
import { coupleKey, type CoupleEdge } from '../engine/relationships';
import { MAX_ZOOM, clampZoom } from '../engine/zoom';
import { at } from '../utils/at';
import { useThemeColors, type ThemeColors } from '../theme';
import { IconSearch, IconZoomIn, IconZoomOut } from './icons';

interface Props {
  persons: Person[];
  positions: Record<string, Point>;
  selectedId: string | null;
  evidenceRoles?: Record<string, string>;
  conflictIds: string[];
  showConflicts: boolean;
  onSelect: (id: string | null) => void;
  onMove: (id: string, x: number, y: number) => void;
  /** The finite sheet the chart is drawn on. `null` means "fit the cast". */
  sheet: Rect | null;
  extraCouples?: CoupleEdge[];
  svgRef: RefObject<SVGSVGElement | null>;
  /** Optional external zoom mode control. */
  zoomMode?: boolean;
  onZoomModeChange?: (enabled: boolean) => void;
  /**
   * A selected marker drawn beside each node. Absent means "no record in the
   * dataset", which is a different state from a no-call and is labelled as such.
   */
  markerOverlay?: MarkerOverlay | null;
}

interface Couple {
  mother: Person;
  father: Person;
  children: Person[];
}

const NODE_HALF = 21;
const ZOOM_STEP = 1.35;
const LONG_PRESS_MS = 260;
/** Nodes stay this far inside the sheet, so a shape and its label never clip. */
const INSET_X = 34;
const INSET_TOP = 34;
const INSET_BOTTOM = 64;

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

function truncateLabel(label: string, budget: number): string {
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

function topOf(person: Person): number {
  return person.sex === 'Unknown' ? 23 : 21;
}

/**
 * The key to the drawing. Four marks, one of them the product's signature: a
 * square that is filled, hollow, hollow-dashed or hollow-with-a-dot says what is
 * known about a person without relying on colour.
 */
function keyMarks(colors: ThemeColors) {
  return [
    { id: 'affected', label: 'affected', fill: colors.ink, dash: false },
    { id: 'unaffected', label: 'unaffected', fill: colors.paper, dash: false },
    { id: 'unknown', label: 'not recorded', fill: colors.paper, dash: true },
    { id: 'carrier', label: 'known carrier', fill: colors.paper, dash: false, dot: true },
  ] as const;
}

export function PedigreeKey({ placeholder = false }: { placeholder?: boolean }) {
  const COLORS = useThemeColors();
  const KEY_MARKS = keyMarks(COLORS);
  return (
    <ul
      className={`ped-key ${placeholder ? 'is-placeholder' : ''}`}
      aria-label={placeholder ? undefined : 'Pedigree key'}
      aria-hidden={placeholder || undefined}
    >
      {KEY_MARKS.map((mark) => (
        <li key={mark.id}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <rect
              x="1.5"
              y="1.5"
              width="11"
              height="11"
              fill={mark.fill}
              stroke={COLORS.ink}
              strokeWidth="1.6"
              strokeDasharray={mark.dash ? '3.5 2' : undefined}
            />
            {'dot' in mark && mark.dot ? <circle cx="7" cy="7" r="2.4" fill={COLORS.ink} /> : null}
          </svg>
          {mark.label}
        </li>
      ))}
      <li>
        <svg width="26" height="16" viewBox="0 0 26 16" aria-hidden="true">
          <rect
            x="1"
            y="1"
            width="24"
            height="14"
            rx="3"
            fill={COLORS.paper}
            stroke={COLORS.ink}
            strokeWidth="1.4"
          />
          <text x="13" y="12" textAnchor="middle" fontSize="11" fontWeight="600" fill={COLORS.ink}>
            MZ
          </text>
        </svg>
        twin badge (MZ shares one genotype)
      </li>
      <li className="ped-key-shapes">square male · circle female · diamond sex not recorded · arrow selected person</li>
    </ul>
  );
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
      onPointerDown={(event) => onPointerDown(event, person.id)}
      onClick={(event) => onClick(event, person.id)}
      onKeyDown={(event) => onKeyDown(event, person.id)}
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

export function PedigreeCanvas({
  persons,
  positions: layoutPositions,
  selectedId,
  evidenceRoles = {},
  conflictIds,
  showConflicts,
  onSelect,
  onMove,
  sheet,
  extraCouples,
  svgRef,
  zoomMode: externalZoomMode,
  onZoomModeChange,
  markerOverlay = null,
}: Props) {
  // The drawing follows the theme: same tokens as the stylesheet, read here
  // because an SVG attribute cannot inherit a CSS variable.
  const COLORS = useThemeColors();
  const originalPositions = layoutPositions;
  /** A node dragged in this gesture, painted transiently until pointerup. */
  const [dragPreview, setDragPreview] = useState<{ id: string; x: number; y: number } | null>(null);
  const positions = useMemo(
    () =>
      dragPreview && originalPositions[dragPreview.id]
        ? {
            ...originalPositions,
            [dragPreview.id]: { x: dragPreview.x, y: dragPreview.y },
          }
        : originalPositions,
    [originalPositions, dragPreview],
  );
  const dragFrame = useRef<number | null>(null);
  const drag = useRef<{
    id: string;
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    nextX: number;
    nextY: number;
    moved: boolean;
  } | null>(null);
  /** Set when a pointer gesture already performed the selection. */
  const handledByPointer = useRef(false);
  /** Set when a long-press gesture turned into a chart pan. */
  const panned = useRef(false);
  const pan = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    centerX: number;
    centerY: number;
    scaleX: number;
    scaleY: number;
    viewW: number;
    viewH: number;
    active: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);

  /**
   * `zoom` IS the rendered factor: view width = sheet width / zoom, with no
   * boost multiplied in at render time. The opening factor (the readable
   * floor baked in once, below) replaces this placeholder 1 in an effect as
   * soon as the frame has been measured — see `defaultFactorRef`.
   */
  const [zoom, setZoom] = useState(1);
  const [center, setCenter] = useState<Point | null>(null);
  const [panning, setPanning] = useState(false);
  const [internalZoomMode, setInternalZoomMode] = useState(false);
  /**
   * The chart is one tab stop, not one per person.
   *
   * The roving stop follows the last node focused with the keyboard, then the
   * selection, then the first person. Arrow keys move it between people;
   * Shift+arrows nudge the node's position, which used to be the plain arrow
   * behaviour and made the chart impossible to traverse with Tab.
   *
   * Only keyboard paths write `focusId` (the arrow move below): a pointer
   * focus also fires the node's `onFocus`, and recording that made the tab
   * stop stay on the last clicked node after the selection moved elsewhere —
   * and re-rendered the whole canvas on every node focus. Pointer selection
   * clears `focusId` instead (FIX-C 6): without that, a keyboard focus left
   * over from arrow navigation kept the tab stop on a stale node after the
   * selection moved by mouse. Mouse use moves the selection, and the
   * selection is the fallback below, so Tab lands back on the selected
   * person.
   */
  const [focusId, setFocusId] = useState<string | null>(null);
  const nodeRefs = useRef(new Map<string, SVGGElement>());
  /**
   * One stable ref callback per node. An inline arrow is a new function every
   * render, so React detaches and reattaches every node ref on each render,
   * including every pointermove of a pan or drag.
   */
  const nodeRefCallbacks = useRef(new Map<string, (element: SVGGElement | null) => void>());
  const nodeRef = (id: string) => {
    let callback = nodeRefCallbacks.current.get(id);
    if (!callback) {
      callback = (element) => {
        if (element) nodeRefs.current.set(id, element);
        else nodeRefs.current.delete(id);
      };
      nodeRefCallbacks.current.set(id, callback);
    }
    return callback;
  };
  const rovingId =
    (focusId && persons.some((person) => person.id === focusId) ? focusId : null) ??
    (selectedId && persons.some((person) => person.id === selectedId) ? selectedId : null) ??
    persons[0]?.id ??
    null;
  const focusNode = (id: string) => {
    setFocusId(id);
    nodeRefs.current.get(id)?.focus();
  };
  /** The nearest person in one direction, so an arrow key lands somewhere. */
  const moveNodeFocus = (from: string, dx: number, dy: number) => {
    const origin = positions[from];
    if (!origin) return;
    let best: { id: string; score: number } | null = null;
    for (const person of persons) {
      if (person.id === from) continue;
      const point = positions[person.id];
      if (!point) continue;
      const vx = point.x - origin.x;
      const vy = point.y - origin.y;
      const along = vx * dx + vy * dy;
      if (along <= 0) continue;
      const across = Math.abs(vx * dy - vy * dx);
      const score = along + across * 2;
      if (!best || score < best.score) best = { id: person.id, score };
    }
    if (best) focusNode(best.id);
  };

  /**
   * The latest zoom and center, readable synchronously.
   *
   * Wheel events arrive in bursts faster than React re-renders. Reading the
   * state from the render closure would make every event in a burst compute
   * from the same old zoom, so the burst would count as a single step. The
   * refs are written whenever the view is committed, so events compound.
   *
   * `zoomRef` holds the rendered factor (clamped to the readable range);
   * `defaultFactorRef` holds the captured opening factor for the current
   * chart identity — the value Reset restores exactly. `null` means nothing
   * has been captured yet (the frame has not been measured).
   */
  const zoomRef = useRef(1);
  const centerRef = useRef<Point | null>(null);
  const defaultFactorRef = useRef<number | null>(null);
  const defaultCenterRef = useRef<Point | null>(null);
  const applyView = (nextZoom: number, nextCenter: Point | null) => {
    zoomRef.current = nextZoom;
    centerRef.current = nextCenter;
    setZoom(nextZoom);
    setCenter(nextCenter);
  };

  const zoomMode = externalZoomMode ?? internalZoomMode;
  const setZoomMode = (enabled: boolean) => {
    if (externalZoomMode !== undefined) {
      onZoomModeChange?.(enabled);
    } else {
      setInternalZoomMode(enabled);
    }
  };

  const generations = useMemo(() => computeGenerations(persons), [persons]);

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

  // The sheet the chart sits on. Finite by design: only the grow controls make
  // it bigger, so a dragged node can never wander into an unbounded void and
  // disappear behind the shell.
  //
  // Frozen: the sheet lives in the chart, not in this component's render, so
  // the paper cannot chase the node that is being dragged. `null` means the
  // chart has never been resized — we capture the first fit as a guard, then
  // wait for the outside effect to commit the real sheet. Computed in the
  // state initializer: only the mount-time value is ever consumed, so
  // recomputing it on every drag frame was wasted work.
  const [frozenFit] = useState(() => {
    const points = persons
      .map((p) => layoutPositions[p.id])
      .filter((p): p is Point => Boolean(p));
    return fitSheet(points);
  });
  const box = sheet ?? frozenFit;

  /** Keeps a node, its label and its carrier dot inside the sheet. */
  const clampPoint = (point: Point): Point => ({
    x: Math.min(Math.max(point.x, box.x + INSET_X), box.x + box.width - INSET_X),
    y: Math.min(Math.max(point.y, box.y + INSET_TOP), box.y + box.height - INSET_BOTTOM),
  });

  /**
   * Whether a centre is the default one. `null` means "the sheet centre", and
   * a clamped pan at the zoom-out floor stores that same point explicitly:
   * both are the default view and must compare equal, or the zoom pill reports
   * a phantom deviation and a window resize stops refitting.
   */
  const atSheetCenter = (point: Point | null) => {
    const defaultCenter = defaultCenterRef.current;
    if (point === null) return defaultCenter === null;
    const target = defaultCenter ?? { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    return Math.abs(point.x - target.x) <= 0.5 && Math.abs(point.y - target.y) <= 0.5;
  };

  const conflictSet = new Set(showConflicts ? conflictIds : []);
  const personById = useMemo(() => new Map(persons.map((p) => [p.id, p])), [persons]);
  const maxGen = persons.length ? Math.max(...persons.map((p) => generations.get(p.id) ?? 0)) : 0;

  // How large the sheet actually draws. Measured in a layout effect, before
  // the browser paints, so the first painted viewBox is already the fitted
  // one. Reading it in a passive effect instead painted the unmeasured view
  // first and then shifted the whole chart when the measurement landed.
  const [frame, setFrame] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const read = () => {
      const rect = svg.getBoundingClientRect();
      if (rect.width && rect.height) setFrame({ width: rect.width, height: rect.height });
    };
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(read);
    observer.observe(svg);
    return () => observer.disconnect();
  }, [svgRef]);

  /**
   * The floor on how small a node may draw.
   *
   * Fitting the whole sheet into the frame is right for a small pedigree, but a
   * tall one shrinks its people until the labels are unreadable. Below this
   * on-screen scale the view stops shrinking and lets the finite sheet overflow
   * the frame instead: pan and zoom already exist for that.
   *
   * The floor sits well below 1 (0.6): on a typical desktop viewport a small
   * chart should still open whole and fit the frame, while labels stay legible
   * thanks to the counter-scaling below. Only genuinely tall sheets, where the
   * fit would shrink labels into mush, stop shrinking and let the sheet
   * overflow the frame (pan and zoom then reveal the rest).
   *
   * The protection applies only to the axis that limits the fit. On a phone
   * the sheet is wider than the frame: applied there, the floor held the
   * viewBox at the frame width and cropped the child out of the chart, and
   * the pill read a phantom 122% at the default view. `preserveAspectRatio`
   * already letterboxes a width-bound sheet whole, so it needs no floor.
   *
   * The opening factor is the factor the old zoom state 1 rendered
   * (fit × boost, i.e. 1 whenever the floor engages) — baked into the zoom
   * state itself, so no boost multiplier remains to drift with the frame.
   */
  const MIN_RENDER_SCALE = 0.6;
  const openingFactorFor = (size: { width: number; height: number }) => {
    const fitWidth = size.width / box.width;
    const fitHeight = size.height / box.height;
    if (fitHeight >= fitWidth) return 1;
    const fit = Math.min(fitWidth, fitHeight);
    return fit > 0 && fit < MIN_RENDER_SCALE ? MIN_RENDER_SCALE / fit : 1;
  };

  // The percentage is relative to the captured opening factor, so 100% is the
  // opening view wherever the readable floor put it. The controls stay on
  // screen even at the opening view: hiding them until the view had already
  // changed left keyboard users no way to zoom at all (the wheel and a
  // zoom-mode click were the only other entries).
  const openingFactor = defaultFactorRef.current;
  const zoomPercent = Math.round((zoom / (openingFactor ?? 1)) * 100);

  /**
   * How big a chart unit draws on screen, for label legibility.
   *
   * A wide cast fits by width only, so the render scale can fall far below 1
   * (0.3 at the 26-founder fit on desktop): fixed 12.5-unit labels then draw
   * at ~3.7px and overlap into mush. Counter-scale the label font by
   * 1/scale, clamped to ×2.2 so labels never balloon when zoomed in, and
   * fade a label whose rendered height would still fall under 6px instead
   * of drawing illegible text over its neighbours. At the scale of a normal
   * chart (≥ 1) the factor is exactly 1 and the label is pixel-identical.
   */
  const renderScale = frame ? Math.min(frame.width / box.width, frame.height / box.height) * clampZoom(zoom) : 1;
  const labelFontScale = renderScale > 0 && renderScale < 1 ? Math.min(1 / renderScale, 2.2) : 1;
  const labelFontSize = 12 * labelFontScale;
  const labelOpacity = renderScale > 0 && 12 * renderScale * labelFontScale < 6 ? 0.45 : 1;

  /**
   * How many characters a node's label may keep.
   *
   * Sibling nodes sit as close as 92px apart, and a 24-character label is
   * 279px wide: it used to run over both neighbours. The slot is the gap to
   * the nearest node on the same row, at roughly 6.4px per character at the
   * base font size. The label font is counter-scaled up to 2.2x on a wide or
   * zoomed-out chart (above), so each character is up to 2.2x wider and the
   * budget shrinks by the same factor. The full text stays in the node's
   * <title>.
   */
  const labelSlots = useMemo(() => {
    const slots = new Map<string, number>();
    const points = persons
      .map((person) => ({ id: person.id, point: layoutPositions[person.id] }))
      .filter((entry): entry is { id: string; point: Point } => Boolean(entry.point));
    // Nodes on one row differ by a row height in y, so grouping by y turns the
    // all-pairs gap search into one sort per row: the nearest neighbour on a
    // sorted row is the adjacent entry. The 1px tolerance keeps a hand-dragged
    // node on the row it visually shares.
    const rows: { id: string; x: number }[][] = [];
    let rowY = Number.NaN;
    for (const entry of [...points].sort((a, b) => a.point.y - b.point.y)) {
      const row = rows[rows.length - 1];
      if (!row || Math.abs(entry.point.y - rowY) > 1) {
        rows.push([]);
        rowY = entry.point.y;
      }
      at(rows, rows.length - 1).push({ id: entry.id, x: entry.point.x });
    }
    for (const row of rows) {
      row.sort((a, b) => a.x - b.x);
      for (let index = 0; index < row.length; index += 1) {
        const node = at(row, index);
        const left = index > 0 ? Math.abs(node.x - at(row, index - 1).x) : Infinity;
        const right =
          index < row.length - 1 ? Math.abs(at(row, index + 1).x - node.x) : Infinity;
        const gap = Math.min(left, right);
        // A label is centred on its node, so half of it must fit between the
        // node and the paper edge: a lone node near an edge otherwise gets the
        // full 184-unit slot and draws its label off the sheet, contradicting
        // the inset's "never clip" promise.
        const edge = Math.max(
          0,
          Math.min(node.x - box.x, box.x + box.width - node.x),
        );
        // The selected person gets the whole free width up to the paper edge:
        // the label is being read (or edited) right now, so it should not cut
        // off at the midpoint to a neighbour that may carry a short id.
        const width =
          node.id === selectedId
            ? edge * 2
            : Math.min(Number.isFinite(gap) ? gap : 184, edge * 2);
        slots.set(
          node.id,
          Math.max(6, Math.floor((width - 12) / (6.4 * labelFontScale))),
        );
      }
    }
    return slots;
  }, [labelFontScale, persons, layoutPositions, box, selectedId]);

  /**
   * Capture the opening factor once per chart identity, from the *settled*
   * frame, and freeze it as the default Reset restores.
   *
   * The frame settles after the chart loads (solve chrome appearing, the
   * sheet being committed): a default computed from the live frame at Reset
   * time used a different boost than the opening view had, so Reset never
   * reproduced that view. The capture is therefore redone only when the
   * identity changes — a different cast (mount, preset swap, saved chart;
   * tab switches remount this component) or a different sheet (grow
   * controls, add-person enlargement) — or on a genuine window resize
   * while the user sits at the default view (refit to the new window).
   * Frame churn at a constant window size never redefines the opening
   * view, and while the user has zoomed, a window resize leaves their
   * factor alone.
   */
  const defaultIdentityRef = useRef<string | null>(null);
  // Bumped precisely when the default is (re)captured, so the pill re-derives
  // its percentage and visibility against the new default.
  const [defaultVersion, setDefaultVersion] = useState(0);
  void defaultVersion;

  /**
   * A tall or wide sheet that cannot fit at 1:1 opens on a person instead of
   * the sheet's empty middle (a 999-person chain's centre is blank paper).
   */
  const openingCenterFor = (factor: number): Point | null => {
    if (factor <= 1) return null;
    const target =
      (selectedId ? persons.find((person) => person.id === selectedId) : undefined) ??
      persons.find((person) => positions[person.id]);
    const position = target ? positions[target.id] : undefined;
    if (!position) return null;
    const safe = clampZoom(factor);
    return clampCenter(position, box.width / safe, box.height / safe);
  };

  const applyDefault = (factor: number) => {
    // Sitting at the default view? Follow the (re)captured opening factor.
    // Sitting anywhere else? Leave the user's factor untouched. The initial
    // zoom state 1 is the pre-capture placeholder, so the first capture
    // lands the view on the opening factor directly.
    //
    // `wasAtDefault` must be read BEFORE `defaultFactorRef` is overwritten:
    // compared against the NEW factor after the write, a sitting-at-default
    // user never matches (old factor ≠ new factor whenever the frame
    // changed), so a window resize left the viewBox frozen at the old
    // factor while the pill computed a phantom percentage against the new
    // default. Only the zoomRef===1 sentinel rescued charts whose opening
    // factor was exactly 1.
    const previousDefault = defaultFactorRef.current;
    const wasAtDefault =
      atSheetCenter(centerRef.current) &&
      previousDefault !== null &&
      Math.abs(zoomRef.current - previousDefault) <= 0.001 * Math.max(1, previousDefault);
    // Cap the captured default at MAX_ZOOM: the rendered factor is clamped
    // to MAX_ZOOM, so an uncapped opening factor (a tall sheet whose fit is
    // under MIN_RENDER_SCALE/MAX_ZOOM) would leave default ≠ rendered
    // forever — a phantom zoomed pill at opening, and zoom-in / zoom-mode
    // clicks that clamp back to where the view already is.
    const capped = Math.min(factor, MAX_ZOOM);
    const centerForDefault = openingCenterFor(capped);
    defaultFactorRef.current = capped;
    defaultCenterRef.current = centerForDefault;
    setDefaultVersion((version) => version + 1);
    if (wasAtDefault || zoomRef.current === 1) applyView(clampZoom(capped), centerForDefault);
  };

  useLayoutEffect(() => {
    if (!frame) return;
    const identity = [
      persons.map((person) => person.id).join(','),
      box.x,
      box.y,
      box.width,
      box.height,
    ].join('|');
    if (defaultIdentityRef.current !== identity) {
      defaultIdentityRef.current = identity;
      applyDefault(openingFactorFor(frame));
      // A view kept from the previous chart identity (a preset swap, an undo
      // to a different cast) may be centred off the new sheet and would draw
      // blank until Reset. Clamp the kept centre against the new box.
      const kept = centerRef.current;
      if (kept) {
        const factor = clampZoom(zoomRef.current);
        applyView(factor, clampCenter(kept, box.width / factor, box.height / factor));
      }
      return;
    }
    // Same identity: only a genuine window resize refits, and only from the
    // default view. The frame reading is re-measured at resize time rather
    // than trusted from state, so a resize and the ResizeObserver tick it
    // triggers cannot disagree about the new frame.
    const onResize = () => {
      const svg = svgRef.current;
      if (!svg) return;
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const atDefault =
        atSheetCenter(centerRef.current) &&
        defaultFactorRef.current !== null &&
        Math.abs(zoomRef.current - defaultFactorRef.current) <=
          0.001 * Math.max(1, defaultFactorRef.current);
      if (atDefault) applyDefault(openingFactorFor({ width: rect.width, height: rect.height }));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
    // `openingFactorFor`, `applyDefault` and `applyView` read refs/state
    // setters only; their closures stay current through the refs they read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frame, persons, box, svgRef]);

  // The rendered factor IS the zoom state, so `zoom` needs no boost. A null
  // centre is the sheet centre — the opening view's centre — so Reset
  // (captured factor, null centre) restores the opening viewBox exactly.
  const view = useMemo(() => {
    const factor = clampZoom(zoom);
    const width = box.width / factor;
    const height = box.height / factor;
    const centerX = center?.x ?? box.x + box.width / 2;
    const centerY = center?.y ?? box.y + box.height / 2;
    return {
      x: centerX - width / 2,
      y: centerY - height / 2,
      width,
      height,
    };
  }, [box, zoom, center]);

  const toSvgPoint = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const point = svg.createSVGPoint();
    point.x = clientX;
    point.y = clientY;
    const matrix = svg.getScreenCTM();
    if (!matrix) return { x: 0, y: 0 };
    const result = point.matrixTransform(matrix.inverse());
    return { x: result.x, y: result.y };
  };

  /**
   * The viewport may not leave the sheet. Panning therefore stops at the paper
   * edge instead of drifting into empty space where the chart looks blank.
   */
  const clampCenter = (point: Point, width: number, height: number): Point => {
    const spanX = box.width - width;
    const spanY = box.height - height;
    const x =
      spanX <= 0
        ? box.x + box.width / 2
        : Math.min(Math.max(point.x, box.x + width / 2), box.x + box.width - width / 2);
    const y =
      spanY <= 0
        ? box.y + box.height / 2
        : Math.min(Math.max(point.y, box.y + height / 2), box.y + box.height - height / 2);
    return { x, y };
  };

  /** Where a press on the empty paper started, so a plain click can deselect. */
  const paperPress = useRef<{ x: number; y: number } | null>(null);

  const startPan = (clientX: number, clientY: number, pointerId: number) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    // preserveAspectRatio is `meet`, so the drawing scales uniformly by the
    // smaller ratio; one chart unit is the same number of pixels on both axes.
    const scale = Math.max(view.width / rect.width, view.height / rect.height);
    // A leftover long-press from an earlier gesture must not fire into this
    // one and mark it active after the fact.
    if (pan.current?.timer) clearTimeout(pan.current.timer);
    pan.current = {
      pointerId,
      startX: clientX,
      startY: clientY,
      centerX: view.x + view.width / 2,
      centerY: view.y + view.height / 2,
      scaleX: scale,
      scaleY: scale,
      viewW: view.width,
      viewH: view.height,
      active: false,
      timer: null,
    };
    pan.current.timer = setTimeout(() => {
      if (!pan.current) return;
      // A node drag that already passed its own threshold owns the gesture;
      // a slow drag must not turn into a pan under the pointer.
      if (drag.current?.moved) {
        pan.current = null;
        return;
      }
      pan.current.active = true;
      setPanning(true);
    }, LONG_PRESS_MS);
    try {
      svg.setPointerCapture(pointerId);
    } catch {
      // Pointer capture is a convenience, not a requirement.
    }
  };

  const zoomAtPoint = (point: Point) => {
    // Zoom-mode click: at least 1.8× the opening scale, and at least 1.55×
    // the current factor, so repeated clicks keep magnifying smoothly.
    const opening = defaultFactorRef.current ?? 1;
    const next = clampZoom(Math.max(1.8 * opening, zoomRef.current * 1.55));
    applyView(next, clampCenter(point, box.width / next, box.height / next));
    setZoomMode(false);
  };

  const zoomAtClient = (clientX: number, clientY: number) => {
    zoomAtPoint(toSvgPoint(clientX, clientY));
  };

  /**
   * Zoom around the pointer, keeping the point under the cursor fixed.
   * Used by the mouse wheel, which zooms continuously while it spins.
   *
   * Zoom out stops at MIN_ZOOM: the drawing stays a legible overview rather
   * than shrinking to a speck the user cannot find their way back from.
   */
  const zoomAtClientFactor = (clientX: number, clientY: number, factor: number) => {
    const current = zoomRef.current;
    const next = clampZoom(current * factor);
    const point = toSvgPoint(clientX, clientY);
    // The view currently on screen, from the refs rather than the render
    // closure, so consecutive wheel events in one burst compound correctly.
    // The zoom state is the rendered factor, so current/next are used as-is.
    const currentWidth = box.width / current;
    const currentHeight = box.height / current;
    const currentCenter = centerRef.current ?? {
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
    };
    const fx = (point.x - (currentCenter.x - currentWidth / 2)) / currentWidth;
    const fy = (point.y - (currentCenter.y - currentHeight / 2)) / currentHeight;
    const width = box.width / next;
    const height = box.height / next;
    const x = point.x - fx * width;
    const y = point.y - fy * height;
    applyView(next, clampCenter({ x: x + width / 2, y: y + height / 2 }, width, height));
    setZoomMode(false);
  };

  // The wheel belongs to the chart, not the page, whenever the pointer is
  // over it. A native listener is needed to stop the page scrolling. The
  // handler is kept in a ref and the listener is attached once: re-subscribing
  // on every render churned the DOM for a callback that only reads refs and
  // the latest render's closure.
  const wheelHandler = useRef<(event: WheelEvent) => void>(() => {});
  wheelHandler.current = (event) => {
    event.preventDefault();
    // A zoom mid-gesture would move the viewBox under a drag or pan whose
    // start coordinates are still in the old transform, snapping the node.
    if (drag.current || pan.current) return;
    const factor = Math.exp(-event.deltaY * 0.0016);
    zoomAtClientFactor(event.clientX, event.clientY, factor);
  };
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (event: WheelEvent) => wheelHandler.current(event);
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [svgRef]);

  // A long-press still pending when the canvas unmounts must not fire into a
  // component that is gone: it would set state on an unmounted tree. Pointer
  // up and pointer cancel already clear it; this covers the press-and-vanish
  // case (a tab switch mid-hold).
  useEffect(
    () => () => {
      if (pan.current?.timer) clearTimeout(pan.current.timer);
    },
    [],
  );

  // The zoom-mode prompt promises "Esc to cancel". The shell cancels the
  // toolbar-driven (external) mode, but the chart's own internal zoom mode has
  // no other Escape handler, so keyboard users were stuck in it.
  useEffect(() => {
    if (!zoomMode || externalZoomMode !== undefined) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setInternalZoomMode(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [zoomMode, externalZoomMode]);

  const changeZoom = (factor: number) => {
    const next = clampZoom(zoomRef.current * factor);
    // Already at the zoom limit: writing a clamped centre anyway would make
    // the view look non-default (phantom pill percentage, resize refit
    // disabled) although nothing on screen changed.
    if (next === zoomRef.current) return;
    applyView(
      next,
      centerRef.current
        ? clampCenter(centerRef.current, box.width / next, box.height / next)
        : null,
    );
  };

  const resetZoom = () => {
    // Reset restores the OPENING view: the factor captured when this chart
    // identity loaded, at the sheet centre. `zoom` is the rendered factor
    // itself, so this reproduces the opening viewBox exactly, whatever the
    // frame measures by the time Reset is pressed. (Resetting to zoom
    // state 1 did not: the old model multiplied it by a boost derived from
    // the live frame, and the frame settles after load — banner/solve
    // chrome — so the multiplier at reset differed from the opening one.)
    applyView(clampZoom(defaultFactorRef.current ?? 1), defaultCenterRef.current);
    setZoomMode(false);
  };

  /** Drops any in-flight press, drag or pan without selecting or moving anything. */
  const endGesture = () => {
    if (pan.current?.timer) clearTimeout(pan.current.timer);
    if (dragFrame.current !== null) {
      cancelAnimationFrame(dragFrame.current);
      dragFrame.current = null;
    }
    pan.current = null;
    drag.current = null;
    paperPress.current = null;
    setDragPreview(null);
    setPanning(false);
  };

  const handlePointerDown = (event: PointerEvent<SVGGElement>, id: string) => {
    event.stopPropagation();
    if (zoomMode) return;
    // A secondary button produces no click to clear these one-shot flags, so
    // it must not set them; a new press always starts a fresh gesture.
    // Only the primary pointer drives the gesture: a second finger must not
    // replace the first one's drag or pan.
    if (event.button !== 0 || !event.isPrimary) return;
    handledByPointer.current = false;
    panned.current = false;
    const position = positions[id];
    if (!position) return;
    const local = toSvgPoint(event.clientX, event.clientY);
    drag.current = {
      id,
      pointerId: event.pointerId,
      startX: local.x,
      startY: local.y,
      originX: position.x,
      originY: position.y,
      nextX: position.x,
      nextY: position.y,
      moved: false,
    };
    // A press held on a node becomes a chart pan, the same as on the paper:
    // grabbing "through" the person works while a quick drag still moves them.
    startPan(event.clientX, event.clientY, event.pointerId);
  };

  /** Long-press anywhere on the chart: drag the whole viewport, like a file. */
  const handleCanvasPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0 || !event.isPrimary || zoomMode) return;
    panned.current = false;
    paperPress.current = { x: event.clientX, y: event.clientY };
    startPan(event.clientX, event.clientY, event.pointerId);
  };

  const handlePointerMove = (event: PointerEvent<SVGSVGElement>) => {
    // A move from a second finger must not steer the first finger's gesture.
    const activePointer = pan.current?.pointerId ?? drag.current?.pointerId;
    if (activePointer !== undefined && event.pointerId !== activePointer) return;
    // A pointerup can be missed (release outside the window, lost capture,
    // alt-tab); a move with no button held means the gesture is over, so the
    // node must not keep following the cursor.
    if (event.buttons === 0) {
      endGesture();
      return;
    }
    if (pan.current) {
      const dx = event.clientX - pan.current.startX;
      const dy = event.clientY - pan.current.startY;
      if (!pan.current.active) {
        // A normal click or an early drag is not a pan. Drop the pending pan
        // once the movement is clearly a drag and let the movement below
        // handle it; small moves fall through too, so a node drag tracks from
        // its own 3px threshold instead of snapping after 8px.
        if (Math.hypot(dx, dy) > 8) {
          if (pan.current.timer) clearTimeout(pan.current.timer);
          pan.current = null;
          setPanning(false);
        }
      } else {
        panned.current = true;
        // The hold won the gesture: the node stays where it is and the sheet
        // slides under the pointer.
        drag.current = null;
        const nextCenter = clampCenter(
          {
            x: pan.current.centerX - dx * pan.current.scaleX,
            y: pan.current.centerY - dy * pan.current.scaleY,
          },
          pan.current.viewW,
          pan.current.viewH,
        );
        // Keep the synchronous mirror in step: a wheel event right after a pan
        // must zoom around the panned view, not the one before the drag.
        centerRef.current = nextCenter;
        setCenter(nextCenter);
        return;
      }
    }
    if (!drag.current) return;
    const local = toSvgPoint(event.clientX, event.clientY);
    const dx = local.x - drag.current.startX;
    const dy = local.y - drag.current.startY;
    if (Math.hypot(dx, dy) > 3) drag.current.moved = true;
    if (drag.current.moved) {
      // The node drag owns the gesture from its own 3px threshold, so a
      // pending long-press must not activate a pan mid-drag. (The 8px check
      // above only covers the case where the pan is still waiting.)
      if (pan.current && !pan.current.active) {
        if (pan.current.timer) clearTimeout(pan.current.timer);
        pan.current = null;
        setPanning(false);
      }
      const next = clampPoint({
        x: drag.current.originX + dx,
        y: drag.current.originY + dy,
      });
      drag.current.nextX = next.x;
      drag.current.nextY = next.y;
      if (dragFrame.current === null) {
        dragFrame.current = requestAnimationFrame(() => {
          dragFrame.current = null;
          const current = drag.current;
          if (!current) return;
          setDragPreview({ id: current.id, x: current.nextX, y: current.nextY });
        });
      }
    }
  };

  const handlePointerUp = (event: PointerEvent<SVGSVGElement>) => {
    // A second finger lifting must not tear down the first finger's gesture.
    const activePointer = pan.current?.pointerId ?? drag.current?.pointerId;
    if (activePointer !== undefined && event.pointerId !== activePointer) return;
    // A press on the empty paper with no drag and no pan is a click on the
    // background. Pointer capture retargets the native click to the <svg>, so
    // the paper rect's own onClick never sees it; handle it here.
    const press = paperPress.current;
    const wasPan = Boolean(pan.current?.active);
    if (
      press &&
      !wasPan &&
      !panned.current &&
      Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 8
    ) {
      // Pointer deselect: the keyboard roving stop must not keep pointing at
      // the node it left behind (FIX-C 6).
      setFocusId(null);
      onSelect(null);
    }
    // A click that never became a drag selects the node. Selecting on
    // pointer-down as well would fire the selection twice, which in *Link
    // people* mode would reject the second click of every link. A long-press
    // that activated a pan is not a click, the same as on the paper.
    if (drag.current && drag.current.moved) {
      onMove(drag.current.id, drag.current.nextX, drag.current.nextY);
    }
    if (drag.current && !drag.current.moved && !wasPan) {
      handledByPointer.current = true;
      // Pointer select: hand the roving stop back to the selection below
      // rather than the node last reached by arrow keys (FIX-C 6).
      setFocusId(null);
      onSelect(drag.current.id);
    }
    if (pan.current?.active) panned.current = true;
    endGesture();
    if (event.pointerId !== undefined) {
      try {
        svgRef.current?.releasePointerCapture(event.pointerId);
      } catch {
        // The capture may already be gone; nothing to release.
      }
    }
  };

  const handlePointerCancel = (event: PointerEvent<SVGSVGElement>) => {
    // A second finger being cancelled must not tear down the first one's gesture.
    const activePointer = pan.current?.pointerId ?? drag.current?.pointerId;
    if (activePointer !== undefined && event.pointerId !== activePointer) return;
    // The browser took the gesture (an OS gesture, scrolling, capture loss):
    // nothing completed, so no selection and no pan outcome may be reported.
    panned.current = false;
    handledByPointer.current = false;
    endGesture();
    try {
      svgRef.current?.releasePointerCapture(event.pointerId);
    } catch {
      // Cancel releases the capture implicitly; nothing to release.
    }
  };

  const handleLostPointerCapture = (event: PointerEvent<SVGSVGElement>) => {
    // Capture can end without a pointerup (the element hidden, the OS taking
    // the pointer): the gesture is over either way, so drop it rather than
    // leave a drag following the cursor with no button held.
    const activePointer = pan.current?.pointerId ?? drag.current?.pointerId;
    if (activePointer !== undefined && event.pointerId !== activePointer) return;
    endGesture();
  };

  const handleNodeClick = (event: ReactMouseEvent<SVGGElement>, id: string) => {
    event.stopPropagation();
    if (zoomMode) {
      zoomAtClient(event.clientX, event.clientY);
      return;
    }
    // A pointer gesture already selected the node. Clicks with detail 0 come
    // from assistive tech or scripts and have no pointer gesture behind them,
    // so the flag must not swallow them.
    if (handledByPointer.current) {
      handledByPointer.current = false;
      if (event.detail > 0) return;
    }
    // Pointer select (FIX-C 6): the selection becomes the roving stop; a
    // keyboard `focusId` from earlier is stale now.
    setFocusId(null);
    onSelect(id);
  };

  const handleNodeKeyDown = (event: ReactKeyboardEvent<SVGGElement>, id: string) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (zoomMode) {
        // Enter completes a zoom on the focused node: without this, keyboard
        // users could enter zoom mode but never zoom.
        const point = positions[id];
        if (point) zoomAtPoint(point);
        return;
      }
      onSelect(id);
    }
    const directions: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    const direction = directions[event.key];
    if (!direction) return;
    event.preventDefault();
    if (!event.shiftKey) {
      moveNodeFocus(id, direction[0], direction[1]);
      return;
    }
    const position = positions[id];
    if (!position) return;
    const step = 24;
    const next = clampPoint({
      x: position.x + direction[0] * step,
      y: position.y + direction[1] * step,
    });
    onMove(id, next.x, next.y);
  };

  /**
   * The node events are routed through a ref so the memoized node can receive
   * one stable callback per event: an inline closure would be a new prop on
   * every canvas render and would defeat `memo` during pans.
   */
  const nodeEvents = useRef<{
    pointerDown: (event: PointerEvent<SVGGElement>, id: string) => void;
    click: (event: ReactMouseEvent<SVGGElement>, id: string) => void;
    keyDown: (event: ReactKeyboardEvent<SVGGElement>, id: string) => void;
  }>({
    pointerDown: () => {},
    click: () => {},
    keyDown: () => {},
  });
  // Written in a layout effect, not during render: a render that React
  // discards must not leave event handlers pointing at state the user never
  // saw. The effect runs after every commit, before any event can fire.
  useLayoutEffect(() => {
    nodeEvents.current = {
      pointerDown: handlePointerDown,
      click: handleNodeClick,
      keyDown: handleNodeKeyDown,
    };
  });
  const onNodePointerDown = useCallback(
    (event: PointerEvent<SVGGElement>, id: string) => nodeEvents.current.pointerDown(event, id),
    [],
  );
  const onNodeClick = useCallback(
    (event: ReactMouseEvent<SVGGElement>, id: string) => nodeEvents.current.click(event, id),
    [],
  );
  const onNodeKeyDown = useCallback(
    (event: ReactKeyboardEvent<SVGGElement>, id: string) => nodeEvents.current.keyDown(event, id),
    [],
  );

  return (
    <>
      <svg
        ref={svgRef}
        className={`pedigree-svg ${zoomMode ? 'is-zoom-mode' : ''} ${panning ? 'is-panning' : ''}`}
        viewBox={`${view.x} ${view.y} ${view.width} ${view.height}`}
        data-chart-box={`${box.x} ${box.y} ${box.width} ${box.height}`}
        preserveAspectRatio="xMidYMid meet"
        role="group"
        aria-label="Pedigree chart on a finite sheet. Scroll to zoom, hold and drag to pan. The arrow buttons under the chart add a row or column. Tab reaches the chart once, arrow keys move between individuals, Enter selects, Shift+arrow nudges the person."
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handleLostPointerCapture}
      >
      <title>Pedigree chart</title>
      <desc>
        A clinical pedigree diagram. Squares are males, circles are females, diamonds are unknown
        sex. Shaded shapes are affected, open shapes are unaffected, a dashed outline means the
        phenotype was not recorded, central dots mark known carriers, diagonal slashes mark
        deceased individuals, a small MZ or DZ badge marks a twin pair, and the arrow marks the
        selected person.
      </desc>
      <defs>
        <pattern id="dot-grid" width="22" height="22" patternUnits="userSpaceOnUse">
          <circle cx="1.1" cy="1.1" r="1.1" fill={COLORS.grid} />
        </pattern>
      </defs>
      <rect
        className="paper-ground"
        x={box.x}
        y={box.y}
        width={box.width}
        height={box.height}
        fill={COLORS.paper}
        stroke={COLORS.line}
        strokeWidth={1}
        onClick={(event) => {
          if (panned.current) {
            panned.current = false;
            return;
          }
          if (zoomMode) {
            event.stopPropagation();
            zoomAtClient(event.clientX, event.clientY);
            return;
          }
          // Paper click deselect (FIX-C 6): clear the keyboard roving stop so
          // Tab follows the (now empty) selection, not a stale node.
          setFocusId(null);
          onSelect(null);
        }}
      />
      <rect x={box.x} y={box.y} width={box.width} height={box.height} fill="url(#dot-grid)" pointerEvents="none" />

      <g aria-hidden="true" pointerEvents="none">
        {Array.from({ length: maxGen + 1 }, (_, gen) => (
          <g key={`gen-${gen}`}>
            <text
              x={box.x + 26}
              y={rowY(gen) - 40}
              fill={COLORS.muted}
              fontSize={11}
              style={{ letterSpacing: 'var(--track-label, 0.02em)' }}
              fontFamily="var(--mono, ui-monospace, SFMono-Regular, Menlo, Consolas, 'DejaVu Sans Mono', 'Noto Sans Mono', monospace)"
            >
              {roman(gen + 1)}
            </text>
            <line
              x1={box.x + 52}
              x2={box.x + 66}
              y1={rowY(gen) - 44}
              y2={rowY(gen) - 44}
              stroke={COLORS.grid}
              strokeWidth={1}
            />
          </g>
        ))}
      </g>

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
                    <path d={unionPath} transform="translate(0 -3)" stroke={COLORS.line} strokeWidth={1.4} fill="none" />
                    <path d={unionPath} transform="translate(0 3)" stroke={COLORS.line} strokeWidth={1.4} fill="none" />
                  </>
                ) : (
                  <path d={unionPath} stroke={COLORS.line} strokeWidth={1.4} fill="none" />
                )}
              </g>
            );
          }
          const busY = Math.min(...childPoints.map((c) => c.point.y)) - 42;
          return (
            <g key={`${mother.id}-${father.id}`}>
              {consanguineous ? (
                <>
                  <path d={unionPath} transform="translate(0 -3)" stroke={COLORS.line} strokeWidth={1.4} fill="none" />
                  <path d={unionPath} transform="translate(0 3)" stroke={COLORS.line} strokeWidth={1.4} fill="none" />
                </>
              ) : (
                <path d={unionPath} stroke={COLORS.line} strokeWidth={1.4} fill="none" />
              )}
              <line x1={midX} x2={midX} y1={unionY} y2={busY} stroke={COLORS.line} strokeWidth={1.4} />
              <line
                x1={Math.min(midX, at(childPoints, 0).point.x)}
                x2={Math.max(midX, at(childPoints, childPoints.length - 1).point.x)}
                y1={busY}
                y2={busY}
                stroke={COLORS.line}
                strokeWidth={1.4}
              />
              {childPoints.map(({ person, point }) => (
                <line
                  key={`drop-${person.id}`}
                  x1={point.x}
                  x2={point.x}
                  y1={busY}
                  y2={point.y - topOf(person)}
                  stroke={COLORS.line}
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
              <line x1={a.x} x2={a.x} y1={a.y} y2={busY} stroke={COLORS.line} strokeWidth={1.4} />
              <line x1={a.x} x2={b.x} y1={busY} y2={busY} stroke={COLORS.line} strokeWidth={1.4} />
              <line x1={b.x} x2={b.x} y1={busY} y2={b.y - topOf(child)} stroke={COLORS.line} strokeWidth={1.4} />
            </g>
          );
        })}
      </g>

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
              colors={COLORS}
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
              registerRef={nodeRef(person.id)}
              onPointerDown={onNodePointerDown}
              onClick={onNodeClick}
              onKeyDown={onNodeKeyDown}
            />
          );
        })}
      </g>
    </svg>

      {persons.length > 0 && (
        <div className="zoom-controls" role="group" aria-label="Zoom controls">
          <button
            type="button"
            className="zoom-btn"
            onClick={() => changeZoom(1 / ZOOM_STEP)}
            aria-label="Zoom out"
            title="Zoom out"
          >
            <IconZoomOut width={16} height={16} />
          </button>
          <span className="zoom-level" aria-live="polite">
            {zoomPercent}%
          </span>
          <button
            type="button"
            className="zoom-btn"
            onClick={() => changeZoom(ZOOM_STEP)}
            aria-label="Zoom in"
            title="Zoom in"
          >
            <IconZoomIn width={16} height={16} />
          </button>
          <button
            type="button"
            className="zoom-btn reset"
            onClick={resetZoom}
            aria-label="Reset zoom"
            title="Reset zoom"
          >
            <IconSearch width={16} height={16} />
          </button>
        </div>
      )}

      {zoomMode && (
        <div className="zoom-mode-overlay" role="status" aria-live="polite">
          <div className="zoom-mode-prompt">
            <IconSearch width={16} height={16} />
            <p>Click anywhere on the chart to zoom in, or press Enter on a person</p>
            <span>Esc to cancel</span>
          </div>
        </div>
      )}
    </>
  );
}
