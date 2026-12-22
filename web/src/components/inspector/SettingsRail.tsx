import { useEffect, useId, useRef, useState } from 'react';
import type { Person, SolverConfig } from '../../types/genetics';
import { formatProbability, formatProbabilityInput } from '../../utils/probability';

const LOG_STEPS = 1000;

interface ProbabilitySliderProps {
  label: string;
  value: number;
  /** Linear uses the 0..1 value directly (penetrance); log traverses orders of magnitude. */
  scale: 'linear' | 'log';
  /** Linear percent step (slider units 0..100). */
  step?: number;
  /** Lower/upper bound of the log scale. Zero is always the leftmost stop. */
  logMin?: number;
  logMax?: number;
  /** The numeric box can be a 0..1 probability or a 0..100 percent. */
  unit?: 'probability' | 'percent';
  onChange: (value: number) => void;
  hint: string;
}

function ProbabilitySlider({
  label,
  value,
  scale,
  step = 1,
  logMin = 1e-5,
  logMax = 0.5,
  unit = 'probability',
  onChange,
  hint,
}: ProbabilitySliderProps) {
  const rangeId = useId();
  const numberId = useId();
  const hintId = `${rangeId}-hint`;
  const [draft, setDraft] = useState<string | null>(null);

  const logPosition = (current: number): number => {
    if (current <= 0) return 0;
    const clamped = Math.min(logMax, Math.max(logMin, current));
    const t = (Math.log(clamped) - Math.log(logMin)) / (Math.log(logMax) - Math.log(logMin));
    return 1 + Math.round(t * (LOG_STEPS - 1));
  };

  const valueFromPosition = (position: number): number => {
    if (position <= 0) return 0;
    const t = (Math.min(LOG_STEPS, position) - 1) / (LOG_STEPS - 1);
    return Math.exp(Math.log(logMin) + t * (Math.log(logMax) - Math.log(logMin)));
  };

  const rangeMin = scale === 'log' ? 0 : 0;
  const rangeMax = scale === 'log' ? LOG_STEPS : 100;
  const rangeStep = scale === 'log' ? 1 : step;
  const rangeValue =
    scale === 'log'
      ? logPosition(value)
      : Math.min(100, Math.max(0, Math.round(value * 100)));

  const inputValue =
    draft ??
    (unit === 'percent'
      ? String(Number((value * 100).toPrecision(6)))
      : formatProbabilityInput(value));

  const commitDraft = () => {
    if (draft === null) return;
    const text = draft.trim();
    if (text === '') {
      setDraft(null);
      return;
    }
    const parsed = Number(text);
    if (Number.isFinite(parsed)) {
      const next =
        unit === 'percent'
          ? Math.min(1, Math.max(0, parsed / 100))
          : Math.min(1, Math.max(0, parsed));
      onChange(next);
    }
    setDraft(null);
  };

  return (
    <div className="slider-row">
      <span className="slider-head">
        {/* The label must point at the range by id: nesting it would bind to
            the <output>, which is itself labelable and comes first. */}
        <label htmlFor={rangeId}>{label}</label>
        <span className="slider-value">
          <output htmlFor={rangeId}>{formatProbability(value)}</output>
          <input
            id={numberId}
            className="probability-input"
            type="number"
            min={0}
            max={unit === 'percent' ? 100 : 1}
            step="any"
            value={inputValue}
            aria-label={`${label} ${unit === 'percent' ? 'percent' : 'probability'}`}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commitDraft}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                commitDraft();
              } else if (event.key === 'Escape') {
                setDraft(null);
              }
            }}
          />
        </span>
      </span>
      <input
        id={rangeId}
        type="range"
        min={rangeMin}
        max={rangeMax}
        step={rangeStep}
        value={rangeValue}
        aria-describedby={hintId}
        aria-valuetext={formatProbability(value)}
        onChange={(event) => {
          const raw = Number(event.target.value);
          setDraft(null);
          onChange(scale === 'log' ? valueFromPosition(raw) : raw / 100);
        }}
      />
      <span className="slider-hint" id={hintId}>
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
      <ProbabilitySlider
        label="Penetrance"
        value={config.penetrance}
        scale="linear"
        step={1}
        unit="percent"
        onChange={(penetrance) => onConfigChange({ penetrance })}
        hint="Probability an at-risk genotype shows the phenotype (0–100%)."
      />
      <ProbabilitySlider
        label="De novo mutation"
        value={config.de_novo_rate}
        scale="log"
        logMin={1e-6}
        logMax={0.1}
        onChange={(de_novo_rate) => onConfigChange({ de_novo_rate })}
        hint="Per-transmission chance the child gains a new disease allele. Drags scale from 1e-6 to 0.1; type any exact probability."
      />
      <ProbabilitySlider
        label="Phenocopy"
        value={config.phenocopy_rate}
        scale="log"
        logMin={1e-5}
        logMax={0.5}
        onChange={(phenocopy_rate) => onConfigChange({ phenocopy_rate })}
        hint="Chance an unaffected genotype still shows the phenotype. Drags scale from 1e-5 to 0.5; type any exact probability."
      />
      <ProbabilitySlider
        label="Founder allele frequency q"
        value={config.allele_freq_q}
        scale="log"
        logMin={1e-5}
        logMax={0.5}
        onChange={(allele_freq_q) => onConfigChange({ allele_freq_q })}
        hint="Population frequency of the disease allele in founders. Drags scale from 1e-5 to 0.5; type any exact probability."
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
