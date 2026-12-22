import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { type Person } from '../types/genetics';
import { type MarkerOverlay } from '../types/genomics';
import {
  computeGenerations,
  fitSheet,
  roman,
  rowY,
  type Point,
  type Rect,
} from '../engine/layout';
import { type CoupleEdge } from '../engine/relationships';
import { clampZoom } from '../engine/zoom';
import { at } from '../utils/at';
import { useThemeColors, type ThemeColors } from '../theme';
import { IconSearch, IconZoomIn, IconZoomOut } from './icons';
import { PedigreeEdges } from './canvas/PedigreeEdges';
import { PedigreeNodes } from './canvas/PedigreeNodes';
import { useCanvasPanZoom } from './canvas/useCanvasPanZoom';
import { NodeContextMenu, type NodeMenuAction, type NodeMenuState } from './canvas/NodeContextMenu';
import { registerCanvasReveal } from './canvas/canvasReveal';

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
  /** A first drag or zoom dismisses the one-time canvas hint. */
  onInteract?: () => void;
  /**
   * A selected marker drawn beside each node. Absent means "no record in the
   * dataset", which is a different state from a no-call and is labelled as such.
   */
  markerOverlay?: MarkerOverlay | null;
  /**
   * What the node context menu's actions do. The canvas owns the menu and its
   * vocabulary; the app owns the edits, so this maps each action onto the same
   * functions the inspector uses. Absent keeps the browser's native menu.
   */
  onNodeAction?: (action: NodeMenuAction, person: Person) => void;
}

const ZOOM_STEP = 1.35;

/** Four corner brackets: bring the whole sheet back into the frame. */
function IconFit() {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable={false}
    >
      <path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" />
    </svg>
  );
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
      <li className="ped-key-shapes">square male · circle female · diamond sex not recorded · ring selected person</li>
    </ul>
  );
}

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
  onInteract,
  markerOverlay = null,
  onNodeAction,
}: Props) {
  // The drawing follows the theme: same tokens as the stylesheet, read here
  // because an SVG attribute cannot inherit a CSS variable.
  const COLORS = useThemeColors();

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

  /**
   * The node menu: which person, and where it was asked to appear.
   *
   * The trigger is the node the menu opened from, so closing restores focus
   * there (the menu is portalled and unmounts on close). Without an
   * `onNodeAction` there is nothing to offer, so the opener stays undefined
   * and the browser's native menu is left alone.
   */
  const [nodeMenu, setNodeMenu] = useState<NodeMenuState | null>(null);
  const menuTrigger = useRef<HTMLElement | null>(null);
  const menuPerson = nodeMenu
    ? persons.find((person) => person.id === nodeMenu.personId) ?? null
    : null;
  const closeNodeMenu = () => setNodeMenu(null);
  const onNodeMenu = onNodeAction
    ? (personId: string, anchor: Point, trigger: SVGGElement | null) => {
        // The menu's shared keyboard hook types its trigger as an HTMLElement;
        // a pedigree node is an SVGGElement, which focuses the same way, so
        // the cast is only about the DOM interface, never the behaviour.
        menuTrigger.current = trigger as unknown as HTMLElement;
        // The menu's actions act on the selected person, the same person the
        // inspector edits, so opening the menu selects its node.
        onSelect(personId);
        setNodeMenu({ personId, x: anchor.x, y: anchor.y });
      }
    : undefined;

  const {
    positions,
    frame,
    view,
    zoom,
    zoomPercent,
    zoomMode,
    panning,
    rovingId,
    registerNodeRef,
    handleCanvasPointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleLostPointerCapture,
    handlePaperClick,
    onNodePointerDown,
    onNodeClick,
    onNodeKeyDown,
    onNodeContextMenu,
    revealPerson,
    changeZoom,
    resetZoom,
    fitZoom,
    toggleZoomMode,
  } = useCanvasPanZoom({
    persons,
    layoutPositions,
    box,
    selectedId,
    svgRef,
    onSelect,
    onMove,
    onNodeMenu,
    externalZoomMode,
    onZoomModeChange,
    onInteract,
  });

  /**
   * Jump requests from the palette: the canvas registers here while mounted,
   * and `revealPerson` re-centres the viewport on the named person.
   */
  const revealRef = useRef(revealPerson);
  revealRef.current = revealPerson;
  useEffect(
    () => registerCanvasReveal((personId) => revealRef.current(personId)),
    [],
  );

  const generations = useMemo(() => computeGenerations(persons), [persons]);
  const maxGen = persons.length ? Math.max(...persons.map((p) => generations.get(p.id) ?? 0)) : 0;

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
   * The dot grid covers the whole visible pane, not only the finite sheet.
   *
   * The SVG letterboxes the sheet inside a wider frame (`meet`), so a grid
   * drawn at the sheet's extent leaves two empty gutters beside the paper.
   * The visible user space is the view scaled up to the frame's aspect; the
   * union with the sheet keeps the chart-box export fully dotted even while
   * the user is zoomed into one corner. `data-chart-box` still carries the
   * tight sheet, so SVG/PNG exports crop there and are unchanged.
   */
  const ground = useMemo(() => {
    if (!frame) return box;
    const scale = Math.min(frame.width / view.width, frame.height / view.height);
    if (!Number.isFinite(scale) || scale <= 0) return box;
    const width = frame.width / scale;
    const height = frame.height / scale;
    const x = view.x - (width - view.width) / 2;
    const y = view.y - (height - view.height) / 2;
    const left = Math.min(x, box.x);
    const top = Math.min(y, box.y);
    return {
      x: left,
      y: top,
      width: Math.max(x + width, box.x + box.width) - left,
      height: Math.max(y + height, box.y + box.height) - top,
    };
  }, [frame, view, box]);

  return (
    <>
      <svg
        ref={svgRef}
        className={`pedigree-svg ${zoomMode ? 'is-zoom-mode' : ''} ${panning ? 'is-panning' : ''}`}
        viewBox={`${view.x} ${view.y} ${view.width} ${view.height}`}
        data-chart-box={`${box.x} ${box.y} ${box.width} ${box.height}`}
        preserveAspectRatio="xMidYMid meet"
        role="group"
        aria-label="Pedigree chart on a finite sheet. Scroll to zoom, hold and drag to pan. The arrow buttons under the chart add a row or column. Tab reaches the chart once, arrow keys move between individuals, Enter selects, Shift+arrow nudges the person, and Shift+F10 opens a person's actions."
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
        deceased individuals, a small MZ or DZ badge marks a twin pair, and the accent ring
        marks the selected person.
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
        onClick={handlePaperClick}
      />
      <rect
        x={ground.x}
        y={ground.y}
        width={ground.width}
        height={ground.height}
        fill="url(#dot-grid)"
        pointerEvents="none"
      />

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

      <PedigreeEdges
        persons={persons}
        positions={positions}
        extraCouples={extraCouples}
        colors={COLORS}
      />

      <PedigreeNodes
        persons={persons}
        positions={positions}
        colors={COLORS}
        selectedId={selectedId}
        evidenceRoles={evidenceRoles}
        conflictIds={conflictIds}
        showConflicts={showConflicts}
        markerOverlay={markerOverlay}
        rovingId={rovingId}
        labelSlots={labelSlots}
        labelFontSize={labelFontSize}
        labelOpacity={labelOpacity}
        registerNodeRef={registerNodeRef}
        onPointerDown={onNodePointerDown}
        onClick={onNodeClick}
        onKeyDown={onNodeKeyDown}
        onContextMenu={onNodeAction ? onNodeContextMenu : undefined}
      />
    </svg>

    <NodeContextMenu
      menu={nodeMenu}
      person={menuPerson}
      onClose={closeNodeMenu}
      onAction={(action, person) => {
        closeNodeMenu();
        onNodeAction?.(action, person);
      }}
      triggerRef={menuTrigger}
    />

      {persons.length > 0 && (
        <div className="zoom-controls chart-zoom" role="group" aria-label="Zoom controls">
          <button
            type="button"
            className="zoom-btn"
            onClick={toggleZoomMode}
            aria-pressed={zoomMode}
            aria-label={zoomMode ? 'Leave zoom mode' : 'Zoom to a point'}
            title={zoomMode ? 'Leave zoom mode (Esc)' : 'Zoom to a point: click the chart'}
            style={
              zoomMode
                ? {
                    background: 'var(--accent)',
                    borderColor: 'var(--accent)',
                    color: 'var(--paper)',
                  }
                : undefined
            }
          >
            <IconSearch width={16} height={16} />
          </button>
          <button
            type="button"
            className="zoom-btn"
            onClick={() => changeZoom(1 / ZOOM_STEP)}
            aria-label="Zoom out"
            title="Zoom out"
          >
            <IconZoomOut width={16} height={16} />
          </button>
          <button
            type="button"
            className="zoom-btn reset zoom-level"
            onClick={resetZoom}
            aria-live="polite"
            aria-label={`Reset zoom to 100% (currently ${zoomPercent}%)`}
            title="Reset zoom to 100%"
          >
            {zoomPercent}%
          </button>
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
            className="zoom-btn fit"
            onClick={fitZoom}
            aria-label="Fit chart to the view"
            title="Fit chart to the view"
          >
            <IconFit />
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
