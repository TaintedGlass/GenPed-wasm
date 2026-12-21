/**
 * The confirmation before a workspace restore.
 *
 * A restore writes into the same browser storage the user's work lives in, so
 * it says first what the merge will do, using the counts the restore itself
 * computes. Nothing is written until the button is pressed.
 */
import type { BackupProgress } from '../genomics/backup';
import type { WorkspaceRestorePrompt } from './useWorkspaceBackup';

interface Props {
  prompt: WorkspaceRestorePrompt | null;
  busy: boolean;
  progress: BackupProgress | null;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

function when(at: number): string {
  if (!at) return 'date not recorded';
  return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function tally(count: number, word: string): string {
  return `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`;
}

export function WorkspaceRestoreDialog({
  prompt,
  busy,
  progress,
  error,
  onCancel,
  onConfirm,
}: Props) {
  if (!prompt) return null;
  const { preview, backup } = prompt;
  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div
        className="family-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="restore-backup-title"
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || busy) return;
          event.stopPropagation();
          onCancel();
        }}
      >
        <h2 id="restore-backup-title">Restore workspace backup?</h2>
        <p>
          “{prompt.fileName}” · exported {when(backup.exportedAt)} ·{' '}
          {tally(preview.library.datasets, 'genomic dataset')} ·{' '}
          {tally(backup.counts.families, 'saved chart')} · {tally(backup.counts.tabs, 'tab')}
        </p>
        <p>
          Restoring <strong>merges</strong> the backup into this browser. Nothing is
          deleted: saved charts, tabs and genomic datasets that are not in the backup
          stay as they are.
        </p>
        <ul className="gx-small gx-muted">
          <li>
            Saved charts: {preview.families.added} added, {preview.families.updated} updated
            from a newer copy in the backup, {preview.families.kept} kept as they are.
          </li>
          <li>
            Open tabs: {preview.tabs.added} added, {preview.tabs.replaced} replaced (they
            had no unsaved edits), {preview.tabs.kept} kept because they have unsaved
            edits or already match.
          </li>
          <li>
            Genomic library: {tally(preview.library.datasets, 'dataset')} (
            {tally(preview.library.calls, 'call')}, {tally(preview.library.markers, 'marker')}
            ). Existing records are kept; missing ones are added.
          </li>
          <li>
            Chart attachments: {tally(preview.library.attachments, 'attachment')}. An
            existing attachment for the same chart is kept; a new one reconnects its chart
            to its dataset.
          </li>
        </ul>
        {prompt.warnings.map((warning, index) => (
          <p key={`${index}-${warning}`}>{warning}</p>
        ))}
        {progress && (
          <p role="status">
            Restoring… {progress.label} ({progress.done} of {progress.total})
          </p>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="small-button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? 'Restoring…' : 'Restore (merge)'}
          </button>
        </div>
      </div>
    </div>
  );
}
