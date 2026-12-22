/**
 * The sample step: which person each sample belongs to, paged so a large
 * cohort mounts a hundred rows at a time.
 */
import type { Dispatch, SetStateAction } from 'react';
import type { GenomicsApi } from '../../genomics/useGenomics';
import type { ImportReport } from '../../genomics/useGenomics';
import { withSampleMapping, withoutSampleMapping } from '../../genomics/sampleMap';
import { plural } from '../../utils/plural';
import { SAMPLE_PAGE } from './model';

interface Props {
  fileName: string;
  samples: string[];
  guessedCount: number;
  sampleStats: Map<string, { calls: number; missing: number }>;
  visibleSampleCount: number;
  setVisibleSampleCount: Dispatch<SetStateAction<number>>;
  sampleMap: Record<string, string>;
  setSampleMap: Dispatch<SetStateAction<Record<string, string>>>;
  personOwner: Map<string, string>;
  persons: GenomicsApi['persons'];
  report: ImportReport | null;
  error: string | null;
}

export function ImportSamplesStep({
  fileName,
  samples,
  guessedCount,
  sampleStats,
  visibleSampleCount,
  setVisibleSampleCount,
  sampleMap,
  setSampleMap,
  personOwner,
  persons,
  report,
  error,
}: Props) {
  return (
      <section aria-label="Match samples to people">
        <h3 tabIndex={-1}>Which person is each sample?</h3>
        <p className="gx-muted">
          {fileName} · {samples.length} sample{samples.length === 1 ? '' : 's'}. Unmapped
          samples are skipped, never guessed.
        </p>
        {guessedCount > 0 && (
          <p className="gx-small gx-muted">
            {plural(guessedCount, 'mapping was', 'mappings were')} suggested from the chart’s
            first people. Every row stays editable.
          </p>
        )}
        <ul className="gx-mapping-list gx-mapping-import">
          <li className="gx-mapping-head" aria-hidden="true">
            <span>Sample · records</span>
            <span>Person</span>
          </li>
          {samples.slice(0, visibleSampleCount).map((sample, index) => {
            const stats = sampleStats.get(sample);
            return (
            <li key={`${sample}-${index}`}>
              <span className="gx-sample">
                {sample}
                {stats && (
                  <span className="gx-sample-meta">
                    {' '}
                    · {plural(stats.calls, 'call')}
                    {stats.missing > 0 ? `, ${stats.missing} no genotype` : ''}
                  </span>
                )}
              </span>
              <select
                aria-label={`Person for sample ${sample}`}
                value={Object.hasOwn(sampleMap, sample) ? sampleMap[sample] : ''}
                onChange={(event) =>
                  // withSampleMapping copies into a null-prototype object:
                  // a plain `{...current}` copy would lose a sample
                  // literally named "__proto__" (see genomics/sampleMap.ts).
                  setSampleMap((current) =>
                    event.target.value
                      ? withSampleMapping(current, sample, event.target.value)
                      : withoutSampleMapping(current, sample),
                  )
                }
              >
                <option value="">Skip this sample</option>
                {persons.map((person) => {
                  const owner = personOwner.get(person.id);
                  const takenBy = owner !== undefined && owner !== sample ? owner : null;
                  return (
                    <option key={person.id} value={person.id} disabled={takenBy !== null}>
                      {person.label}
                      {takenBy ? ` (already mapped to ${takenBy})` : ''}
                    </option>
                  );
                })}
              </select>
            </li>
            );
          })}
          {samples.length > visibleSampleCount && (
            <li>
              <button
                type="button"
                className="small-button"
                onClick={() => setVisibleSampleCount((count) => count + SAMPLE_PAGE)}
              >
                Show {Math.min(SAMPLE_PAGE, samples.length - visibleSampleCount).toLocaleString()}{' '}
                more of {samples.length.toLocaleString()} samples
              </button>
            </li>
          )}
        </ul>

        {report && (
          <div
            className={`gx-report ${report.ok ? 'is-ok' : 'is-bad'}`}
            // A failure is urgent and must be announced even though it
            // mounts together with its text; success stays polite.
            role={report.ok ? 'status' : 'alert'}
          >
            <p>{report.message}</p>
            {report.diff && (
              <p className="gx-small gx-muted">
                {report.diff.callsGained} calls gained · {report.diff.callsLost} lost ·{' '}
                {report.diff.callsChanged} changed
              </p>
            )}
            {report.warnings.length > 0 && (
              <ul>
                {report.warnings.slice(0, 8).map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
                {report.warnings.length > 8 && <li>…and {report.warnings.length - 8} more.</li>}
              </ul>
            )}
          </div>
        )}

        {error && (
          <p className="gx-error" role="alert">
            {error}
          </p>
        )}
      </section>
  );
}
