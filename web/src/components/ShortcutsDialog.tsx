/**
 * The keyboard and gesture reference.
 *
 * Every shortcut the app listens for, plus the pointer gestures that are
 * otherwise discoverable only by trying them. Kept as data so the sheet and
 * the handlers can be checked against each other by eye in one place.
 */
interface Props {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS: Array<[string, string]> = [
  ['Ctrl/Cmd + K', 'Command palette: every action, and a jump to any person'],
  ['?', 'This sheet'],
  ['Ctrl/Cmd + S', 'Save the open chart to charts'],
  ['Ctrl/Cmd + Z', 'Undo the chart'],
  ['Ctrl/Cmd + Y', 'Redo the chart'],
  ['Alt + 1 / 2 / 3', 'Pedigree, Genomics or Inheritance workspace'],
  ['Enter / arrow keys', 'On the chart: select a person, or nudge them'],
  ['Esc', 'Leave link or zoom mode; close the topmost dialog or menu'],
];

const GESTURES: Array<[string, string]> = [
  ['Click a node', 'Select the person and open their editor'],
  ['Drag a node', 'Move it; Auto layout puts it back'],
  ['Scroll on the chart', 'Zoom around the pointer'],
  ['Hold and drag', 'Pan the sheet'],
  ['Middle-click a tab', 'Close it'],
  ['Right-click the chart name', 'Rename it (also double-click or F2)'],
];

export function ShortcutsDialog({ open, onClose }: Props) {
  if (!open) return null;
  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="family-modal shortcuts-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-title"
      >
        <div className="shortcuts-head">
          <h2 id="shortcuts-title">Keys and gestures</h2>
          <button type="button" className="small-button" onClick={onClose}>
            Close
          </button>
        </div>
        <table className="gx-table">
          <caption>Keyboard</caption>
          <tbody>
            {SHORTCUTS.map(([keys, meaning]) => (
              <tr key={keys}>
                <th scope="row">
                  <kbd>{keys}</kbd>
                </th>
                <td>{meaning}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <table className="gx-table">
          <caption>Pointer</caption>
          <tbody>
            {GESTURES.map(([gesture, meaning]) => (
              <tr key={gesture}>
                <th scope="row">{gesture}</th>
                <td>{meaning}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
