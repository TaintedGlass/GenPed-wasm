import { describe, expect, it } from 'vitest';
import { analyzePedigree } from './genetics';
import { DEFAULT_PRESET, PRESETS, type Preset } from './presets';
import { consanguinityReport } from './consanguinity';
import {
  MODES,
  type AnalysisReport,
  type InheritanceMode,
  type ModeStatus,
  type SolverConfig,
} from '../types/genetics';
import { modeStatusOf } from '../utils/modeStatus';

function reportFor(preset: Preset, config: SolverConfig = preset.config): AnalysisReport {
  return analyzePedigree({
    schema_version: 1,
    persons: preset.persons,
    config,
    target_individual_id: preset.probandId,
  });
}

function status(report: AnalysisReport, mode: InheritanceMode): ModeStatus | undefined {
  const entry = report.modes.find((m) => m.mode === mode);
  return entry ? modeStatusOf(entry) : undefined;
}

function presetById(id: string): Preset {
  const preset = PRESETS.find((p) => p.id === id);
  if (!preset) throw new Error(`missing preset ${id}`);
  return preset;
}

describe('authored presets', () => {
  it('ships the nine documented presets, with unique ids and the starter trio as default', () => {
    expect(PRESETS).toHaveLength(9);
    const ids = PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(DEFAULT_PRESET).toBe(PRESETS[0]);
    expect(DEFAULT_PRESET.id).toBe('starter');
    for (const preset of PRESETS) {
      expect(preset.name.length, preset.id).toBeGreaterThan(0);
      expect(preset.blurb.length, preset.id).toBeGreaterThan(0);
      expect(preset.expectation.length, preset.id).toBeGreaterThan(0);
    }
  });

  it('keeps every preset internally valid: unique people, resolvable parents, a real proband and focus', () => {
    const modeIds = MODES.map((m) => m.id);
    for (const preset of PRESETS) {
      const ids = preset.persons.map((p) => p.id);
      expect(new Set(ids).size, preset.id).toBe(ids.length);
      for (const person of preset.persons) {
        for (const parentId of [person.mother_id, person.father_id]) {
          if (parentId == null) continue;
          expect(ids, `${preset.id}:${person.id} parent`).toContain(parentId);
          expect(parentId, `${preset.id}:${person.id} self-parent`).not.toBe(person.id);
        }
      }
      expect(ids, `${preset.id} proband`).toContain(preset.probandId);
      expect(modeIds, `${preset.id} focus`).toContain(preset.focusMode);
      for (const value of Object.values(preset.config)) {
        // null is the documented "off" for the optional founder inbreeding F.
        if (value === null) continue;
        expect(Number.isFinite(value), preset.id).toBe(true);
        expect(value, preset.id).toBeGreaterThanOrEqual(0);
        expect(value, preset.id).toBeLessThanOrEqual(1);
      }
    }
  });

  it('does not mutate a preset when it is analysed', () => {
    for (const preset of PRESETS) {
      const before = JSON.stringify(preset);
      reportFor(preset);
      expect(JSON.stringify(preset), preset.id).toBe(before);
    }
  });

  it('returns the documented proband as the target person for every preset and model', () => {
    for (const preset of PRESETS) {
      const report = reportFor(preset);
      for (const mode of report.modes) {
        expect(mode.target?.id, `${preset.id}:${mode.mode}`).toBe(preset.probandId);
      }
    }
  });

  // The README's expectations table, row by row. Only what the table (or the
  // preset's own expectation text) states is asserted here.
  it('ar-skip: AR compatible and AD ruled out by affected children of unaffected parents', () => {
    const report = reportFor(presetById('ar-skip'));
    expect(status(report, 'AutosomalRecessive')).toBe('Compatible');
    expect(status(report, 'AutosomalDominant')).toBe('RuledOut');
  });

  it('xlr-hemophilia: XLR compatible and XLD ruled out by affected sons of an unaffected mother', () => {
    const report = reportFor(presetById('xlr-hemophilia'));
    expect(status(report, 'XLinkedRecessive')).toBe('Compatible');
    expect(status(report, 'XLinkedDominant')).toBe('RuledOut');
  });

  it('xld: XLD compatible, with Y-linked and mitochondrial ruled out', () => {
    const report = reportFor(presetById('xld'));
    expect(status(report, 'XLinkedDominant')).toBe('Compatible');
    expect(status(report, 'YLinked')).toBe('RuledOut');
    expect(status(report, 'Mitochondrial')).toBe('RuledOut');
  });

  it('ylinked: Y-linked compatible, with MT and XLD ruled out', () => {
    const report = reportFor(presetById('ylinked'));
    expect(status(report, 'YLinked')).toBe('Compatible');
    expect(status(report, 'Mitochondrial')).toBe('RuledOut');
    expect(status(report, 'XLinkedDominant')).toBe('RuledOut');
  });

  it('mitochondrial: MT compatible and XLR ruled out by an affected daughter of an unaffected father', () => {
    const report = reportFor(presetById('mitochondrial'));
    expect(status(report, 'Mitochondrial')).toBe('Compatible');
    expect(status(report, 'XLinkedRecessive')).toBe('RuledOut');
  });

  it('consanguineous: AR is the only compatible model, and the first-cousin children carry F = 1/16', () => {
    const preset = presetById('consanguineous');
    const report = reportFor(preset);
    expect(report.modes.filter((m) => modeStatusOf(m) === 'Compatible').map((m) => m.mode)).toEqual([
      'AutosomalRecessive',
    ]);
    const rows = consanguinityReport(preset.persons, { alleleFreqQ: preset.config.allele_freq_q });
    for (const id of ['p9', 'p10']) {
      const row = rows.find((r) => r.individualId === id)!;
      expect(row.inbreeding, id).toBeCloseTo(1 / 16, 12);
      expect(row.parentsRelated, id).toBe(true);
      expect(row.extraRecessiveRisk, id).toBeCloseTo(preset.config.allele_freq_q / 16, 12);
    }
  });

  it('ad-incomplete: AD is conditional at 65% penetrance and ruled out at full penetrance', () => {
    const preset = presetById('ad-incomplete');
    expect(preset.config.penetrance).toBe(0.65);
    const relaxed = reportFor(preset);
    expect(status(relaxed, 'AutosomalDominant')).toBe('PossibleWithIncompletePenetranceOrDeNovo');
    expect(status(relaxed, 'YLinked')).toBe('RuledOut');

    const strict = reportFor(preset, {
      ...preset.config,
      penetrance: 1,
      phenocopy_rate: 0,
      de_novo_rate: 0,
    });
    expect(status(strict, 'AutosomalDominant')).toBe('RuledOut');
  });

  it('mixed: AR fits, AD is conditional with de novo allowed and ruled out at full penetrance', () => {
    const preset = presetById('mixed');
    const report = reportFor(preset);
    expect(status(report, 'AutosomalRecessive')).toBe('Compatible');
    expect(status(report, 'AutosomalDominant')).toBe('PossibleWithIncompletePenetranceOrDeNovo');

    const strict = reportFor(preset, {
      ...preset.config,
      penetrance: 1,
      phenocopy_rate: 0,
      de_novo_rate: 0,
    });
    expect(status(strict, 'AutosomalDominant')).toBe('RuledOut');

    // F is reported beside the likelihood, not folded into it: the shared
    // ancestry is visible while the model posterior is still the solver's.
    const p9 = consanguinityReport(preset.persons, {
      alleleFreqQ: preset.config.allele_freq_q,
    }).find((r) => r.individualId === 'p9')!;
    expect(p9.inbreeding).toBeCloseTo(1 / 16, 12);
    expect(report.modelPosterior.reduce((sum, m) => sum + m.weight, 0)).toBeCloseTo(1, 9);
  });
});
