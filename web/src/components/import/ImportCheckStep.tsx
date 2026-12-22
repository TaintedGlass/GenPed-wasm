/**
 * The check step: what the last parse read, counted and warned about before
 * anything is stored.
 */
import type { ParsedImport } from '../../genomics/import';
import type { ImportValidation } from '../../genomics/validation';

interface Props {
  parsed: ParsedImport | null;
  fileName: string;
  validation: ImportValidation | null;
  error: string | null;
}

export function ImportCheckStep({ parsed, fileName, validation, error }: Props) {
  return (
      <section aria-label="Check the import">
        <h3 tabIndex={-1}>Check what was read</h3>
        {parsed && (
          <p className="gx-muted">
            {fileName} · {parsed.markers.length} marker
            {parsed.markers.length === 1 ? '' : 's'} · {parsed.samples.length} sample
            {parsed.samples.length === 1 ? '' : 's'} · {parsed.format} layout
          </p>
        )}
        {validation && (
          <>
            <div className="gx-counts">
              <div className="gx-count">
                <strong>{validation.records.toLocaleString()}</strong>
                <span>records read</span>
              </div>
              <div className="gx-count">
                <strong>{validation.valid.toLocaleString()}</strong>
                <span>valid calls</span>
              </div>
              <div className={`gx-count ${validation.missingValues > 0 ? 'is-warn' : ''}`}>
                <strong>{validation.missingValues.toLocaleString()}</strong>
                <span>no genotype</span>
              </div>
              <div className={`gx-count ${validation.invalidGenotypes > 0 ? 'is-bad' : ''}`}>
                <strong>{validation.invalidGenotypes.toLocaleString()}</strong>
                <span>invalid genotypes</span>
              </div>
              <div className={`gx-count ${validation.duplicateMarkers.length > 0 ? 'is-warn' : ''}`}>
                <strong>{validation.duplicateMarkers.length.toLocaleString()}</strong>
                <span>duplicate markers</span>
              </div>
              <div className={`gx-count ${validation.unrecognisedColumns.length > 0 ? 'is-warn' : ''}`}>
                <strong>{validation.unrecognisedColumns.length.toLocaleString()}</strong>
                <span>unmapped columns</span>
              </div>
            </div>
            {validation.duplicateMarkers.length > 0 && (
              <p className="gx-small">
                Duplicate marker ids: {validation.duplicateMarkers.slice(0, 10).join(', ')}
                {validation.duplicateMarkers.length > 10
                  ? ` …and ${validation.duplicateMarkers.length - 10} more`
                  : ''}
              </p>
            )}
            {validation.unrecognisedColumns.length > 0 && (
              <p className="gx-small">
                Columns not mapped: {validation.unrecognisedColumns.join(', ')}
              </p>
            )}
            {validation.warnings.length > 0 && (
              <details className="gx-warnings" open>
                <summary>
                  {validation.warnings.length} warning
                  {validation.warnings.length === 1 ? '' : 's'}
                </summary>
                <ul>
                  {validation.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </details>
            )}
            <p className="gx-note">
              Nothing is discarded at this step. Missing and invalid calls are kept with their
              status, and every unmapped column is named above.
            </p>
          </>
        )}
        {error && (
          <p className="gx-error" role="alert">
            {error}
          </p>
        )}
      </section>
  );
}
