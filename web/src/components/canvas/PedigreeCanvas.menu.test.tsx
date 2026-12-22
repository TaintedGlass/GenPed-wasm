// @vitest-environment jsdom
/**
 * The node context menu as the canvas delivers it: right click, Shift+F10,
 * one action, Escape. The menu's own unit tests live in NodeContextMenu.test;
 * this drives the real PedigreeCanvas so the event routing is covered too.
 */
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Person } from '../../types/genetics';
import type { Point } from '../../engine/layout';
import { PedigreeCanvas } from '../PedigreeCanvas';

const persons: Person[] = [
  { id: 'p1', label: 'I-1', sex: 'Male', affected: true, obligate_carrier: false, deceased: false },
  { id: 'p2', label: 'II-1', sex: 'Female', affected: null, obligate_carrier: false, deceased: false },
];
const positions: Record<string, Point> = {
  p1: { x: 200, y: 150 },
  p2: { x: 400, y: 320 },
};
const sheet = { x: 0, y: 0, width: 800, height: 600 };

function setup() {
  const onNodeAction = vi.fn();
  const onSelect = vi.fn();
  const svgRef = createRef<SVGSVGElement>();
  const utils = render(
    <PedigreeCanvas
      persons={persons}
      positions={positions}
      selectedId={null}
      conflictIds={[]}
      showConflicts={false}
      onSelect={onSelect}
      onMove={() => {}}
      sheet={sheet}
      svgRef={svgRef}
      onNodeAction={onNodeAction}
    />,
  );
  const node = utils.container.querySelector<SVGGElement>('.ped-node');
  if (!node) throw new Error('no node rendered');
  return { ...utils, node, onNodeAction, onSelect };
}

describe('PedigreeCanvas · node context menu', () => {
  it('opens on right click, selects the node, and runs an action', async () => {
    const user = userEvent.setup();
    const { node, onNodeAction, onSelect } = setup();
    fireEvent.contextMenu(node, { clientX: 60, clientY: 80 });
    expect(onSelect).toHaveBeenCalledWith('p1');
    expect(screen.getByRole('menu', { name: 'Actions for I-1' })).toBeDefined();
    await user.click(screen.getByRole('menuitem', { name: 'Toggle affected' }));
    expect(onNodeAction).toHaveBeenCalledWith('toggle-affected', persons[0]);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens from the keyboard with Shift+F10 and closes on Escape', async () => {
    const user = userEvent.setup();
    const { node } = setup();
    fireEvent.keyDown(node, { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menu', { name: 'Actions for I-1' })).toBeDefined();
    // Focus moves into the menu, so Escape is heard there.
    expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[0]);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes when the pointer presses outside', async () => {
    const user = userEvent.setup();
    const { node } = setup();
    fireEvent.contextMenu(node);
    expect(screen.getByRole('menu')).toBeDefined();
    await user.click(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('offers no menu when the app has no action handler', () => {
    const svgRef = createRef<SVGSVGElement>();
    const { container } = render(
      <PedigreeCanvas
        persons={persons}
        positions={positions}
        selectedId={null}
        conflictIds={[]}
        showConflicts={false}
        onSelect={() => {}}
        onMove={() => {}}
        sheet={sheet}
        svgRef={svgRef}
      />,
    );
    const node = container.querySelector<SVGGElement>('.ped-node');
    if (!node) throw new Error('no node rendered');
    expect(fireEvent.contextMenu(node)).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
