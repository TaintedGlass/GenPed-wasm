/** The three workspaces: one dropdown, no nested navigation. */
import { useRef, useState } from 'react';
import { at } from '../utils/at';
import { useMenuKeyboard } from '../utils/menuKeys';
import { IconChevronDown, IconDna, IconInheritance, IconPedigree } from './icons';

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
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const current =
    WORKSPACES.find((workspace) => workspace.id === active) ?? at(WORKSPACES, 0);
  const CurrentIcon = current.Icon;

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  useMenuKeyboard({
    open,
    onClose: close,
    menuRef,
    triggerRef,
  });

  return (
    <div className="workspace-picker">
      <button
        ref={triggerRef}
        id="workspace-trigger"
        type="button"
        className="workspace-picker-trigger"
        aria-expanded={open}
        aria-haspopup="menu"
        title={current.hint}
        onClick={() => setOpen((value) => !value)}
      >
        <CurrentIcon className="workspace-tab-icon" width={16} height={16} />
        {current.label}
        <IconChevronDown className="workspace-picker-chevron" width={16} height={16} />
      </button>
      {open && (
        <>
          <div className="picker-scrim" onClick={close} aria-hidden />
          <div
            ref={menuRef}
            id="workspace-menu"
            className="workspace-menu"
            role="menu"
            aria-label="Workspaces"
          >
            {WORKSPACES.map((workspace) => {
              const Icon = workspace.Icon;
              return (
                <button
                  key={workspace.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active === workspace.id}
                  id={`ws-tab-${workspace.id}`}
                  className={`workspace-tab ${active === workspace.id ? 'is-active' : ''}`}
                  title={workspace.hint}
                  onClick={() => {
                    onChange(workspace.id);
                    close();
                  }}
                >
                  <Icon className="workspace-tab-icon" width={16} height={16} />
                  <span>{workspace.label}</span>
                  {workspace.id !== 'Pedigree' && !genomicsAvailable && (
                    // The dataset state is spelled out, not left as a bare dot: it is
                    // the reason the two data workspaces have nothing to show.
                    <span className="workspace-tab-note">no dataset</span>
                  )}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
