/**
 * The parent-child consistency table.
 *
 * Collapsed like the other checks, and worded as a prompt: an inconsistent call
 * is a reason to look at the sample map or the parent link, never a finding
 * about a person.
 */
import type { MendelianReport } from '../genomics/mendelian';

interface Props {
  report: MendelianReport;
  labelOf: (id: string) => string;
}

export function MendelianPanel({ report, labelOf }: Props) {
  const flagged = report.violations.length > 0;

  return (
    <details className={`gx-panel gx-qc gx-mendel${flagged ? ' has-warning' : ''}`}>
      <summary>
        Mendelian consistency
        {flagged && (
          <span className="gx-chip gx-qc-flag">
            {report.violations.length} inconsistent
          </span>
        )}
      </summary>

      <p className="gx-muted gx-small">
        {report.checked.toLocaleString()} child–parent comparison
        {report.checked === 1 ? '' : 's'} over autosomal calls. A call
        that cannot be drawn from the recorded parents is a prompt to check the sample map or the
        parent link: a genotyping error, a de novo allele and a wrong parent all look the same here.
      </p>

      {report.warnings.length > 0 && (
        <ul className="gx-qc-warnings">
          {report.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}

      {flagged && (
        <div className="gx-table-scroll"><table className="gx-table gx-qc-table">
          <caption>Inconsistent calls</caption>
          <thead>
            <tr>
              <th scope="col">Child</th>
              <th scope="col">Marker</th>
              <th scope="col">Child call</th>
              <th scope="col">Parents’ calls</th>
              <th scope="col">Why</th>
            </tr>
          </thead>
          <tbody>
            {report.violations.map((violation) => (
              <tr key={`${violation.childId}:${violation.markerId}`}>
                <td>{labelOf(violation.childId)}</td>
                <td>{violation.markerId}</td>
                <td className="is-numeric">{violation.childGenotype}</td>
                <td className="is-numeric">
                  {[
                    violation.motherId
                      ? `${labelOf(violation.motherId)} ${violation.motherGenotype}`
                      : null,
                    violation.fatherId
                      ? `${labelOf(violation.fatherId)} ${violation.fatherGenotype}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </td>
                <td>
                  {violation.reason === 'not-from-parents'
                    ? 'not from the parents'
                    : 'no shared allele'}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}

      {!flagged && report.checked > 0 && (
        <p className="gx-muted gx-small">
          Every compared call can be drawn from the recorded parents.
        </p>
      )}

      <p className="gx-muted gx-small">
        Autosomal markers only; the sex chromosomes need hemizygosity rules per sex. This check says
        a call is inconsistent, not which of its explanations is true.
      </p>
    </details>
  );
}
