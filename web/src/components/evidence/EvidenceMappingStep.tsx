/**
 * The mapping step: per-marker disease allele, error rate and quality floor,
 * plus the saved-configuration controls.
 */
import type { RefObject } from 'react';
import type { Marker } from '../../types/genomics';
import type { SavedEvidenceConfiguration } from '../../genomics/evidenceConfigurations';
import { HAPLOTYPE_MODE_ADVANCED, offersHaplotypeGrouping } from '../advancedFlags';
import {
  labelOf,
  plural,
  type Draft,
  type NumericDraftField,
} from './model';

interface Props {
  selected: string[];
  configId: string;
  configs: SavedEvidenceConfiguration[];
  loadConfig: (config: SavedEvidenceConfiguration) => void;
  setConfigId: (id: string) => void;
  removeConfig: () => void;
  configName: string;
  setConfigName: (name: string) => void;
  saveConfig: () => void;
  configNote: string | null;
  haplotypeMode: boolean;
  setHaplotypeMode: (on: boolean) => void;
  setHaplotypeGroup: (group: null) => void;
  setApplied: (applied: boolean) => void;
  markers: Map<string, Marker>;
  draftFor: (markerId: string) => Draft;
  textProblem: (id: string, field: NumericDraftField) => string | null;
  textOf: (id: string, field: NumericDraftField, value: number) => string;
  setText: (id: string, field: NumericDraftField, text: string) => void;
  commitText: (id: string, field: NumericDraftField) => void;
  patchDraft: (id: string, patch: Partial<Draft>) => void;
  stepBodyRef: RefObject<HTMLElement | null>;
}

export function EvidenceMappingStep({
  selected,
  configId,
  configs,
  loadConfig,
  setConfigId,
  removeConfig,
  configName,
  setConfigName,
  saveConfig,
  configNote,
  haplotypeMode,
  setHaplotypeMode,
  setHaplotypeGroup,
  setApplied,
  markers,
  draftFor,
  textProblem,
  textOf,
  setText,
  commitText,
  patchDraft,
  stepBodyRef,
}: Props) {
  return (
    <section
      className="ev-section"
      aria-label="Mapping and configuration"
      ref={stepBodyRef}
      tabIndex={-1}
    >
      {selected.length === 0 && (
        <p className="gx-note">
          No marker is selected yet. Pick one in Source, or load a saved configuration below.
        </p>
      )}

      <div className="ev-config">
        <label className="gx-field">
          <span>Saved configuration</span>
          <select
            value={configId}
            onChange={(event) => {
              const config = configs.find((entry) => entry.id === event.target.value);
              if (config) loadConfig(config);
              else setConfigId('');
            }}
          >
            <option value="">
              {configs.length === 0 ? 'No saved configurations' : 'Choose a configuration'}
            </option>
            {configs.map((config) => (
              <option key={config.id} value={config.id}>
                {config.name} ({plural(config.drafts.length, 'marker')})
              </option>
            ))}
          </select>
        </label>
        {/* One flex item, so Delete wraps with Load instead of away from it. */}
        <span style={{ display: 'flex', gap: 'var(--sp-2)' }}>
          <button
            type="button"
            className="small-button"
            disabled={!configId}
            onClick={() => {
              const config = configs.find((entry) => entry.id === configId);
              if (config) loadConfig(config);
            }}
          >
            Load
          </button>
          <button
            type="button"
            className="text-button"
            disabled={!configId}
            onClick={removeConfig}
          >
            Delete
          </button>
        </span>
        <div className="ev-config-name-row">
          <label className="gx-field">
            <span>Configuration name</span>
            <input
              type="text"
              value={configName}
              placeholder="e.g. Trio, two markers"
              onChange={(event) => setConfigName(event.target.value)}
            />
          </label>
          <button
            type="button"
            className="small-button"
            disabled={!configName.trim() || selected.length === 0}
            onClick={saveConfig}
          >
            Save configuration
          </button>
        </div>
      </div>
      {configNote && (
        <p className="gx-muted gx-small" role="status">
          {configNote}
        </p>
      )}

      {/* Phase order is canonicalised at import (the alleles are sorted),
          so haplotype grouping is a hidden experimental reading: the
          engine stays for declarations already saved, but the wizard does
          not offer it. With the flag off `haplotypeMode` stays false and
          the ordinary per-marker path runs. */}
      {offersHaplotypeGrouping(selected.length) && (
        <details className="gx-details ev-haplotype-advanced">
          <summary>Advanced</summary>
          <div className="ev-haplotype-toggle">
            <label className="gx-check">
              <input
                type="checkbox"
                checked={haplotypeMode}
                onChange={(event) => {
                  setHaplotypeMode(event.target.checked);
                  // The group is validated afresh on the next step.
                  setHaplotypeGroup(null);
                  setApplied(false);
                }}
              />
              Read as one haplotype when the calls are phased
            </label>
            <p className="gx-muted gx-small">
              The selected markers must sit on one chromosome. Each person's two phased
              haplotypes give a disease-allele burden and one 0/1/2-copy likelihood for the
              group, applied once instead of one record per marker. It is a phase-based
              summary, not a linkage or recombination model.
            </p>
          </div>
        </details>
      )}
      {!HAPLOTYPE_MODE_ADVANCED && (
        <p className="gx-muted gx-small">
          Haplotype grouping is not offered yet: the importer does not preserve phase order
          across markers.
        </p>
      )}

      <div className="ev-mapping-list">
        {selected.map((id, index) => {
          const marker = markers.get(id) ?? null;
          const draft = draftFor(id);
          const errorProblem = textProblem(id, 'errorRate');
          const qualityProblem = textProblem(id, 'minQuality');
          const ref = marker?.ref ?? 'reference allele';
          const alt = marker?.alt ?? 'alternate allele';
          return (
            <div key={id} className="ev-mapping">
              <div className="ev-mapping-head">
                <span className="ev-marker">{labelOf(marker, id)}</span>
                <span className="gx-muted gx-small">
                  {marker?.gene ? `${marker.gene} · ` : ''}
                  {marker ? `${marker.chromosome}:${marker.position.toLocaleString()}` : id}
                </span>
              </div>
              <div className="ev-mapping-controls">
                <label>
                  Disease allele
                  <select
                    value={draft.diseaseAllele}
                    onChange={(event) =>
                      patchDraft(id, {
                        diseaseAllele: event.target.value === 'REF' ? 'REF' : 'ALT',
                      })
                    }
                  >
                    <option value="ALT">ALT ({alt})</option>
                    <option value="REF">REF ({ref})</option>
                  </select>
                </label>
                <label>
                  Genotyping error rate
                  <input
                    type="text"
                    inputMode="decimal"
                    value={textOf(id, 'errorRate', draft.errorRate)}
                    aria-invalid={errorProblem ? true : undefined}
                    aria-describedby={errorProblem ? `ev-error-${index}` : undefined}
                    onChange={(event) => setText(id, 'errorRate', event.target.value)}
                    onBlur={() => commitText(id, 'errorRate')}
                  />
                </label>
                {errorProblem && (
                  <span className="gx-error gx-small" id={`ev-error-${index}`}>
                    {errorProblem}
                  </span>
                )}
                <label>
                  Quality floor
                  <input
                    type="text"
                    inputMode="numeric"
                    value={textOf(id, 'minQuality', draft.minQuality)}
                    aria-invalid={qualityProblem ? true : undefined}
                    aria-describedby={qualityProblem ? `ev-quality-${index}` : undefined}
                    onChange={(event) => setText(id, 'minQuality', event.target.value)}
                    onBlur={() => commitText(id, 'minQuality')}
                  />
                </label>
                {qualityProblem && (
                  <span className="gx-error gx-small" id={`ev-quality-${index}`}>
                    {qualityProblem}
                  </span>
                )}
              </div>
              <p className="gx-muted gx-small">
                Error rate 0–0.5, clamped when you leave the field. A call scoring below the
                quality floor is dropped and named, not averaged in.
              </p>
            </div>
          );
        })}
      </div>
    </section>
  );
}
