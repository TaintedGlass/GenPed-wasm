// @vitest-environment jsdom
/**
 * The node context menu: what it renders, how the keyboard drives it, how it
 * closes, and that an action is reported with the person it belongs to.
 */
import { useState, useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Person } from '../../types/genetics';
import {
  NODE_MENU_ENTRIES,
  NODE_MENU_SIZE,
  NodeContextMenu,
  nodeMenuPatch,
  type NodeMenuAction,
  type NodeMenuState,
} from './NodeContextMenu';

const person: Person = {
  id: 'p1',
  label: 'IV-1',
  sex: 'Female',
  affected: null,
  obligate_carrier: false,
  deceased: false,
};

/**
 * The menu is controlled: the harness owns the open state, exactly like
 * PedigreeCanvas does, so a close through the menu really unmounts it.
 */
function Harness({
  initial = { personId: person.id, x: 40, y: 60 },
  onAction = vi.fn(),
}: {
  initial?: NodeMenuState | null;
  onAction?: (action: NodeMenuAction, target: Person) => void;
}) {
  const [menu, setMenu] = useState<NodeMenuState | null>(initial);
  const trigger = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button ref={trigger} type="button">
        node
      </button>
      <NodeContextMenu
        menu={menu}
        person={person}
        onClose={() => setMenu(null)}
        onAction={onAction}
        triggerRef={trigger}
      />
    </>
  );
}

describe('NodeContextMenu', () => {
  it('renders nothing while closed', () => {
    render(<Harness initial={null} />);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('lists every action in order and focuses the first one', () => {
    render(<Harness />);
    const menu = screen.getByRole('menu', { name: 'Actions for IV-1' });
    expect(menu).toBeDefined();
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(
      NODE_MENU_ENTRIES.map((entry) => entry.label),
    );
    expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[0]);
  });

  it('clamps the menu inside the window', () => {
    render(<Harness initial={{ personId: person.id, x: 5000, y: 5000 }} />);
    const menu = screen.getByRole('menu');
    expect(menu.style.left).toBe(`${window.innerWidth - NODE_MENU_SIZE.width - 8}px`);
    expect(menu.style.top).toBe(`${window.innerHeight - NODE_MENU_SIZE.height - 8}px`);
  });

  it('walks the items with arrows, Home and End', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const items = screen.getAllByRole('menuitem');
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(items[1]);
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(items[items.length - 1]);
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(items[0]);
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'node' }));
  });

  it('closes on an outside pointer press', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.getByRole('menu')).toBeDefined();
    await user.click(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('reports the chosen action with its person and closes', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<Harness onAction={onAction} />);
    await user.click(screen.getByRole('menuitem', { name: 'Add partner' }));
    expect(onAction).toHaveBeenCalledWith('add-partner', person);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('marks Delete as the only dangerous entry', () => {
    render(<Harness />);
    const dangerous = screen
      .getAllByRole('menuitem')
      .filter((item) => item.classList.contains('is-danger'))
      .map((item) => item.textContent);
    expect(dangerous).toEqual(['Delete person']);
  });
});

describe('nodeMenuPatch', () => {
  it('cycles the phenotype through all three states', () => {
    expect(nodeMenuPatch('toggle-affected', { ...person, affected: null })).toEqual({
      affected: true,
    });
    expect(nodeMenuPatch('toggle-affected', { ...person, affected: true })).toEqual({
      affected: false,
    });
    expect(nodeMenuPatch('toggle-affected', { ...person, affected: false })).toEqual({
      affected: null,
    });
  });

  it('flips carrier and deceased', () => {
    expect(nodeMenuPatch('toggle-carrier', person)).toEqual({ obligate_carrier: true });
    expect(nodeMenuPatch('toggle-deceased', { ...person, deceased: true })).toEqual({
      deceased: false,
    });
  });

  it('returns no patch for the structural actions', () => {
    expect(nodeMenuPatch('add-partner', person)).toBeNull();
    expect(nodeMenuPatch('add-child', person)).toBeNull();
    expect(nodeMenuPatch('link', person)).toBeNull();
    expect(nodeMenuPatch('delete', person)).toBeNull();
  });
});
