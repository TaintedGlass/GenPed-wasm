import { describe, expect, it } from 'vitest';
import type { AnalysisReport, ModeReport } from '../types/genetics';
import { EMPTY_REPORT } from './report';
import { solverFailureReason } from '../wasm/engine';
import { compositeEngine, mergeLeanReport } from './useSolver';

const baseMode: ModeReport = {
  mode: 'AutosomalDominant',
  conflicts: [],
  explanation: '',
  validAssignments: 0,
  truncated: false,
  logLikelihood: -5,
  individuals: [
    {
      id: 'p1',
      label: 'I-1',
      carrierRisk: 0.2,
      posteriors: [
        { genotype: 'AA', label: 'AA', prob: 0.7, atRisk: false, carrier: false },
        { genotype: 'Aa', label: 'Aa', prob: 0.3, atRisk: true, carrier: true },
      ],
    },
  ],
  target: { id: 'p1', carrierRisk: 0.2, posteriors: [] },
  couple: null,
  tooComplex: false,
  strictFeasible: false,
  currentFeasible: true,
};

describe('compositeEngine', () => {
  it('names the weaker engine without implying a failure', () => {
    expect(compositeEngine('typescript', 'wasm')).toBe('typescript');
    expect(compositeEngine('wasm', 'typescript')).toBe('typescript');
    expect(compositeEngine('wasm', 'wasm')).toBe('wasm');
    expect(compositeEngine('loading', 'wasm')).toBe('wasm');
    expect(compositeEngine('loading', 'loading')).toBe('loading');
    // A TypeScript target composite over a healthy Wasm load leaves the
    // boundary's failure state clear.
    expect(solverFailureReason()).toBeNull();
  });
});

describe('mergeLeanReport', () => {
  it('builds a lean-only report before the first full solve', () => {
    const merged = mergeLeanReport(EMPTY_REPORT, {
      targetId: 'p1',
      engine: 'wasm',
      modes: [
        {
          mode: 'AutosomalRecessive',
          status: 'Compatible',
          logLikelihood: -4,
          carrierRisk: 0.6,
        },
        {
          mode: 'AutosomalDominant',
          status: 'RuledOut',
          logLikelihood: Number.NEGATIVE_INFINITY,
          carrierRisk: null,
        },
      ],
    });
    expect(merged.modes.map((mode) => mode.mode)).toEqual([
      'AutosomalRecessive',
      'AutosomalDominant',
    ]);
    expect(merged.modes[0]?.currentFeasible).toBe(true);
    expect(merged.modes[1]?.currentFeasible).toBe(false);
    expect(merged.modelPosterior.find((entry) => entry.mode === 'AutosomalDominant')?.weight).toBe(0);
    expect(merged.modelPosterior.find((entry) => entry.mode === 'AutosomalRecessive')?.weight).toBe(1);
  });

  it('updates an existing full report status facts and focused carrier risk', () => {
    const base: AnalysisReport = {
      ...EMPTY_REPORT,
      modes: [baseMode],
      modelPosterior: [{ mode: 'AutosomalDominant', weight: 1 }],
    };
    const merged = mergeLeanReport(base, {
      targetId: 'p1',
      engine: 'wasm',
      modes: [
        {
          mode: 'AutosomalDominant',
          status: 'RuledOut',
          logLikelihood: Number.NEGATIVE_INFINITY,
          carrierRisk: 0,
        },
      ],
    });
    expect(merged.modes[0]?.currentFeasible).toBe(false);
    expect(merged.modes[0]?.logLikelihood).toBe(Number.NEGATIVE_INFINITY);
    expect(merged.modes[0]?.individuals[0]?.carrierRisk).toBe(0);
    expect(merged.modes[0]?.target?.carrierRisk).toBe(0);
    expect(merged.modelPosterior[0]?.weight).toBe(0);
    expect(base.modes).toHaveLength(1);
  });
});
