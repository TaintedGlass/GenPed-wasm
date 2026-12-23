/**
 * The small (i) beside a workbench heading.
 *
 * Hover opens it, click or Enter toggles it, Escape closes it, and moving focus
 * out of it closes it too — so it works with the mouse and without one. It is a
 * real button with aria-expanded, not a title attribute: the text is long, has
 * lists in it, and has to be readable on a phone.
 */
import { useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { WORKSPACE_HELP } from '../help/workspaceHelp';

interface Props {
  kind: keyof typeof WORKSPACE_HELP;
  /** Optional chart/case note folded into the same help popover. */
  notes?: string;
  /** Open the panel above the button when it sits near the bottom of the screen. */
  placement?: 'below' | 'above';
}

export function WorkspaceInfo({ kind, notes, placement = 'below' }: Props) {
  const help = WORKSPACE_HELP[kind];
  const [open, setOpen] = useState(false);
  /** Opened by a click rather than hover: then it stays until dismissed. */
  const [pinned, setPinned] = useState(false);
  /** Space below the button, measured when it opens: a short window scrolls the
      panel instead of pushing its bottom off the screen. */
  const [room, setRoom] = useState<number | null>(null);
  /** Horizontal nudge so the panel never leaves the viewport. */
  const [offset, setOffset] = useState(0);
  const tip = useRef<HTMLDivElement>(null);
  const id = useId();

  const show = () => {
    const box = tip.current?.getBoundingClientRect();
    if (box) {
      setRoom(
        placement === 'above'
          ? Math.max(160, Math.round(box.top - 24))
          : Math.max(160, Math.round(window.innerHeight - box.bottom - 24)),
      );
      const width = Math.min(360, window.innerWidth * 0.86);
      const maxLeft = window.innerWidth - width - 12;
      setOffset(Math.min(Math.max(12, box.left), Math.max(12, maxLeft)) - box.left);
    }
    setOpen(true);
  };

  const dismiss = () => {
    setPinned(false);
    setOpen(false);
  };

  return (
    <div
      className={`info-tip ${placement === 'above' ? 'info-tip--above' : ''}`}
      ref={tip}
      onMouseEnter={show}
      onMouseLeave={() => {
        if (!pinned) setOpen(false);
      }}
      onBlur={(event) => {
        // React's blur bubbles: only close when focus left the whole tip.
        if (!event.currentTarget.contains(event.relatedTarget)) dismiss();
      }}
    >
      <button
        type="button"
        className="info-button"
        aria-label={`How to use ${help.label}: what it does, what it will not do, and tips`}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          if (pinned) {
            dismiss();
          } else {
            // Hover may already have opened it; a click pins it instead of
            // closing what the pointer just revealed.
            setPinned(true);
            show();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') dismiss();
        }}
      >
        {/* The ring is drawn on this span, not the button: the button keeps the
            24px target while the visible glyph stays a precise 18px circle. */}
        <span className="info-glyph" aria-hidden>
          i
        </span>
      </button>
      {open && (
        <Panel id={id} label={help.label} maxHeight={room} offset={offset}>
          {notes && (
            <>
              <p className="info-panel-title">Case notes</p>
              <p>{notes}</p>
            </>
          )}
          <p>{help.purpose}</p>
          <p className="info-panel-title">What it will not tell you</p>
          <ul>
            {help.limits.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <p className="info-panel-title">Getting going</p>
          <ul>
            {help.tips.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}

function Panel({
  id,
  label,
  maxHeight,
  offset,
  children,
}: {
  id: string;
  label: string;
  maxHeight: number | null;
  offset: number;
  children: ReactNode;
}) {
  return (
    <div
      className="info-panel"
      id={id}
      role="note"
      aria-label={`${label} help`}
      // The panel scrolls (max-height + overflow): focusable so the keyboard
      // can reach the overflow with arrows and PageDown.
      tabIndex={0}
      style={{
        '--info-left': `${offset}px`,
        ...(maxHeight === null ? {} : { '--info-max-height': `${maxHeight}px` }),
      } as CSSProperties}
    >
      {children}
    </div>
  );
}
