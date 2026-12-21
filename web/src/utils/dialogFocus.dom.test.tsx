// @vitest-environment jsdom
/**
 * The shared dialog focus trap (`useDialogFocus`) on a real DOM: focus moves
 * in, Tab cycles inside, Escape closes, and focus returns to the opener.
 */
import { useRef, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useDialogFocus } from './dialogFocus';

function DialogHarness({ restoreFallback = false }: { restoreFallback?: boolean }) {
  const [open, setOpen] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus(open, dialogRef, () => setOpen(false), () =>
    restoreFallback ? document.getElementById('fallback') : null,
  );
  return (
    <div>
      <button type="button" id="fallback" onClick={() => setOpen(true)}>
        fallback opener
      </button>
      <button type="button" id="opener" onClick={() => setOpen(true)}>
        opener
      </button>
      {open && (
        <div role="dialog" aria-modal="true" aria-label="Test dialog" ref={dialogRef}>
          <button type="button">first</button>
          <input aria-label="middle field" />
          <button type="button" onClick={() => setOpen(false)}>
            last
          </button>
        </div>
      )}
    </div>
  );
}

describe('useDialogFocus', () => {
  it('moves focus to the first control when the dialog opens', async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);
    await user.click(screen.getByRole('button', { name: 'opener' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'first' })).toBe(document.activeElement));
  });

  it('wraps Tab inside the dialog, forward and backward', async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);
    await user.click(screen.getByRole('button', { name: 'opener' }));
    const first = screen.getByRole('button', { name: 'first' });
    const last = screen.getByRole('button', { name: 'last' });
    await waitFor(() => expect(first).toBe(document.activeElement));

    // last -> Tab wraps to first
    last.focus();
    await user.tab();
    expect(first).toBe(document.activeElement);

    // first -> Shift+Tab wraps to last
    first.focus();
    await user.tab({ shift: true });
    expect(last).toBe(document.activeElement);
  });

  it('closes on Escape and restores focus to the opener', async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);
    const opener = screen.getByRole('button', { name: 'opener' });
    await user.click(opener);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeDefined());

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(opener).toBe(document.activeElement));
  });

  it('restores focus to the opener when a dialog button closes it', async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);
    const opener = screen.getByRole('button', { name: 'opener' });
    await user.click(opener);
    await user.click(screen.getByRole('button', { name: 'last' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(opener).toBe(document.activeElement));
  });

  it('falls back to a neighbour when the opener is gone', async () => {
    const user = userEvent.setup();
    render(<DialogHarness restoreFallback />);
    const opener = screen.getByRole('button', { name: 'opener' });
    await user.click(opener);
    // Remove the opener while the dialog is open, like a confirmed delete.
    opener.remove();
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'fallback opener' })).toBe(document.activeElement),
    );
  });
});
