import { useRef, useState } from 'react';
import type { Preset } from '../engine/presets';
import { PRESETS } from '../engine/presets';
import { useMenuKeyboard } from '../utils/menuKeys';
import { IconChevronDown } from './icons';

interface Props {
  activePresetId: string | null;
  onOpen: (preset: Preset) => void;
}

/**
 * The teaching presets.
 *
 * These are templates, not saved charts. Choosing one opens a tab with the
 * preset's model loaded; it does not write anything to the library until the
 * user saves it.
 */
export function PresetPicker({ activePresetId, onOpen }: Props) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useMenuKeyboard({
    open,
    onClose: () => setOpen(false),
    menuRef,
    triggerRef,
  });

  return (
    <div className="preset-picker">
      <button
        ref={triggerRef}
        id="preset-trigger"
        type="button"
        className="preset-picker-trigger"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((value) => !value)}
      >
        Teaching cases
        <IconChevronDown width={13} height={13} />
      </button>
      {open && (
        <>
          <div className="picker-scrim" onClick={() => setOpen(false)} aria-hidden />
          <div ref={menuRef} className="preset-menu" role="menu" aria-labelledby="preset-trigger">
            {PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                role="menuitem"
                className={`preset-menu-item ${preset.id === activePresetId ? 'is-active' : ''}`}
                onClick={() => {
                  setOpen(false);
                  onOpen(preset);
                  // The item unmounts with the menu: without this focus drops
                  // to <body> and the next Tab restarts at the page top.
                  triggerRef.current?.focus();
                }}
              >
                <span className="preset-tag">{preset.tag}</span>
                <span className="preset-body">
                  <span className="preset-name">{preset.name}</span>
                  <span className="preset-blurb">{preset.blurb}</span>
                </span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
