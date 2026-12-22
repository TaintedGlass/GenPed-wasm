/** The three workspaces. One row, no nested navigation. */
import { at } from '../utils/at';
import { IconDna, IconInheritance, IconPedigree } from './icons';

export type Workspace = 'Pedigree' | 'Genomics' | 'Inheritance';

const WORKSPACES: {
  id: Workspace;
  label: string;
  hint: string;
  Icon: typeof IconPedigree;
}[] = [
  {
    id: 'Pedigree',
    label: 'Pedigree',
    hint: 'Family structure and individual selection',
    Icon: IconPedigree,
  },
  {
    id: 'Genomics',
    label: 'Genomics',
    hint: 'Marker and variant exploration',
    Icon: IconDna,
  },
  {
    id: 'Inheritance',
    label: 'Inheritance',
    hint: 'Observed calls beside inferred genotypes',
    Icon: IconInheritance,
  },
];

export function WorkspaceNav({
  active,
  onChange,
  genomicsAvailable,
}: {
  active: Workspace;
  onChange: (workspace: Workspace) => void;
  genomicsAvailable: boolean;
}) {
  // A tablist is one tab stop: the arrow keys move between the three tabs,
  // Home and End jump to the ends, and the active tab owns the stop.
  const move = (index: number, dir: number) => {
    const next = at(WORKSPACES, (index + dir + WORKSPACES.length) % WORKSPACES.length);
    onChange(next.id);
    requestAnimationFrame(() => document.getElementById(`ws-tab-${next.id}`)?.focus());
  };
  return (
    <nav className="workspace-nav" aria-label="Workspaces" role="tablist">
      {WORKSPACES.map((workspace, index) => {
        const Icon = workspace.Icon;
        return (
        <button
          key={workspace.id}
          type="button"
          id={`ws-tab-${workspace.id}`}
          role="tab"
          aria-selected={active === workspace.id}
          aria-controls={`ws-panel-${workspace.id}`}
          tabIndex={active === workspace.id ? 0 : -1}
          className={`workspace-tab ${active === workspace.id ? 'is-active' : ''}`}
          title={workspace.hint}
          onClick={() => onChange(workspace.id)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight') {
              event.preventDefault();
              move(index, 1);
            } else if (event.key === 'ArrowLeft') {
              event.preventDefault();
              move(index, -1);
            } else if (event.key === 'Home') {
              event.preventDefault();
              move(index, -index);
            } else if (event.key === 'End') {
              event.preventDefault();
              move(index, WORKSPACES.length - 1 - index);
            }
          }}
        >
          <Icon className="workspace-tab-icon" width={16} height={16} />
          {workspace.label}
          {workspace.id !== 'Pedigree' && !genomicsAvailable && (
            // The dataset state is spelled out, not left as a bare dot: it is
            // the reason the two data workspaces have nothing to show.
            <span className="workspace-tab-note">no dataset</span>
          )}
        </button>
        );
      })}
    </nav>
  );
}
