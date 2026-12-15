/**
 * Pure decisions behind the dataset library's lifecycle controls.
 *
 * Sizes, storage lines and the attached-delete rule live here so they can be
 * tested without a browser database or a React renderer. The store owns what
 * actually happens; these functions only decide what the UI may offer and how
 * it says it.
 */
import type { DatasetAttachment, DatasetRecord } from '../types/genomics';

/** What the browser reports about this origin's storage. Null means unknown. */
export interface StorageEstimate {
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
}

export const EMPTY_STORAGE: StorageEstimate = {
  usage: null,
  quota: null,
  persisted: null,
};

/**
 * A human-readable size. A record imported before sizes were recorded has no
 * number, and saying so is better than inventing one from its call count.
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return 'size not recorded';
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

/** The storage line under the library header, or null when nothing is known. */
export function storageLine(storage: StorageEstimate): string | null {
  if (storage.usage === null && storage.quota === null) return null;
  if (storage.usage !== null && storage.quota !== null) {
    return `${formatBytes(storage.usage)} of ${formatBytes(storage.quota)} used`;
  }
  return storage.usage !== null
    ? `${formatBytes(storage.usage)} used`
    : `${formatBytes(storage.quota)} available`;
}

/** The name to show for a chart workbench: its title when one is known. */
export function chartLabel(scope: string, titles: Record<string, string> = {}): string {
  // The titles are keyed by workbench id, which is external data: reading
  // `titles['constructor']` on a plain object returns an inherited function,
  // and `.trim()` on it would throw.
  const title = Object.hasOwn(titles, scope) ? titles[scope]?.trim() : undefined;
  return title ? title : scope;
}

/** "2 charts: Family A, Family B" for the delete confirmation. */
export function attachedTo(
  attachments: DatasetAttachment[],
  titles: Record<string, string> = {},
): string {
  const names = attachments.map((attachment) => chartLabel(attachment.scope, titles));
  return `${attachments.length} chart${attachments.length === 1 ? '' : 's'}: ${names.join(', ')}`;
}

/**
 * The line under a library row that names the charts holding a dataset.
 *
 * "Also attached" only when this chart is one of them: for a dataset this
 * chart is not reading, the plain "Attached to" is the truth.
 */
export function holdersLine(
  holders: DatasetAttachment[],
  titles: Record<string, string>,
  attachedScope: string | null,
): string | null {
  const others = attachedScope
    ? holders.filter((holder) => holder.scope !== attachedScope)
    : holders;
  if (others.length === 0) return null;
  return `${attachedScope ? 'Also attached to' : 'Attached to'} ${attachedTo(others, titles)}`;
}

/**
 * Whether the delete confirmation may proceed. An attached dataset needs the
 * explicit detach tick; the store refuses it otherwise.
 */
export function canConfirmDelete(
  attachments: DatasetAttachment[],
  detach: boolean,
): boolean {
  return attachments.length === 0 || detach;
}

/**
 * Datasets no chart has attached, which garbage collection may remove.
 *
 * With `liveScopes`, an attachment to a workbench no tab or saved family holds
 * any more is an orphan: its chart is gone, so it must not keep the dataset in
 * the library forever. Without it, every stored attachment counts.
 */
export function unusedRecords(
  records: DatasetRecord[],
  attachmentsByDataset: Record<string, DatasetAttachment[] | undefined>,
  liveScopes?: string[],
): DatasetRecord[] {
  const live = liveScopes ? new Set(liveScopes) : null;
  return records.filter((record) => {
    const holders = attachmentsByDataset[record.id] ?? [];
    return live ? !holders.some((holder) => live.has(holder.scope)) : holders.length === 0;
  });
}

/**
 * Sum of the recorded sizes. `complete` is false when any record predates the
 * measurement, so the UI can say so instead of presenting a partial total as
 * the whole story.
 */
export function storedTotal(records: DatasetRecord[]): {
  bytes: number;
  complete: boolean;
} {
  let bytes = 0;
  let complete = true;
  for (const record of records) {
    if (typeof record.storedBytes === 'number') bytes += record.storedBytes;
    else complete = false;
  }
  return { bytes, complete };
}

/** The total as a label: an exact size, or a size plus what is not recorded. */
export function storedTotalLabel(total: { bytes: number; complete: boolean }): string {
  if (total.complete) return formatBytes(total.bytes);
  return total.bytes > 0
    ? `${formatBytes(total.bytes)} + unrecorded`
    : 'size not recorded';
}
