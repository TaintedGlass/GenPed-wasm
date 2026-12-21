/**
 * The checks a reviewer runs before trusting anything else on the screen.
 *
 * Collapsed by default: the pedigree and the marker table are what people came
 * for, and a sample-identity problem is something to look up, not to shout
 * about. Every row states the statistic and the threshold it crossed — never a
 * verdict about the sample.
 */
import type { QcReport } from '../genomics/qc';
import { formatPercentCell } from '../utils/percent';

/** QC proportions keep the plain rounding: a 0.04% call rate is 0.0%, not "<0.1%". */
const percent = (value: number | null) => formatPercentCell(value, { indicateBelow: false });

interface Props {
  report: QcReport;
  labelOf: (id: string) => string;
  sites: number;
}

const fixed = (value: number | null, digits = 3) =>
  value === null ? '—' : value.toFixed(digits);

export function QcPanel({ report, labelOf, sites }: Props) {
  const flagged = report.warnings.length > 0;

  return (
    <details className={`gx-panel gx-qc${flagged ? ' has-warning' : ''}`}>
      <summary>
        Sample and pair checks
        {flagged && <span className="gx-chip gx-qc-flag">{report.warnings.length} to review</span>}
      </summary>

      <p className="gx-muted gx-small">
        {sites.toLocaleString()} autosomal site{sites === 1 ? '' : 's'} read
        {report.truncated ? ', part of the dataset' : ''}. Kinship is the KING-robust
        coefficient: 0.25 for a parent and child, 0.5 for one sample read twice.
        Heterozygosity is a share of a sample&apos;s called sites, and kinship a share of a
        pair&apos;s comparable sites. Each needs at least 20 sites; below that the cell shows
        —. These are prompts to re-check the sample map — not findings about a person.
      </p>

      {flagged && (
        <ul className="gx-qc-warnings">
          {report.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}

      <div className="gx-table-scroll"><table className="gx-table gx-qc-table">
        <caption>Per sample</caption>
        <thead>
          <tr>
            <th scope="col">Individual</th>
            <th scope="col" className="is-numeric">Called</th>
            <th scope="col" className="is-numeric">Heterozygosity</th>
            <th scope="col" className="is-numeric">Call rate</th>
            <th scope="col" className="is-numeric">Mean quality</th>
          </tr>
        </thead>
        <tbody>
          {report.samples.map((sample) => (
            <tr key={sample.individualId}>
              <td>{labelOf(sample.individualId)}</td>
              <td className="is-numeric">{sample.called.toLocaleString()}</td>
              <td className="is-numeric">
                {sample.heterozygosity === null ? (
                  <span title={`${sample.called} called sites; needs 20`}>— (needs 20 sites)</span>
                ) : (
                  percent(sample.heterozygosity)
                )}
                {sample.outlier && (
                  <span className="gx-qc-flag">{sample.outlier === 'high' ? ' high' : ' low'}</span>
                )}
              </td>
              <td className="is-numeric">{percent(sample.callRate)}</td>
              <td className="is-numeric">{sample.meanQuality === null ? '—' : sample.meanQuality.toFixed(1)}</td>
            </tr>
          ))}
        </tbody>
      </table></div>

      {report.pairs.length > 0 && (
        <div className="gx-table-scroll"><table className="gx-table gx-qc-table">
          <caption>Per pair</caption>
          <thead>
            <tr>
              <th scope="col">Pair</th>
              <th scope="col" className="is-numeric">Kinship</th>
              <th scope="col">Band</th>
              <th scope="col" className="is-numeric">IBS0 / 1 / 2</th>
              <th scope="col" className="is-numeric">Sites</th>
            </tr>
          </thead>
          <tbody>
            {report.pairs.map((pair) => (
              <tr key={`${pair.a}:${pair.b}`}>
                <td>
                  {labelOf(pair.a)} · {labelOf(pair.b)}
                </td>
                <td className="is-numeric">
                  {pair.kinship === null ? (
                    <span title={`${pair.sites} comparable sites; needs 20`}>
                      — (needs 20 sites)
                    </span>
                  ) : (
                    fixed(pair.kinship)
                  )}
                </td>
                <td>{pair.band}</td>
                <td className="is-numeric">
                  {pair.ibs0} / {pair.ibs1} / {pair.ibs2}
                </td>
                <td className="is-numeric">{pair.sites}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}

      {report.relatedness.length > 0 && (
        <div className="gx-table-scroll"><table className="gx-table gx-qc-table">
          <caption>Pedigree vs genotypes</caption>
          <thead>
            <tr>
              <th scope="col">Pair</th>
              <th scope="col">Expected from pedigree</th>
              <th scope="col">From genotypes</th>
              <th scope="col">Reading</th>
            </tr>
          </thead>
          <tbody>
            {report.relatedness.map((entry) => (
              <tr key={`${entry.a}:${entry.b}`}>
                <td>
                  {labelOf(entry.a)} · {labelOf(entry.b)}
                </td>
                <td className="is-numeric">{fixed(entry.expected)}</td>
                <td className="is-numeric">{fixed(entry.observed)}</td>
                <td>
                  {entry.verdict === 'consistent'
                    ? 'consistent'
                    : entry.verdict === 'more-related'
                      ? 'closer than the pedigree says'
                      : 'more distant than the pedigree says'}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}

      {report.sexChecks.length > 0 && (
        <div className="gx-table-scroll"><table className="gx-table gx-qc-table">
          <caption>Sex check</caption>
          <thead>
            <tr>
              <th scope="col">Individual</th>
              <th scope="col">Recorded</th>
              <th scope="col">Calls suggest</th>
              <th scope="col">X heterozygosity</th>
              <th scope="col">Y call rate</th>
              <th scope="col">Reading</th>
            </tr>
          </thead>
          <tbody>
            {report.sexChecks.map((check) => (
              <tr key={check.individualId}>
                <td>{labelOf(check.individualId)}</td>
                <td>{check.recorded ?? 'not stated'}</td>
                <td>{check.inferred ? check.inferred.toLowerCase() : '—'}</td>
                <td className="is-numeric">{percent(check.xHet)}</td>
                <td className="is-numeric">{percent(check.yCallRate)}</td>
                <td>
                  {check.verdict === 'concordant'
                    ? 'Consistent with the calls'
                    : check.verdict === 'discordant'
                      ? 'Discordant — check the source data'
                      : check.verdict === 'not recorded'
                        ? 'Not recorded'
                        : 'Insufficient data'}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}

      <p className="gx-muted gx-small">
        A discordant sex check or a high heterozygosity can also come from a poor assay, a small
        panel, or a variant caller's settings. Confirm against the source data before changing the
        pedigree.
      </p>
    </details>
  );
}
