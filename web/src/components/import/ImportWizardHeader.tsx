/**
 * The wizard's dialog head, live status line and step rail: chrome that only
 * reads the current step and the busy flag.
 */
import { IconX } from '../icons';
import { STEP_LABELS, type Step } from './model';

interface Props {
  step: Step;
  busy: boolean;
  close: () => void;
}

export function ImportWizardHeader({ step, busy, close }: Props) {
  return (
    <>
    <header className="gx-dialog-head">
      <h2 id="gx-import-title">Import genotype data</h2>
      <button
        type="button"
        className="icon-button"
        onClick={close}
        aria-label="Close import"
        disabled={busy}
        title={busy ? 'Wait for the current read to finish' : undefined}
      >
        <IconX />
      </button>
    </header>

    {/* Mounted empty and filled later: a live region inserted together with
        its text is often not announced at all. */}
    <p className="visually-hidden" role="status" aria-live="polite">
      {busy
        ? step === 4
          ? 'Importing the mapped samples…'
          : step === 2
            ? 'Checking the data…'
            : 'Reading the file…'
        : ''}
    </p>

    <nav aria-label="Import steps">
      <ol className="gx-steps">
        {STEP_LABELS.map((label, index) => {
          const number = (index + 1) as Step;
          const state = number === step ? 'is-current' : number < step ? 'is-done' : '';
          return (
            <li
              key={label}
              className={`gx-step ${state}`}
              aria-current={number === step ? 'step' : undefined}
            >
              <span className="gx-step-num">{number}</span>
              <span className="gx-step-label">{label}</span>
            </li>
          );
        })}
      </ol>
    </nav>
    </>
  );
}
