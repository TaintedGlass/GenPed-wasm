/**
 * The source step: choose a file format and read a file (or drop it).
 */
import type { Dispatch, DragEvent, ReactNode, SetStateAction } from 'react';
import { FORMAT_OPTIONS } from '../../genomics/formats';
import type { FormatChoice } from './model';

interface Props {
  formatChoice: FormatChoice;
  setFormatChoice: Dispatch<SetStateAction<FormatChoice>>;
  onFileDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onFileDrop: (event: DragEvent<HTMLDivElement>) => void;
  fileRow: ReactNode;
  error: string | null;
}

export function ImportSourceStep({
  formatChoice,
  setFormatChoice,
  onFileDragOver,
  onFileDrop,
  fileRow,
  error,
}: Props) {
  return (
      <section aria-label="Select a source">
        <h3 tabIndex={-1}>Select a source</h3>
        <p className="gx-muted">
          Nothing is uploaded: the file is read in this browser and stored in this browser.
        </p>
        <div className="gx-format-grid" role="group" aria-label="File format">
          {FORMAT_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={formatChoice === option.id}
              className={`gx-format-card ${formatChoice === option.id ? 'is-active' : ''}`}
              onClick={() => setFormatChoice(option.id)}
            >
              <strong>{option.label}</strong>
              <span>{option.hint}</span>
            </button>
          ))}
          <button
            type="button"
            aria-pressed={formatChoice === 'custom'}
            className={`gx-format-card ${formatChoice === 'custom' ? 'is-active' : ''}`}
            onClick={() => setFormatChoice('custom')}
          >
            <strong>Custom mapping</strong>
            <span>Read a delimited table as text and name every column yourself.</span>
          </button>
        </div>
        <div className="gx-dropzone" onDragOver={onFileDragOver} onDrop={onFileDrop}>
          {fileRow}
        </div>
        {error && (
          <p className="gx-error" role="alert">
            {error}
          </p>
        )}
      </section>
  );
}
