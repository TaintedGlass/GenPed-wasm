/**
 * The browser's dataset library, inside the Genomics workspace.
 *
 * A dataset belongs to the library, not to a chart: several charts can attach
 * the same stored calls, each with its own sample → person mapping. This panel
 * lists what is stored, says what this chart is reading, and lets a chart
 * attach or detach without re-importing the file.
 *
 * Deleting is a library action, so it is explicit: a dataset a chart still
 * holds is only deleted after the confirmation says which charts will lose it.
 * Unused records can be collected in one go, and the header reports what the
 * browser says about this origin's storage.
 */
import { useEffect, useRef, useState } from 'react';
import type { DatasetAttachment, DatasetRecord } from '../types/genomics';
import { personTakenBy, suggestSampleMap } from '../genomics/import';
import {
  attachedTo,
  canConfirmDelete,
  formatBytes,
  holdersLine,
  storageLine,
  storedTotal,
  storedTotalLabel,
  unusedRecords,
} from '../genomics/datasetActions';
import {
  emptySampleMap,
  mappedSampleCount,
  withSampleMapping,
  withoutSampleMapping,
} from '../genomics/sampleMap';
import { lockBodyScroll, neighbourIndex, useDialogFocus } from '../utils/dialogFocus';
import { at } from '../utils/at';
import { liveScopesNow, readWorkbenchLeases } from '../utils/workbench';
import type { GenomicsApi } from '../genomics/useGenomics';
import { IconX } from './icons';

interface Props {
  api: GenomicsApi;
  onOpenImport: () => void;
  /** Chart titles by workbench id, so a delete names charts, not just ids. */
  chartTitles?: Record<string, string>;
  /**
   * Workbench ids still held by an open tab or saved family. An attachment to
   * anything else is an orphan and does not keep its dataset "in use".
   */
  liveScopes?: string[];
}

function count(value: number, word: string): string {
  return `${value.toLocaleString()} ${word}${value === 1 ? '' : 's'}`;
}

function when(at: number): string {
  return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function DatasetLibrary({
  api,
  onOpenImport,
  chartTitles = {},
  liveScopes,
}: Props) {
  /** The dataset being mapped, if the user is attaching one. */
  const [target, setTarget] = useState<DatasetRecord | null>(null);
  // Null prototype (sampleMap.ts): a sample may literally be named
  // "__proto__", and on a plain object its mapping would silently vanish.
  const [sampleMap, setSampleMap] = useState<Record<string, string>>(emptySampleMap);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The dataset the delete confirmation is open for. */
  const [deleting, setDeleting] = useState<DatasetRecord | null>(null);
  const [deletingAttachments, setDeletingAttachments] = useState<DatasetAttachment[]>([]);
  const [readingAttachments, setReadingAttachments] = useState(false);
  /** The attachments read failed: [] means unknown, not "not attached". */
  const [attachmentsUnknown, setAttachmentsUnknown] = useState(false);
  const [detachAlso, setDetachAlso] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteDialogRef = useRef<HTMLDivElement | null>(null);
  /** Where the deleting row sat, so focus can land on its neighbour after. */
  const deleteRowIndex = useRef(0);
  /** Newest attach-panel open, so a late attachments read cannot land on another. */
  const deleteSeq = useRef(0);
  /** The chart this panel is showing now, readable from an in-flight callback. */
  const scopeRef = useRef(api.scope);
  scopeRef.current = api.scope;

  // This panel lives across chart switches. An attach panel opened for chart A
  // carries A's sample labels and A's sample→person picks; leaving it open on
  // chart B would map B's people through A's names.
  useEffect(() => {
    setTarget(null);
    setSampleMap(emptySampleMap());
    setBusy(false);
    setNotice(null);
    setError(null);
    deleteSeq.current += 1;
    setDeleting(null);
    setDeletingAttachments([]);
    setReadingAttachments(false);
    setAttachmentsUnknown(false);
    setDetachAlso(false);
    setDeleteError(null);
  }, [api.scope]);

  const attachedId = api.attachment?.datasetId ?? null;
  const attachedRecord = api.library.find((record) => record.id === attachedId) ?? null;

  const beginAttach = (record: DatasetRecord) => {
    setTarget(record);
    // Same prefill as the import wizard: exact id, then exact label, then the
    // mapping a previous attachment used (when its person still exists here),
    // then first unmatched people as the demo path guesses. Every select stays
    // editable and "Skip this sample" remains an explicit choice.
    let suggested = suggestSampleMap(record.individuals, api.persons);
    const taken = new Set(Object.values(suggested));
    const personIds = new Set(api.persons.map((person) => person.id));
    const previous = api.attachmentsByDataset[record.id] ?? [];
    for (const sample of record.individuals) {
      if (Object.hasOwn(suggested, sample)) continue;
      for (const attachment of previous) {
        const personId = attachment.sampleMap?.[sample];
        if (!personId || taken.has(personId) || !personIds.has(personId)) continue;
        suggested = withSampleMapping(suggested, sample, personId);
        taken.add(personId);
        break;
      }
    }
    let next = 0;
    for (const sample of record.individuals) {
      if (Object.hasOwn(suggested, sample)) continue;
      while (next < api.persons.length && taken.has(at(api.persons, next).id)) next += 1;
      if (next >= api.persons.length) break;
      const personId = at(api.persons, next).id;
      suggested = withSampleMapping(suggested, sample, personId);
      taken.add(personId);
    }
    setSampleMap(Object.assign(Object.create(null), suggested));
    setNotice(null);
    setError(null);
  };

  const commit = async () => {
    if (!target) return;
    const askedFor = api.scope;
    setBusy(true);
    const report = await api.attachDataset(target.id, sampleMap);
    // The panel belongs to the chart that opened it: after a switch its notice
    // would describe this chart's attach on another one.
    if (scopeRef.current !== askedFor) return;
    setBusy(false);
    if (report.ok) {
      setTarget(null);
      setSampleMap(emptySampleMap());
      setNotice(report.message);
    } else {
      setError(report.message);
    }
  };

  const detach = async () => {
    const askedFor = api.scope;
    setBusy(true);
    const report = await api.detachDataset();
    if (scopeRef.current !== askedFor) return;
    setBusy(false);
    if (report.ok) {
      setTarget(null);
      setNotice(report.message);
    } else {
      setError(report.message);
    }
  };

  const beginDelete = async (record: DatasetRecord) => {
    const seq = ++deleteSeq.current;
    deleteRowIndex.current = Math.max(
      0,
      api.library.findIndex((entry) => entry.id === record.id),
    );
    setDeleting(record);
    setDeletingAttachments([]);
    setAttachmentsUnknown(false);
    setDetachAlso(false);
    setDeleteError(null);
    setReadingAttachments(true);
    try {
      const attachments = await api.attachmentsFor(record.id);
      if (deleteSeq.current !== seq) return;
      setDeletingAttachments(attachments);
    } catch (cause: unknown) {
      if (deleteSeq.current !== seq) return;
      setAttachmentsUnknown(true);
      setDeleteError(
        cause instanceof Error ? cause.message : 'The attachments could not be read.',
      );
    } finally {
      if (deleteSeq.current === seq) setReadingAttachments(false);
    }
  };

  const closeDelete = () => {
    if (deleteBusy) return;
    // Invalidate the read: a later confirmation must not inherit it.
    deleteSeq.current += 1;
    setDeleting(null);
    setDeletingAttachments([]);
    setAttachmentsUnknown(false);
    setDetachAlso(false);
    setDeleteError(null);
    setReadingAttachments(false);
  };

  // The delete confirmation is a modal inside this workspace, so it owns
  // focus, Tab and Escape itself (the app shell only traps its own dialogs),
  // and it stops the page scrolling behind it for as long as it is open.
  // `useDialogFocus` is shared with other callers, so the lock lives here
  // rather than inside the hook.
  useEffect(() => {
    if (!deleting) return;
    const unlock = lockBodyScroll();
    return unlock;
  }, [deleting]);

  useDialogFocus(deleting !== null, deleteDialogRef, closeDelete, () => {
    // Confirming the delete removes the row the dialog was opened from.
    const rows = [...document.querySelectorAll<HTMLElement>('.gx-library-item')];
    const index = neighbourIndex(deleteRowIndex.current, rows.length);
    if (index < 0) return null;
    const row = at(rows, index);
    return row.querySelector<HTMLElement>('.gx-library-actions .small-button') ?? row;
  });

  const commitDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    const report = await api.deleteDataset(deleting.id, { detach: detachAlso });
    setDeleteBusy(false);
    if (report.ok) {
      setDeleting(null);
      setDeletingAttachments([]);
      setAttachmentsUnknown(false);
      setDetachAlso(false);
      setNotice(report.message);
    } else {
      setDeleteError(report.message);
    }
  };

  // This window cannot see another window's open chart, but its lease is in
  // localStorage. Merging the leases into the live scopes keeps a dataset a
  // chart elsewhere is still reading out of both the "unused" list and the
  // sweep that deletes it. Read again at click time: a window may have opened
  // the chart since the last render.
  const scopesNow = () =>
    liveScopesNow(liveScopes, () => readWorkbenchLeases(), Date.now());
  const scopes = scopesNow();

  const deleteUnused = async () => {
    if (!window.confirm('Delete all unused stored datasets? This cannot be undone.')) return;
    setBusy(true);
    const report = await api.gcDetached({ liveScopes: scopesNow() });
    setBusy(false);
    if (report.ok) setNotice(report.message);
    else setError(report.message);
  };

  const keepData = async () => {
    setBusy(true);
    const report = await api.persistStorage();
    setBusy(false);
    if (report.ok) setNotice(report.message);
    else setError(report.message);
  };

  const mapped = mappedSampleCount(sampleMap);
  const unused = unusedRecords(api.library, api.attachmentsByDataset, scopes);
  const unusedTotal = storedTotal(unused);
  const storageText = storageLine(api.storage);
  // A failed attachments read is an unknown, not "not attached": the confirm
  // stays unavailable until the read succeeds (C9-3).
  const deleteAllowed = deleting
    ? !readingAttachments && !attachmentsUnknown && canConfirmDelete(deletingAttachments, detachAlso)
    : false;

  return (
    <details
      className="gx-library gx-fold"
      aria-label="Dataset library"
      // With a dataset attached the library is management, not the way in:
      // folded by default so the marker table starts on the first screen.
      // With nothing attached it is the way in, so it stays open.
      open={api.dataset ? undefined : true}
    >
      <summary className="gx-library-head">
        <h3>
          Dataset library <span className="gx-muted">· {count(api.library.length, 'stored dataset')}</span>
        </h3>
        <span className="gx-small gx-muted gx-fold-hint">
          {storageText ? `Browser storage: ${storageText}` : api.dataset ? 'attach, detach or delete' : ''}
        </span>
      </summary>

      <div className="gx-library-body">
      <div className="gx-library-head-actions">
        {api.storage.persisted === false && (
          <button
            type="button"
            className="small-button"
            onClick={() => void keepData()}
            disabled={busy}
            title="Ask the browser not to evict this origin's data"
          >
            Keep this data
          </button>
        )}
        <button type="button" className="small-button" onClick={() => void api.refresh()}>
          Refresh
        </button>
      </div>

      {api.libraryError && (
        <p className="gx-error" role="alert">
          The dataset library could not be read: {api.libraryError}{' '}
          <button type="button" className="text-button" onClick={() => void api.refresh()}>
            Retry
          </button>
        </p>
      )}

      {api.library.length === 0 ? (
        // A failed or unfinished read is not an empty library: the error above
        // says what happened, and "No dataset is stored yet" would be a claim
        // we cannot make before the first successful read (C9-1).
        api.libraryError || !api.libraryReady ? null : (
          <div className="gx-library-empty">
            <p className="gx-empty-hint">
              No dataset is stored yet. An imported dataset lives in this browser and can be
              shared by several charts: each chart attaches it with its own sample-to-person
              mapping.
            </p>
            <button type="button" className="primary-button" onClick={onOpenImport}>
              Import genotype data
            </button>
          </div>
        )
      ) : (
        <ul className="gx-library-list">
          {api.library.map((record) => {
            const attached = record.id === attachedId;
            const holders = api.attachmentsByDataset[record.id] ?? [];
            return (
              <li key={record.id} className={`gx-library-item${attached ? ' is-attached' : ''}`}>
                <div className="gx-library-meta">
                  <strong>{record.name}</strong>
                  <span className="gx-muted">
                    {count(record.markerCount, 'marker')} · {count(record.callCount, 'call')} ·{' '}
                    {count(record.individuals.length, 'sample')} ·{' '}
                    {formatBytes(record.storedBytes)} · imported {when(record.importedAt)}
                  </span>
                  <span className="gx-library-holders">
                    {attached && <span className="gx-chip">Attached to this chart</span>}
                    {holdersLine(holders, chartTitles, attached ? api.scope : null) && (
                      <span className="gx-muted gx-small">
                        {holdersLine(holders, chartTitles, attached ? api.scope : null)}
                      </span>
                    )}
                  </span>
                </div>
                <div className="gx-library-actions">
                  {attached ? (
                    <button
                      type="button"
                      className="small-button"
                      onClick={() => void detach()}
                      disabled={busy}
                    >
                      Detach
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="small-button"
                      onClick={() => beginAttach(record)}
                      disabled={busy}
                    >
                      Attach to this chart
                    </button>
                  )}
                  <button
                    type="button"
                    className="small-button danger"
                    onClick={() => void beginDelete(record)}
                    disabled={busy}
                  >
                    Delete
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {unused.length > 0 && (
        <div className="gx-library-unused">
          <p className="gx-small gx-muted">
            Unused datasets ({unused.length} · {storedTotalLabel(unusedTotal)})
          </p>
          <button
            type="button"
            className="small-button"
            onClick={() => void deleteUnused()}
            disabled={busy}
            title="Datasets no open or saved chart holds. Charts in other windows are counted through their leases."
          >
            Delete all unused
          </button>
        </div>
      )}

      {api.attachment && (
        <p className="gx-library-current">
          This chart reads <strong>{attachedRecord?.name ?? api.attachment.datasetId}</strong> ·{' '}
          {count(Object.keys(api.attachment.sampleMap).length, 'sample')} mapped · attached{' '}
          {when(api.attachment.attachedAt)}
        </p>
      )}

      {target && (
        <div className="gx-attach">
          <h4>
            Attach “{target.name}” to this chart
          </h4>
          <p className="gx-small gx-muted">
            Map each sample to a person in this chart. Unmapped samples are skipped and the library
            copy is left unchanged.
            {attachedId ? ' Attaching replaces this chart’s current dataset.' : ''}
          </p>
          <ul className="gx-mapping-list">
            {target.individuals.map((sample) => (
              <li key={sample}>
                <span className="gx-sample">{sample}</span>
                <select
                  aria-label={`Person for sample ${sample}`}
                  value={Object.hasOwn(sampleMap, sample) ? sampleMap[sample] : ''}
                  onChange={(event) =>
                    setSampleMap((current) =>
                      event.target.value
                        ? withSampleMapping(current, sample, event.target.value)
                        : withoutSampleMapping(current, sample),
                    )
                  }
                >
                  <option value="">Skip this sample</option>
                  {api.persons.map((person) => {
                    const takenBy = personTakenBy(sampleMap, person.id, sample);
                    return (
                      <option key={person.id} value={person.id} disabled={takenBy !== null}>
                        {person.label}
                        {takenBy ? ` (already mapped to ${takenBy})` : ''}
                      </option>
                    );
                  })}
                </select>
              </li>
            ))}
          </ul>
          <div className="gx-wizard-actions">
            <button
              type="button"
              className="small-button"
              onClick={() => setTarget(null)}
              disabled={busy}
            >
              Cancel
            </button>
            <span className="gx-wizard-summary">
              {mapped} of {target.individuals.length} sample
              {target.individuals.length === 1 ? '' : 's'} mapped
            </span>
            <button
              type="button"
              className="primary-button"
              onClick={() => void commit()}
              disabled={busy || mapped === 0}
            >
              {busy ? 'Attaching…' : `Attach ${count(mapped, 'sample')}`}
            </button>
          </div>
        </div>
      )}

      {notice && (
        <p className="gx-note" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="gx-error" role="alert">
          {error}
        </p>
      )}

      {deleting && (
        <div
          className="gx-dialog-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeDelete();
          }}
        >
          <div
            ref={deleteDialogRef}
            className="gx-dialog gx-delete-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="gx-delete-title"
          >
            <header className="gx-dialog-head">
              <h2 id="gx-delete-title">Delete “{deleting.name}”?</h2>
              <button
                type="button"
                className="icon-button"
                onClick={closeDelete}
                disabled={deleteBusy}
                aria-label="Close delete confirmation"
              >
                <IconX />
              </button>
            </header>
            <p className="gx-small gx-muted">
              {formatBytes(deleting.storedBytes)} · {count(deleting.markerCount, 'marker')} ·{' '}
              {count(deleting.callCount, 'call')} · {count(deleting.individuals.length, 'sample')}
            </p>
            <p className="gx-warn">This cannot be undone.</p>

            {readingAttachments && <p className="gx-small gx-muted">Reading attachments…</p>}

            {!readingAttachments && deletingAttachments.length > 0 && (
              <div className="gx-delete-attached">
                <p className="gx-small">
                  Attached to {attachedTo(deletingAttachments, chartTitles)}.
                </p>
                <label className="gx-check">
                  <input
                    type="checkbox"
                    checked={detachAlso}
                    onChange={(event) => setDetachAlso(event.target.checked)}
                    disabled={deleteBusy}
                  />
                  Also detach it from those charts
                </label>
                {!detachAlso && (
                  <p className="gx-small gx-muted">
                    Delete is unavailable until you confirm detaching it.
                  </p>
                )}
              </div>
            )}

            {attachmentsUnknown && (
              <p className="gx-small gx-muted">
                Whether other charts hold this dataset is unknown, so Delete stays unavailable
                until the attachments are read.{' '}
                <button
                  type="button"
                  className="text-button"
                  onClick={() => void beginDelete(deleting)}
                  disabled={deleteBusy}
                >
                  Retry
                </button>
              </p>
            )}

            {deleteError && (
              <p className="gx-error" role="alert">
                {deleteError}
              </p>
            )}

            <div className="gx-dialog-actions">
              <button
                type="button"
                className="small-button"
                onClick={closeDelete}
                disabled={deleteBusy}
              >
                Cancel
              </button>
              <button
                type="button"
                className="small-button danger"
                onClick={() => void commitDelete()}
                disabled={deleteBusy || readingAttachments || !deleteAllowed}
              >
                {deleteBusy
                  ? 'Deleting…'
                  : deletingAttachments.length > 0
                    ? 'Detach and delete'
                    : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
      </div>
    </details>
  );
}
