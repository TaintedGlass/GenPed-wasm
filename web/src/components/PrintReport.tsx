/**
 * The paper report: a print-only section that becomes the page when the user
 * prints or saves as PDF.
 *
 * The interactive shell is hidden by the print stylesheet, so this component
 * carries everything a report needs: chart title and date, the clean unzoomed
 * pedigree SVG, the six-model verdict table, the selected person's risk
 * summary, and the generated methods paragraph.
 */
import { useEffect, useRef, type RefObject } from 'react';
import type { AnalysisReport, Person, SolverConfig } from '../types/genetics';
import { MODES } from '../types/genetics';
import { formatLog10BF, log10BayesFactors } from '../engine/bayes';
import { APP_VERSION, buildSnapshot, methodsText, type SnapshotInput } from '../repro/export';
import { formatPercent } from '../utils/percent';
import { modeStatusLabel, modeStatusOf } from '../utils/modeStatus';
import { printSvgMarkup } from '../utils/export';

interface Props {
  title: string;
  report: AnalysisReport;
  persons: Person[];
  selected: Person | null;
  config: SolverConfig;
  dataset: SnapshotInput['dataset'];
  evidence: {
    evidence: SnapshotInput['evidence'];
    dosages: SnapshotInput['dosages'];
    records: SnapshotInput['records'];
  };
  svgRef: RefObject<SVGSVGElement | null>;
  /** Injectable clock so the header date is testable. */
  now?: Date;
}

const percent = (value: number | null | undefined): string =>
  formatPercent(value ?? null, { nullText: '—', trimZero: true });

function phenotypeText(person: Person): string {
  if (person.affected === true) return 'Affected';
  if (person.affected === false) return 'Unaffected';
  return 'Not recorded';
}

function modeName(mode: string): string {
  return MODES.find((entry) => entry.id === mode)?.name ?? mode;
}

export function PrintReport({
  title,
  report,
  persons,
  selected,
  config,
  dataset,
  evidence,
  svgRef,
  now = new Date(),
}: Props) {
  const svgHostRef = useRef<HTMLDivElement | null>(null);

  // Capture the live chart as clean markup right before printing, so a
  // zoomed-in view cannot crop the printed pedigree and Ctrl+P works too.
  useEffect(() => {
    const capture = () => {
      const svg = svgRef.current;
      const host = svgHostRef.current;
      if (!svg || !host) return;
      host.innerHTML = printSvgMarkup(svg);
    };
    window.addEventListener('beforeprint', capture);
    return () => window.removeEventListener('beforeprint', capture);
  }, [svgRef]);

  const chartTitle = title || 'Untitled chart';
  const printedOn = new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(now);
  const snapshot = buildSnapshot({
    title: chartTitle,
    config,
    persons,
    report,
    dataset,
    evidence: evidence.evidence,
    dosages: evidence.dosages,
    records: evidence.records,
  });
  const methods = methodsText(snapshot);
  const bayes = log10BayesFactors(
    report.modes.map((mode) => ({
      mode: mode.mode,
      logLikelihood: mode.logLikelihood,
      status: modeStatusOf(mode),
    })),
  );

  const selectedRows = selected
    ? report.modes.map((mode) => {
        const focused =
          mode.target?.id === selected.id
            ? mode.target
            : mode.individuals.find((person) => person.id === selected.id);
        return {
          mode: mode.mode,
          carrierRisk: focused?.carrierRisk ?? null,
          couple: mode.couple ?? null,
        };
      })
    : [];
  const hasOffspring = selectedRows.some((row) => row.couple !== null);

  return (
    <section className="print-report" aria-hidden="true">
      <header className="print-head">
        <h1>{chartTitle}</h1>
        <p className="print-meta">
          GenPed {APP_VERSION} · {printedOn} · Educational use only — not a clinical device.
        </p>
      </header>

      <section className="print-section">
        <h2>Pedigree</h2>
        <div className="print-pedigree" ref={svgHostRef} />
      </section>

      <section className="print-section">
        <h2>Inheritance model screen</h2>
        {report.modes.length === 0 ? (
          <p>No analysis is available for this chart yet.</p>
        ) : (
          <table className="print-table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Status</th>
                <th className="print-num">Posterior</th>
                <th className="print-num">log10 BF</th>
                <th>Conflicts</th>
              </tr>
            </thead>
            <tbody>
              {report.modes.map((mode, index) => {
                const status = modeStatusOf(mode);
                const posterior =
                  report.modelPosterior.find((entry) => entry.mode === mode.mode)?.weight ?? null;
                const factor = bayes[index];
                const conflicts = mode.conflicts
                  .map((id) => persons.find((person) => person.id === id)?.label ?? id)
                  .join(', ');
                return (
                  <tr key={mode.mode}>
                    <td>{modeName(mode.mode)}</td>
                    <td>{modeStatusLabel(status)}</td>
                    <td className="print-num">{percent(posterior)}</td>
                    <td className="print-num">{formatLog10BF(factor?.log10BF ?? null, status)}</td>
                    <td>{conflicts || '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {selected && (
        <section className="print-section">
          <h2>Selected individual</h2>
          <p className="print-person">
            <strong>{selected.label}</strong> · {selected.sex} · {phenotypeText(selected)}
          </p>
          <table className="print-table">
            <thead>
              <tr>
                <th>Model</th>
                <th className="print-num">Carrier risk</th>
              </tr>
            </thead>
            <tbody>
              {selectedRows.map((row) => (
                <tr key={row.mode}>
                  <td>{modeName(row.mode)}</td>
                  <td className="print-num">{percent(row.carrierRisk)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {hasOffspring && (
            <>
              <h3>Offspring risk</h3>
              <table className="print-table">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th className="print-num">Affected son</th>
                    <th className="print-num">Affected daughter</th>
                    <th className="print-num">Carrier son</th>
                    <th className="print-num">Carrier daughter</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedRows.map((row) => (
                    <tr key={row.mode}>
                      <td>{modeName(row.mode)}</td>
                      <td className="print-num">{percent(row.couple?.childRisk.son)}</td>
                      <td className="print-num">{percent(row.couple?.childRisk.daughter)}</td>
                      <td className="print-num">{percent(row.couple?.childRisk.carrierSon)}</td>
                      <td className="print-num">{percent(row.couple?.childRisk.carrierDaughter)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </section>
      )}

      <section className="print-section">
        <h2>Methods &amp; parameters</h2>
        <p className="print-methods">{methods}</p>
      </section>
    </section>
  );
}
