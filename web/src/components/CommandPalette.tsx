/**
 * Every action in one searchable list.
 *
 * The app has many actions spread over a topbar, a rail and three workspaces;
 * a power user should not have to hunt for them. The palette is also the person
 * search: typing a name lists a jump for every person on the chart.
 */
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { at } from '../utils/at';

export interface PaletteCommand {
  id: string;
  label: string;
  group: string;
  /** Shortcut or extra context, printed on the right of the row. */
  hint?: string;
  run: () => void;
}

interface Props {
  open: boolean;
  commands: PaletteCommand[];
  onClose: () => void;
}

/** Where the query matched, used to rank a label hit above a group or hint hit. */
const FIELD_WEIGHT = { label: 1000, group: 400, hint: 200 } as const;

/** Word separators in the app's labels: "Save to charts", "X-linked". */
const WORD_BREAK = /[\s\-_/·:.,()]/;

/**
 * Score `query` against one field as a subsequence match, or null when the
 * query's characters do not all appear in order.
 *
 * Every character of the query must be found, in order and case-insensitively,
 * so "mar" reaches "Marfan syndrome" and "svchr" reaches "Save to charts".
 * Runs of adjacent characters, and characters that begin a word, score higher:
 * those are the matches that look intended rather than incidental.
 */
function subsequenceScore(query: string, text: string): number | null {
  if (!query) return 0;
  let cursor = 0;
  let previous = -2;
  let first = -1;
  let score = 0;
  for (const char of query) {
    const found = text.indexOf(char, cursor);
    if (found === -1) return null;
    if (first === -1) first = found;
    score += found === previous + 1 ? 8 : 1;
    if (found === 0 || WORD_BREAK.test(at(text, found - 1))) score += 6;
    previous = found;
    cursor = found + 1;
  }
  // A match that starts the field or a word is the one the eye reads first.
  if (first === 0) score += 12;
  else if (WORD_BREAK.test(at(text, first - 1))) score += 8;
  // A short field that holds the whole query is a better answer than a long
  // one that merely contains it.
  score -= Math.min(8, Math.floor((text.length - query.length) / 8));
  return score;
}

/**
 * The best score across label, group and hint, or null when nothing matches.
 *
 * The field weight dominates, so an exact label match always outranks a group
 * match; within a field, exact and prefix matches outrank a loose subsequence.
 */
function commandScore(query: string, command: PaletteCommand): number | null {
  const fields: [string, number][] = [
    [command.label, FIELD_WEIGHT.label],
    [command.group, FIELD_WEIGHT.group],
    [command.hint ?? '', FIELD_WEIGHT.hint],
  ];
  let best: number | null = null;
  for (const [field, weight] of fields) {
    if (!field) continue;
    const text = field.toLowerCase();
    const score = subsequenceScore(query, text);
    if (score === null) continue;
    const shape = text === query ? 300 : text.startsWith(query) ? 200 : 0;
    const total = weight + shape + score;
    if (best === null || total > best) best = total;
  }
  if (best !== null) return best;
  // A query may span fields ("chart new" reads the group then the label). That
  // is still every character in order, so it matches, but below any one field.
  const combined = `${command.group} ${command.label} ${command.hint ?? ''}`.toLowerCase();
  const across = subsequenceScore(query, combined);
  return across === null ? null : 100 + across;
}

export function CommandPalette({ open, commands, onClose }: Props) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setIndex(0);
    inputRef.current?.focus();
  }, [open]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return commands;
    const scored: { command: PaletteCommand; order: number; score: number }[] = [];
    commands.forEach((command, order) => {
      const score = commandScore(needle, command);
      if (score !== null) scored.push({ command, order, score });
    });
    // Ties keep the caller's order, which is the app's own order.
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
    return scored.map((entry) => entry.command);
  }, [commands, query]);

  useEffect(() => {
    setIndex(0);
  }, [query]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[data-active="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [index, filtered]);

  if (!open) return null;

  const run = (command: PaletteCommand) => {
    onClose();
    command.run();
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
        className="family-modal command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
      >
        <input
          ref={inputRef}
          className="command-input"
          placeholder="Search actions and people"
          aria-label="Filter commands"
          role="combobox"
          aria-expanded
          aria-controls="command-listbox"
          aria-autocomplete="list"
          aria-activedescendant={
            filtered.length > 0 ? `command-option-${Math.min(index, filtered.length - 1)}` : undefined
          }
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setIndex((current) =>
                filtered.length === 0 ? 0 : Math.min(filtered.length - 1, current + 1),
              );
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setIndex((current) => Math.max(0, current - 1));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              const command = filtered[Math.min(index, filtered.length - 1)];
              if (command) run(command);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              onClose();
            } else if (event.key === 'Tab') {
              event.preventDefault();
              setIndex((current) => {
                if (filtered.length === 0) return 0;
                const step = event.shiftKey ? -1 : 1;
                return Math.min(filtered.length - 1, Math.max(0, current + step));
              });
            }
          }}
        />
        <ul
          className="command-list"
          ref={listRef}
          id="command-listbox"
          role="listbox"
          aria-label="Commands"
        >
          {filtered.length === 0 && (
            <li role="presentation" className="empty-note">Nothing matches “{query}”.</li>
          )}
          {filtered.map((command, rank) => (
            <Fragment key={command.id}>
              {(rank === 0 || at(filtered, rank - 1).group !== command.group) && (
                // A group caption is not an option: keep it out of the listbox's
                // option set so the active index and the count stay honest.
                <li className="command-group" role="presentation" aria-hidden="true">
                  {command.group}
                </li>
              )}
              <li
                id={`command-option-${rank}`}
                role="option"
                aria-selected={rank === index}
                data-active={rank === index}
                className={`command-option ${rank === index ? 'is-active' : ''}`}
                onMouseEnter={() => setIndex(rank)}
                onClick={() => run(command)}
              >
                <span className="command-label">{command.label}</span>
                {command.hint && <kbd>{command.hint}</kbd>}
              </li>
            </Fragment>
          ))}
        </ul>
        <p className="command-foot">↑↓ to move · Enter to run · Esc to close</p>
      </div>
    </div>
  );
}
