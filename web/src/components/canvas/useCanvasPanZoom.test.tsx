// @vitest-environment jsdom
/**
 * The viewport hook's two FIX-8 surfaces: revealing a person (the palette's
 * jump) and routing the node context menu from mouse and keyboard.
 */
import { useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Person } from '../../types/genetics';
import { useCanvasPanZoom, type CanvasPanZoomOptions } from './useCanvasPanZoom';

const persons: Person[] = [
  { id: 'p1', label: 'I-1', sex: 'Male', affected: true, obligate_carrier: false, deceased: false },
  { id: 'p2', label: 'II-1', sex: 'Female', affected: null, obligate_carrier: false, deceased: false },
];
const positions = { p1: { x: 100, y: 100 }, p2: { x: 900, y: 500 } };
const box = { x: 0, y: 0, width: 1000, height: 600 };

function Harness({
  onNodeMenu,
  onSelect = () => {},
}: {
  onNodeMenu?: CanvasPanZoomOptions['onNodeMenu'];
  onSelect?: (id: string | null) => void;
}) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const api = useCanvasPanZoom({
    persons,
    layoutPositions: positions,
    box,
    selectedId: null,
    svgRef,
    onSelect,
    onMove: () => {},
    onNodeMenu,
  });
  return (
    <div>
      <output data-testid="view">
        {`${api.view.x} ${api.view.y} ${api.view.width} ${api.view.height}`}
      </output>
      <button type="button" onClick={() => api.changeZoom(2)}>
        zoom
      </button>
      <button type="button" onClick={() => api.revealPerson('p2')}>
        reveal
      </button>
      <button type="button" onClick={() => api.revealPerson('stale-id')}>
        reveal-stale
      </button>
      <svg ref={svgRef}>
        <g
          data-testid="node"
          tabIndex={0}
          onContextMenu={(event) => api.onNodeContextMenu(event, 'p1')}
          onKeyDown={(event) => api.onNodeKeyDown(event, 'p1')}
        />
      </svg>
    </div>
  );
}

describe('useCanvasPanZoom · revealPerson', () => {
  it('centres the viewport on the person, clamped to the sheet', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'zoom' }));
    expect(screen.getByTestId('view').textContent).toBe('250 150 500 300');
    fireEvent.click(screen.getByRole('button', { name: 'reveal' }));
    // p2 sits at (900, 500); at 2x the view is 500x300, so the centre clamps
    // to (750, 450) at the sheet's bottom-right corner.
    expect(screen.getByTestId('view').textContent).toBe('500 300 500 300');
  });

  it('is a no-op for a person with no layout position', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'zoom' }));
    const before = screen.getByTestId('view').textContent;
    fireEvent.click(screen.getByRole('button', { name: 'reveal-stale' }));
    expect(screen.getByTestId('view').textContent).toBe(before);
  });
});

describe('useCanvasPanZoom · node context menu', () => {
  it('leaves the native menu alone when no menu handler is wired', () => {
    render(<Harness />);
    // fireEvent returns false when the event's default was prevented.
    expect(fireEvent.contextMenu(screen.getByTestId('node'))).toBe(true);
  });

  it('routes a right click to the menu handler at the pointer', () => {
    const onNodeMenu = vi.fn();
    render(<Harness onNodeMenu={onNodeMenu} />);
    const node = screen.getByTestId('node');
    expect(fireEvent.contextMenu(node, { clientX: 30, clientY: 40 })).toBe(false);
    expect(onNodeMenu).toHaveBeenCalledWith('p1', { x: 30, y: 40 }, node);
  });

  it('opens the menu from the keyboard on Shift+F10 and the context-menu key', () => {
    const onNodeMenu = vi.fn();
    render(<Harness onNodeMenu={onNodeMenu} />);
    const node = screen.getByTestId('node');
    fireEvent.keyDown(node, { key: 'F10', shiftKey: true });
    expect(onNodeMenu).toHaveBeenCalledWith('p1', { x: 0, y: 0 }, node);
    onNodeMenu.mockClear();
    fireEvent.keyDown(node, { key: 'ContextMenu' });
    expect(onNodeMenu).toHaveBeenCalledTimes(1);
  });

  it('keeps the keyboard shortcut inert without a menu handler', () => {
    render(<Harness />);
    expect(fireEvent.keyDown(screen.getByTestId('node'), { key: 'F10', shiftKey: true })).toBe(
      true,
    );
  });
});
