/**
 * The mapping step: which column is which field, which columns are samples,
 * and the saved-configuration controls.
 */
import type { Dispatch, DragEvent, ReactNode, SetStateAction } from 'react';
import type { ReadImportFileResult } from '../../genomics/formats';
import type { ColumnMapping, MappingSuggestion } from '../../genomics/mapping';
import type { SavedImportConfiguration } from '../../genomics/configurations';
import type { ImportTemplate } from '../importIntent';
import { FIELDS, LONG_ONLY, headerKey, isMetadata, type Layout, type MappingField } from './model';

interface Props {
  source: ReadImportFileResult | null;
  fileName: string;
  onFileDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onFileDrop: (event: DragEvent<HTMLDivElement>) => void;
  fileRow: ReactNode;
  template: ImportTemplate | null;
  header: string[];
  headerColumns: string[];
  unrecognised: string[];
  layout: Layout;
  changeLayout: (next: Layout) => void;
  effectiveField: (field: MappingField) => string;
  setField: (field: MappingField, value: string) => void;
  suggestion: MappingSuggestion | null;
  mapping: ColumnMapping | null;
  claimed: Set<string>;
  toggleSample: (column: string) => void;
  configurations: SavedImportConfiguration[];
  configurationName: string;
  setConfigurationName: Dispatch<SetStateAction<string>>;
  saveConfiguration: () => void;
  applyConfiguration: (configuration: SavedImportConfiguration) => void;
  removeConfiguration: (id: string) => void;
  error: string | null;
  notice: string | null;
  canMap: boolean;
  busy: boolean;
}

export function ImportMappingStep({
  source,
  fileName,
  onFileDragOver,
  onFileDrop,
  fileRow,
  template,
  header,
  headerColumns,
  unrecognised,
  layout,
  changeLayout,
  effectiveField,
  setField,
  suggestion,
  mapping,
  claimed,
  toggleSample,
  configurations,
  configurationName,
  setConfigurationName,
  saveConfiguration,
  applyConfiguration,
  removeConfiguration,
  error,
  notice,
  canMap,
  busy,
}: Props) {
  return (
      <section aria-label="Map columns">
        <h3 tabIndex={-1}>Map columns</h3>
        <p className="gx-muted">
          {source
            ? `${fileName} · ${header.length} column${header.length === 1 ? '' : 's'}. Detected fields are editable; nothing is hidden.`
            : 'Choose a file to fill this template, then correct any column it guessed wrong.'}
        </p>
        {!source && (
          <div className="gx-dropzone" onDragOver={onFileDragOver} onDrop={onFileDrop}>
            {fileRow}
            {template && (
              <p className="gx-small gx-muted">
                Template: {template === 'wide' ? 'wide table (one column per sample)' : 'long table (one row per call)'}.
              </p>
            )}
          </div>
        )}
        {source && (
          <>
            <div className="gx-header-chips" role="group" aria-label="Detected header">
              {headerColumns.map((column, index) => (
                <span
                  key={`${column}-${index}`}
                  className={`gx-header-chip ${unrecognised.includes(column) ? 'is-unrecognised' : ''}`}
                  title={unrecognised.includes(column) ? 'Not mapped to a field or sample' : undefined}
                >
                  {column}
                </span>
              ))}
            </div>

            <div className="gx-layout-toggle" role="radiogroup" aria-label="Table shape">
              <span className="gx-small">Table shape</span>
              <label className="gx-check">
                <input
                  type="radio"
                  name="gx-layout"
                  checked={layout === 'wide'}
                  onChange={() => changeLayout('wide')}
                />
                Wide: one column per sample
              </label>
              <label className="gx-check">
                <input
                  type="radio"
                  name="gx-layout"
                  checked={layout === 'long'}
                  onChange={() => changeLayout('long')}
                />
                Long: one row per call
              </label>
            </div>

            <div className="gx-field-grid">
              {FIELDS.filter((field) => layout === 'long' || !LONG_ONLY.includes(field.key)).map(
                (field) => (
                  <div className="gx-field-row" key={field.key}>
                    <label htmlFor={`gx-map-${field.key}`}>
                      {field.label}
                      {field.required ? ' *' : ''}
                    </label>
                    <select
                      id={`gx-map-${field.key}`}
                      value={effectiveField(field.key)}
                      onChange={(event) => setField(field.key, event.target.value)}
                    >
                      {/* Detection refills a cleared field, so "Not in
                          file" is only offered where it is true. */}
                      <option
                        value=""
                        disabled={Boolean(suggestion?.mapping[field.key])}
                      >
                        Not in file
                      </option>
                      {headerColumns.map((column, index) => (
                        <option key={`${column}-${index}`} value={column}>
                          {column}
                        </option>
                      ))}
                    </select>
                  </div>
                ),
              )}
            </div>

            {layout === 'wide' ? (
              <fieldset className="gx-sample-fieldset">
                <legend className="gx-small">Sample columns</legend>
                <div className="gx-sample-grid">
                  {headerColumns.map((column, index) => {
                    const checked = mapping ? Object.hasOwn(mapping.samples, column) : false;
                    const isField = claimed.has(headerKey(column)) && !checked;
                    return (
                      <label className="gx-check" key={`${column}-${index}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={isField || isMetadata(column)}
                          onChange={() => toggleSample(column)}
                        />
                        <span>{column}</span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            ) : (
              <p className="gx-small gx-muted">
                {source.kind === 'plink'
                  ? 'PLINK .raw: IID names the sample and the remaining columns are variants. Only the sample column needs mapping.'
                  : 'A long table needs both a sample column and a genotype column. Rows without them stay in the validation report rather than being dropped silently.'}
              </p>
            )}

            <p className="gx-small">
              Unrecognised columns: {unrecognised.length === 0 ? 'none' : unrecognised.join(', ')}
            </p>

            <div className="gx-configs">
              <div className="gx-file-row">
                <label htmlFor="gx-config-name">Saved configuration</label>
                <input
                  id="gx-config-name"
                  className="gx-config-name"
                  value={configurationName}
                  placeholder="Name this mapping"
                  onChange={(event) => setConfigurationName(event.target.value)}
                />
                <button
                  type="button"
                  className="small-button"
                  onClick={saveConfiguration}
                  disabled={!configurationName.trim() || !mapping}
                >
                  Save
                </button>
              </div>
              {configurations.length > 0 && (
                <ul className="gx-config-list">
                  {configurations.map((configuration) => (
                    <li key={configuration.id}>
                      <span className="gx-config-name">
                        {configuration.name} <em>· {configuration.format}</em>
                      </span>
                      <button
                        type="button"
                        className="small-button"
                        onClick={() => applyConfiguration(configuration)}
                      >
                        Load
                      </button>
                      <button
                        type="button"
                        className="small-button danger"
                        onClick={() => {
                          if (
                            window.confirm(
                              `Delete saved configuration “${configuration.name}”?`,
                            )
                          ) {
                            removeConfiguration(configuration.id);
                          }
                        }}
                        aria-label={`Delete configuration ${configuration.name}`}
                      >
                        Delete
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
        {error && (
          <p className="gx-error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="gx-small gx-muted" role="status">
            {notice}
          </p>
        )}
        {!canMap && !busy && (
          <p className="gx-small gx-muted">
            {source?.kind === 'plink'
              ? 'Choose the sample column before checking the data.'
              : 'Choose the chromosome and position columns before checking the data.'}
          </p>
        )}
      </section>
  );
}
