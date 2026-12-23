import { useEffect, useId, useRef, useState } from 'react';
import { useMenuKeyboard } from '../utils/menuKeys';
import { IconBolt, IconChevronDown, IconLink, IconReset, IconX } from './icons';

interface Props {
  onQuickAdd: () => void;
  linking: boolean;
  onToggleLink: () => void;
  onAutoLayout: () => void;
}

/** Secondary chart construction actions, with an immediate exit while linking. */
export function ChartActionsMenu({
  onQuickAdd,
  linking,
  onToggleLink,
  onAutoLayout,
}: Props) {
  const [open, setOpen] = useState(false);
  const triggerId = useId();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  useMenuKeyboard({ open, onClose: close, menuRef, triggerRef });

  useEffect(() => {
    if (!open) return;
    const closePointer = (event: PointerEvent) => {
      if (wrapRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    const closeKey = (event: KeyboardEvent) => {
      // useMenuKeyboard handles Escape from a menu item and restores focus.
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      close();
    };
    document.addEventListener('pointerdown', closePointer, true);
    window.addEventListener('keydown', closeKey);
    return () => {
      document.removeEventListener('pointerdown', closePointer, true);
      window.removeEventListener('keydown', closeKey);
    };
  }, [open]);

  const choose = (action: () => void) => {
    // Focus the durable trigger before a callback opens a dialog or changes
    // the chart head, so any subsequent dialog focus restoration has a home.
    close();
    action();
  };

  return (
    <>
      {linking && (
        <button
          type="button"
          className="small-button is-active chart-cancel-link"
          aria-pressed="true"
          onClick={onToggleLink}
          title="Exit link mode"
        >
          <IconX /> Cancel link mode
        </button>
      )}
      <div className="chart-actions-overflow" ref={wrapRef}>
        <button
          ref={triggerRef}
          id={triggerId}
          type="button"
          className="small-button chart-actions-trigger"
          aria-label="More chart actions"
          aria-expanded={open}
          aria-haspopup="menu"
          onClick={() => setOpen((value) => !value)}
        >
          More chart actions
          <IconChevronDown width={14} height={14} />
        </button>
        {open && (
          <div
            ref={menuRef}
            className="chart-actions-menu"
            role="menu"
            aria-labelledby={triggerId}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => choose(onQuickAdd)}
              title="Type a whole family, one person per line"
            >
              <IconBolt /> Quick add
            </button>
            <button
              type="button"
              role="menuitem"
              className={linking ? 'is-active' : ''}
              aria-pressed={linking}
              onClick={() => choose(onToggleLink)}
              title="Click two people to connect them as partners"
            >
              <IconLink /> {linking ? 'Cancel link mode' : 'Link people'}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => choose(onAutoLayout)}
              title="Return every node to the computed layout"
            >
              <IconReset /> Auto layout
            </button>
          </div>
        )}
      </div>
    </>
  );
}
