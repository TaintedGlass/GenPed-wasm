/**
 * The quick-add dialog: pedigree shorthand in, a preview out.
 *
 * Nothing is committed until the preview reads right, so a mistyped parent
 * name is a warning on screen instead of a wrong link in the chart.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Person } from '../types/genetics';
import { parseQuickAdd, type QuickAddResult } from '../utils/quickAdd';

interface Props {
  open: boolean;
  persons: Person[];
  onClose: () => void;
  onAdd: (result: QuickAddResult) => void;
}

const PLACEHOLDER = `I-1 M unaffected
I-2 F affected
II-1 F affected : I-1, I-2`;

export function QuickAdd({ open, persons, onClose, onAdd }: Props) {
  const [text, setText] = useState('');
  const parsed = useMemo(() => parseQuickAdd(text, persons), [text, persons]);
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  // Focus without scrolling: the modal locks the body at its current scroll,
  // and a native autofocus can drag a scrolled page back to the top.
  useEffect(() => {
    if (!open) return;
    setText('');
    areaRef.current?.focus({ preventScroll: true });
  }, [open]);
  if (!open) return null;

  const byId = new Map([...persons, ...parsed.persons].map((person) => [person.id, person]));
  const submit = () => {
    if (parsed.persons.length === 0) return;
    onAdd(parsed);
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="family-modal quick-add-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="quick-add-title"
      >
        <h2 id="quick-add-title">Quick add people</h2>
        <p>
          One person per line: name, sex (M/F/U), phenotype (A/U/?), optional{' '}
          <code>carrier</code>, then: <code>parent names</code>. Names match the chart and
          earlier lines, case-insensitively.
        </p>
        <label className="field">
          <span>People</span>
          <textarea
            ref={areaRef}
            rows={6}
            value={text}
            placeholder={PLACEHOLDER}
            spellCheck={false}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                onClose();
                return;
              }
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                submit();
              }
            }}
          />
        </label>
        {parsed.warnings.length > 0 && (
          <ul className="quick-add-warnings" role="status">
            {parsed.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        )}
        {parsed.persons.length > 0 && (
          <ul className="quick-add-preview" aria-label="Preview of the people to add">
            {parsed.persons.map((person) => {
              const parents = [person.mother_id, person.father_id]
                .filter((id): id is string => Boolean(id))
                .map((id) => byId.get(id)?.label ?? id);
              return (
                <li key={person.id}>
                  <strong>{person.label}</strong> · {person.sex} ·{' '}
                  {person.affected === true
                    ? 'affected'
                    : person.affected === false
                      ? 'unaffected'
                      : 'not recorded'}
                  {parents.length > 0 && (
                    <span className="gx-muted"> · child of {parents.join(' and ')}</span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <div className="modal-actions">
          <button type="button" className="small-button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={submit}
            disabled={parsed.persons.length === 0}
          >
            {parsed.persons.length === 0
              ? 'Add people'
              : `Add ${parsed.persons.length} ${parsed.persons.length === 1 ? 'person' : 'people'}`}
          </button>
        </div>
      </div>
    </div>
  );
}
