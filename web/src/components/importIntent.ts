/**
 * A one-shot hint passed to the import dialog when it opens.
 *
 * The dialog is mounted by the app shell, so a workspace action cannot hand it
 * props directly. The queue keeps the request explicit: an action says where
 * the wizard should start, and the wizard takes it exactly once, on open.
 */
export type ImportTemplate = 'wide' | 'long';

export interface ImportIntent {
  /** 1 select source, 2 mapping, 3 validation, 4 sample mapping. */
  step: 1 | 2 | 3 | 4;
  /** Preselected format id from FORMAT_OPTIONS. */
  format?: string;
  /** Predefined column layout for "Use a template". */
  template?: ImportTemplate;
  /**
   * Map the file's samples onto the chart's first people, in order, when the
   * sample names carry no hint (the bundled demo calls them S-01…). The map
   * stays editable; people beyond the sample count are left alone.
   */
  mapSamplesToFirstPeople?: boolean;
}

let queued: ImportIntent | null = null;

export function queueImportIntent(intent: ImportIntent): void {
  queued = intent;
}

export function takeImportIntent(): ImportIntent | null {
  const intent = queued;
  queued = null;
  return intent;
}
