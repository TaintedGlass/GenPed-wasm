import { useEffect, useId, useRef, useState } from 'react';
import type { Person, SolverConfig } from '../../types/genetics';
import { formatPercent } from '../../utils/percent';

function Slider({
  label,
  value,
  min,
  max,
  step,
  onChange,
  hint,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  hint: string;
}) {
  const inputId = useId();
  return (
    <div className="slider-row">
      <span className="slider-head">
        {/* The label must point at the input by id: nesting it would bind to
            the <output>, which is itself labelable and comes first. */}
        <label htmlFor={inputId}>{label}</label>
        <output htmlFor={inputId}>{formatPercent(value, { digits: step < 1 ? 2 : 0 })}</output>
      </span>
      <input
        id={inputId}
        type="range"
        min={min}
        max={max}
        step={step}
        value={Math.min(max, Math.max(min, value * 100))}
        aria-describedby={`${inputId}-hint`}
        onChange={(event) => onChange(Number(event.target.value) / 100)}
      />
      <span className="slider-hint" id={`${inputId}-hint`}>
        {hint}
      </span>
    </div>
  );
}

interface Props {
  /** Whether the settings rail is the visible section. */
  active: boolean;
  persons: Person[];
  config: SolverConfig;
  onConfigChange: (patch: Partial<SolverConfig>) => void;
  onResetConfig: () => void;
}

/** The settings rail: the solver knobs, including the founder-inbreeding field. */
export function SettingsRail({ active, persons, config, onConfigChange, onResetConfig }: Props) {
  // The founder-inbreeding field keeps a draft while it is typed: a number
  // input that commits on every keystroke cannot hold "0." (Number("0.") is
  // 0, so the next digit read as "05" and clamped to 1). It parses and clamps
  // on blur or Enter, ignores an empty draft, and remembers the last
  // committed value so the checkbox round-trips instead of resetting.
  const [founderDraft, setFounderDraft] = useState<string | null>(null);
  const lastFounderInbreeding = useRef(0.0625);
  useEffect(() => {
    if (config.founder_inbreeding !== null) {
      lastFounderInbreeding.current = config.founder_inbreeding;
    }
  }, [config.founder_inbreeding]);
  const commitFounderInbreeding = () => {
    if (founderDraft === null) return;
    const parsed = Number(founderDraft);
    if (founderDraft.trim() !== '' && Number.isFinite(parsed)) {
      const clamped = Math.min(1, Math.max(0, parsed));
      lastFounderInbreeding.current = clamped;
      onConfigChange({ founder_inbreeding: clamped });
    }
    setFounderDraft(null);
  };

  if (!active) return null;

  if (persons.length === 0) {
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>Model settings</h2>
        </div>
        <p className="empty-note">
          Nothing to tune yet: add people on the chart, and the solver settings that shape
          their models appear here.
        </p>
      </section>
    );
  }

  return (
    <details className="panel" open>
      <summary className="panel-head">
        <h2>Model settings</h2>
      </summary>
      <div className="panel-actions">
        <button type="button" className="text-button" onClick={onResetConfig}>
          Reset
        </button>
      </div>
      <Slider
        label="Penetrance"
        value={config.penetrance}
        min={0}
        max={100}
        step={1}
        onChange={(penetrance) => onConfigChange({ penetrance })}
        hint="Probability an at-risk genotype shows the phenotype."
      />
      <Slider
        label="De novo mutation"
        value={config.de_novo_rate}
        min={0}
        max={100}
        step={0.05}
        onChange={(de_novo_rate) => onConfigChange({ de_novo_rate })}
        hint="Per-transmission chance the child gains a new disease allele."
      />
      <Slider
        label="Phenocopy"
        value={config.phenocopy_rate}
        min={0}
        max={100}
        step={0.1}
        onChange={(phenocopy_rate) => onConfigChange({ phenocopy_rate })}
        hint="Chance an unaffected genotype still shows the phenotype."
      />
      <Slider
        label="Founder allele frequency q"
        value={config.allele_freq_q}
        min={0}
        max={100}
        step={0.1}
        onChange={(allele_freq_q) => onConfigChange({ allele_freq_q })}
        hint="Population frequency of the disease allele in founders."
      />
      {/* Off by default. F is the founders' own inbreeding, not the
          shared-ancestry F the chart displays: that one is already
          integrated by the solver's loop elimination. */}
      <div className="slider-row">
        <label className="check">
          <input
            type="checkbox"
            checked={config.founder_inbreeding !== null}
            onChange={(event) =>
              onConfigChange({
                founder_inbreeding: event.target.checked
                  ? lastFounderInbreeding.current
                  : null,
              })
            }
          />
          <span>Use founder inbreeding F</span>
        </label>
        <label className="field">
          <span>Founder inbreeding coefficient F</span>
          <input
            type="number"
            min={0}
            max={1}
            step={0.0001}
            value={founderDraft ?? config.founder_inbreeding ?? lastFounderInbreeding.current}
            disabled={config.founder_inbreeding === null}
            onChange={(event) => setFounderDraft(event.target.value)}
            onBlur={commitFounderInbreeding}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                commitFounderInbreeding();
              }
            }}
          />
        </label>
        <span className="slider-hint">
          The founders&apos; own inbreeding, applied to their population prior. 0.0625 is
          the child of first cousins, a teaching default. This is distinct from the
          shared-ancestry F shown for the drawn pedigree: the model already integrates
          that through loops, so it is not applied again.
        </span>
      </div>
    </details>
  );
}
