import { useRef, useState } from 'react';
import { useMenuKeyboard } from '../utils/menuKeys';
import type { ThemePreference } from '../utils/themePreference';
import { IconCheck, IconMonitor, IconMoon, IconSun } from './icons';

const OPTIONS = [
  { id: 'system', label: 'System', Icon: IconMonitor },
  { id: 'light', label: 'Light', Icon: IconSun },
  { id: 'dark', label: 'Dark', Icon: IconMoon },
] as const;

interface Props {
  preference: ThemePreference;
  onChange: (preference: ThemePreference) => void;
}

/** The Light / Dark / System choice, as a menu in the top bar. */
export function ThemeMenu({ preference, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const current = OPTIONS.find((option) => option.id === preference) ?? OPTIONS[0];
  const TriggerIcon = current.Icon;

  useMenuKeyboard({
    open,
    onClose: () => setOpen(false),
    menuRef,
    triggerRef,
  });

  return (
    <div className="theme-menu-wrap">
      <button
        ref={triggerRef}
        id="theme-trigger"
        type="button"
        className="icon-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Theme: ${current.label}`}
        title={`Theme: ${current.label}`}
        onClick={() => setOpen((value) => !value)}
      >
        <TriggerIcon />
      </button>
      {open && (
        <>
          <div className="picker-scrim" onClick={() => setOpen(false)} aria-hidden />
          <div ref={menuRef} className="theme-menu" role="menu" aria-labelledby="theme-trigger">
            {OPTIONS.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                role="menuitemradio"
                aria-checked={preference === id}
                onClick={() => {
                  onChange(id);
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                <Icon />
                {label}
                {preference === id && <IconCheck className="theme-check" width={14} height={14} />}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
