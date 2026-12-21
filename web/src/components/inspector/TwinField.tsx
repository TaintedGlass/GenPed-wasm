import type { Person, TwinZygosity } from '../../types/genetics';
import { IconX } from '../icons';
import type { TwinEditor } from './useTwinEditor';

/** The twin field of the person editor, driven by {@link useTwinEditor}. */
export function TwinField({ selected, twin }: { selected: Person; twin: TwinEditor }) {
  return (
    <div className="field twin-field">
      <span>Twins</span>
      <div className="relation-grid">
        <label className="field">
          <span>Zygosity</span>
          <select
            ref={twin.twinZygosityRef}
            value={twin.twinZygosityValue}
            onChange={(event) =>
              twin.onZygosityChange(event.target.value as '' | TwinZygosity)
            }
          >
            <option value="">not a twin</option>
            <option value="MZ">MZ · one shared genotype</option>
            <option value="DZ">DZ · ordinary siblings</option>
          </select>
        </label>
        {selected.twin && twin.linkedTwin ? (
          <div className="field">
            <span>Co-twin</span>
            <span className="partner-chip">
              {twin.linkedTwin.label}
              <span
                className="partner-sex"
                title={
                  twin.linkedTwinSexConflict
                    ? 'Recorded MZ, but different recorded sexes make the solver read this pair as DZ'
                    : undefined
                }
              >
                {twin.linkedTwinSexConflict ? 'MZ recorded' : twin.effectiveTwinZygosity}
              </span>
              <button
                type="button"
                className="partner-remove"
                aria-label={`Unlink ${twin.linkedTwin.label} as a twin`}
                onClick={twin.onUnlink}
              >
                <IconX />
              </button>
            </span>
          </div>
        ) : (
          <label className="field">
            <span>Co-twin</span>
            <select
              value={twin.chosenTwin?.id ?? ''}
              onChange={(event) => twin.onCoTwinChange(event.target.value)}
            >
              <option value="">Choose a sibling…</option>
              {twin.twinCandidates.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.label} · {person.sex.toLowerCase()}
                  {person.twin && person.twin.id !== selected.id
                    ? ' · already a twin'
                    : ''}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {!selected.twin && twin.twinCandidates.length === 0 && (
        <p className="relation-hint">
          A twin must be a sibling: someone with the same recorded parents.
        </p>
      )}
      {!selected.twin && twin.chosenTwin && (
        <div className="link-row">
          <button type="button" className="small-button" onClick={twin.linkTwin}>
            Link twin
          </button>
        </div>
      )}
      {twin.twinIsPartner && (
        <p className="form-error" role="alert">
          {selected.label} and {twin.linkedTwin?.label} are partners, so they cannot also be
          twins. Unlink them as partners first.
        </p>
      )}
      {twin.linkedTwinSexConflict && (
        <p className="relation-hint">
          Different recorded sexes cannot be one zygote, so the solver reads this MZ
          pair as DZ.
        </p>
      )}
      {twin.twinError && (
        <p className="form-error" role="alert">
          {twin.twinError}
        </p>
      )}
      <p className="relation-hint">
        MZ twins share one genotype; DZ twins are ordinary siblings. The PED export
        does not carry twins.
      </p>
    </div>
  );
}
