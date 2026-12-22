import {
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
import type { Person } from '../../types/genetics';
import type { Point, Rect } from '../../engine/layout';
import { MAX_ZOOM, clampZoom } from '../../engine/zoom';

const LONG_PRESS_MS = 260;
/** Nodes stay this far inside the sheet, so a shape and its label never clip. */
const INSET_X = 34;
const INSET_TOP = 34;
const INSET_BOTTOM = 64;

export interface CanvasPanZoomOptions {
  persons: Person[];
  /** The layout positions, before a drag's transient preview is applied. */
  layoutPositions: Record<string, Point>;
  /** The finite sheet the chart is drawn on. */
  box: Rect;
  selectedId: string | null;
  svgRef: RefObject<SVGSVGElement | null>;
  onSelect: (id: string | null) => void;
  onMove: (id: string, x: number, y: number) => void;
  /**
   * Opens a person's context menu at a screen anchor. Absent means the
   * browser's native menu stays untouched.
   */
  onNodeMenu?: (personId: string, anchor: Point, trigger: SVGGElement | null) => void;
  /** Optional external zoom mode control. */
  externalZoomMode?: boolean;
  onZoomModeChange?: (enabled: boolean) => void;
  /** A first drag or zoom dismisses the one-time canvas hint. */
  onInteract?: () => void;
}

export interface CanvasPanZoom {
  /** The layout positions with the in-flight drag preview applied. */
  positions: Record<string, Point>;
  frame: { width: number; height: number } | null;
  view: { x: number; y: number; width: number; height: number };
  zoom: number;
  zoomPercent: number;
  zoomMode: boolean;
  panning: boolean;
  rovingId: string | null;
  registerNodeRef: (id: string) => (element: SVGGElement | null) => void;
  handleCanvasPointerDown: (event: PointerEvent<SVGSVGElement>) => void;
  handlePointerMove: (event: PointerEvent<SVGSVGElement>) => void;
  handlePointerUp: (event: PointerEvent<SVGSVGElement>) => void;
  handlePointerCancel: (event: PointerEvent<SVGSVGElement>) => void;
  handleLostPointerCapture: (event: PointerEvent<SVGSVGElement>) => void;
  handlePaperClick: (event: ReactMouseEvent<SVGRectElement>) => void;
  onNodePointerDown: (event: PointerEvent<SVGGElement>, id: string) => void;
  onNodeClick: (event: ReactMouseEvent<SVGGElement>, id: string) => void;
  onNodeKeyDown: (event: ReactKeyboardEvent<SVGGElement>, id: string) => void;
  onNodeContextMenu: (event: ReactMouseEvent<SVGGElement>, id: string) => void;
  /** Centre the viewport on one person at the current zoom, clamped to the sheet. */
  revealPerson: (id: string) => void;
  changeZoom: (factor: number) => void;
  resetZoom: () => void;
  fitZoom: () => void;
  toggleZoomMode: () => void;
}

/**
 * The chart's viewport state and gestures: node drag, chart pan, wheel and
 * button zoom, and the roving keyboard focus.
 *
 * Everything here is a straight lift out of `PedigreeCanvas`, so the rendered
 * output and the event semantics are unchanged; only the ownership of the
 * state moved.
 */
export function useCanvasPanZoom({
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
}: CanvasPanZoomOptions): CanvasPanZoom {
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

  // (The opening-view layout effect lives below the clamp helper so its
  // dependencies can be held in one latest-value ref without suppressing
  // exhaustive-deps.)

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

  const layoutActions = useRef({
    openingFactorFor,
    applyDefault,
    applyView,
    atSheetCenter,
    clampCenter,
  });
  layoutActions.current = {
    openingFactorFor,
    applyDefault,
    applyView,
    atSheetCenter,
    clampCenter,
  };

  useLayoutEffect(() => {
    if (!frame) return;
    const { openingFactorFor, applyDefault, applyView, atSheetCenter, clampCenter } =
      layoutActions.current;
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
  }, [frame, persons, box, svgRef]);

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
    onInteract?.();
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

  /**
   * Fit the whole sheet back into the frame, at the same readable floor the
   * opening view uses, centred on the sheet. Unlike Reset this re-measures the
   * frame, so it also recovers the right view after the window changed size
   * while the user was zoomed in.
   */
  const fitZoom = () => {
    const rect = svgRef.current?.getBoundingClientRect();
    const size =
      rect && rect.width && rect.height ? { width: rect.width, height: rect.height } : frame;
    if (!size) return;
    applyView(clampZoom(openingFactorFor(size)), null);
    setZoomMode(false);
  };

  /**
   * Bring one person into view at the current zoom.
   *
   * The palette's jump command selects a person from a list that may be far
   * off-screen; without this the selection ring would be drawn somewhere the
   * user cannot see. The centre is clamped exactly like a pan, so a jump never
   * parks the view on blank paper past the sheet's edge. A person with no
   * layout position (mid-delete, a stale id) is a no-op.
   */
  const revealPerson = (id: string) => {
    const point = positions[id];
    if (!point) return;
    const factor = clampZoom(zoomRef.current);
    applyView(factor, clampCenter(point, box.width / factor, box.height / factor));
    // The jump is a keyboard command: let the roving tab stop follow it.
    setFocusId(id);
  };

  const toggleZoomMode = () => setZoomMode(!zoomMode);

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

  /** Keeps a node, its label and its carrier dot inside the sheet. */
  const clampPoint = (point: Point): Point => ({
    x: Math.min(Math.max(point.x, box.x + INSET_X), box.x + box.width - INSET_X),
    y: Math.min(Math.max(point.y, box.y + INSET_TOP), box.y + box.height - INSET_BOTTOM),
  });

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
      onInteract?.();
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

  const handleNodeContextMenu = (event: ReactMouseEvent<SVGGElement>, id: string) => {
    // Without a menu to offer, leave the browser's native one alone.
    if (!onNodeMenu) return;
    event.preventDefault();
    event.stopPropagation();
    onNodeMenu(id, { x: event.clientX, y: event.clientY }, event.currentTarget);
  };

  const handleNodeKeyDown = (event: ReactKeyboardEvent<SVGGElement>, id: string) => {
    // Shift+F10 and the context-menu key are the keyboard equivalents of a
    // right click. The menu opens under the node, like the native menu would.
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      if (!onNodeMenu) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      onNodeMenu(id, { x: rect.left, y: rect.bottom }, event.currentTarget);
      return;
    }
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
    onInteract?.();
    onMove(id, next.x, next.y);
  };

  const handlePaperClick = (event: ReactMouseEvent<SVGRectElement>) => {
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
    contextMenu: (event: ReactMouseEvent<SVGGElement>, id: string) => void;
  }>({
    pointerDown: () => {},
    click: () => {},
    keyDown: () => {},
    contextMenu: () => {},
  });
  // Written in a layout effect, not during render: a render that React
  // discards must not leave event handlers pointing at state the user never
  // saw. The effect runs after every commit, before any event can fire.
  useLayoutEffect(() => {
    nodeEvents.current = {
      pointerDown: handlePointerDown,
      click: handleNodeClick,
      keyDown: handleNodeKeyDown,
      contextMenu: handleNodeContextMenu,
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
  const onNodeContextMenu = useCallback(
    (event: ReactMouseEvent<SVGGElement>, id: string) =>
      nodeEvents.current.contextMenu(event, id),
    [],
  );

  return {
    positions,
    frame,
    view,
    zoom,
    zoomPercent,
    zoomMode,
    panning,
    rovingId,
    registerNodeRef: nodeRef,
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
  };
}
