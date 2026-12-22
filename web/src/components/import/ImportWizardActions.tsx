/**
 * The wizard's action bar: one button set per step, outside the body so the
 * dialog keeps a fixed reserved height and the buttons stay on its floor.
 */
import type { ReadImportFileResult } from '../../genomics/formats';
import type { MappingSuggestion } from '../../genomics/mapping';
import type { ImportValidation } from '../../genomics/validation';
import type { ImportReport } from '../../genomics/useGenomics';
import { plural } from '../../utils/plural';
import { SOURCE_KIND_LABELS, type Step } from './model';

interface Props {
  step: Step;
  source: ReadImportFileResult | null;
  fileName: string;
  suggestion: MappingSuggestion | null;
  busy: boolean;
  canMap: boolean;
  validation: ImportValidation | null;
  report: ImportReport | null;
  mappedCount: number;
  samples: string[];
  unmappedSamples: string[];
  onStep: (step: Step) => void;
  previewValidation: () => void;
  startImport: () => void;
  backFromCheck: () => void;
  backFromImport: () => void;
  clearSamples: () => void;
  close: () => void;
  commit: () => Promise<void>;
}

export function ImportWizardActions({
  step,
  source,
  fileName,
  suggestion,
  busy,
  canMap,
  validation,
  report,
  mappedCount,
  samples,
  unmappedSamples,
  onStep,
  previewValidation,
  startImport,
  backFromCheck,
  backFromImport,
  clearSamples,
  close,
  commit,
}: Props) {
  return (
    <footer className="gx-wizard-actions">
      {step === 1 && (
        <>
          <span className="gx-wizard-summary">
            {source
              ? `${fileName} · ${SOURCE_KIND_LABELS[source.kind]} · ${plural(suggestion?.header.length ?? 0, 'column')}`
              : 'Choose a file to continue.'}
          </span>
          <button
            type="button"
            className="primary-button gx-wizard-next"
            onClick={() => onStep(2)}
            disabled={!source || !suggestion || busy}
          >
            Next: map columns
          </button>
        </>
      )}
      {step === 2 && (
        <>
          <button type="button" className="small-button" onClick={() => onStep(1)}>
            Back
          </button>
          <button
            type="button"
            className="primary-button gx-wizard-next"
            onClick={previewValidation}
            disabled={!canMap || busy}
          >
            {busy ? 'Checking…' : 'Check the data'}
          </button>
        </>
      )}
      {step === 3 && (
        <>
          <button
            type="button"
            className="small-button"
            onClick={backFromCheck}
          >
            Back
          </button>
          {!validation && (
            <span className="gx-wizard-summary">
              Nothing has been checked yet — go Back and choose “Check the data”.
            </span>
          )}
          {validation?.valid === 0 && (
            <span className="gx-wizard-summary">
              No usable calls were read, so there is nothing to match.
            </span>
          )}
          <button
            type="button"
            className="primary-button gx-wizard-next"
            onClick={startImport}
            disabled={!validation || validation.valid === 0}
            title={
              !validation
                ? 'Check the data first (Back, then “Check the data”)'
                : validation.valid === 0
                  ? 'No usable calls were read'
                  : undefined
            }
          >
            Match samples
          </button>
        </>
      )}
      {step === 4 && (
        <>
          {!report?.ok && (
            <button type="button" className="small-button" onClick={backFromImport} disabled={busy}>
              Back
            </button>
          )}
          <button
            type="button"
            className="small-button"
            onClick={clearSamples}
            disabled={busy || mappedCount === 0}
          >
            Clear all
          </button>
          <span className="gx-wizard-summary">
            {mappedCount} of {samples.length} sample{samples.length === 1 ? '' : 's'} mapped
            {unmappedSamples.length > 0
              ? ` · ${unmappedSamples.slice(0, 5).join(', ')}${
                  unmappedSamples.length > 5 ? ` and ${unmappedSamples.length - 5} more` : ''
                } will be skipped`
              : ''}
          </span>
          {report?.ok ? (
            <button type="button" className="primary-button" onClick={close}>
              Done
            </button>
          ) : (
            <button
              type="button"
              className="primary-button"
              onClick={() => void commit()}
              disabled={busy || mappedCount === 0}
            >
              {busy
                ? 'Importing…'
                : `Import ${mappedCount} sample${mappedCount === 1 ? '' : 's'}`}
            </button>
          )}
        </>
      )}
    </footer>
  );
}
