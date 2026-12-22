import { describe, expect, it } from 'vitest';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzePedigree } from './genetics';
import { PRESETS } from './presets';
import { sanitiseInput } from '../wasm/sanitise';
import {
  DEFAULT_CONFIG,
  type MarkerEvidenceRecord,
  type Person,
  type SolverConfig,
} from '../types/genetics';
import { modeStatusOf } from '../utils/modeStatus';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesPath = resolve(here, '../../../solver-core/tests/fixtures.json');

/**
 * Round every computed float to 12 significant digits before serialising.
 *
 * The Rust cross-check compares floats with an absolute tolerance of `1e-9`
 * (`solver-core/tests/cross_check.rs`). Last-ulp noise between runs - about
 * `5.6e-16` even after the peeling rewrite - is meaningless at that tolerance
 * but churns this generated file and fails the CI `git diff --exit-code`.
 * Twelve significant digits keeps each value within `5e-13` of the computed
 * one for probabilities (at most 1) and `5e-11` for the largest
 * log-likelihood (~28), both far inside `1e-9`. It cannot hide a real
 * regression either: two values that differ by `1e-9` or more - any
 * difference the cross-check would reject - are at least a thousand rounding
 * steps apart and always serialise differently. Integers (assignment counts,
 * schema versions) pass through untouched, and significant-digit rounding
 * (unlike fixed decimals) preserves tiny probabilities such as `1e-30`.
 */
function roundNumbers<T>(value: T): T {
  if (typeof value === 'number') {
    return (Number.isInteger(value) ? value : Number(value.toPrecision(12))) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => roundNumbers(entry)) as T;
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, roundNumbers(entry)]),
    ) as T;
  }
  return value;
}

function p(
  id: string,
  sex: Person['sex'],
  affected: boolean,
  mother: string | null = null,
  father: string | null = null,
): Person {
  return {
    id,
    label: id,
    sex,
    affected,
    obligate_carrier: false,
    deceased: false,
    mother_id: mother,
    father_id: father,
  };
}

/**
 * The reference fixtures the Rust solver is checked against.
 *
 * The TypeScript engine is the reference implementation. This suite writes the
 * expected verdicts, posteriors and likelihoods for a set of pedigrees to
 * `solver-core/tests/fixtures.json`, which the Rust test suite reads. A port
 * that disagrees with these numbers is wrong, however it is written.
 *
 * This is deliberately a generator, not coverage: it asserts only that it
 * wrote something. The oracle is the Rust cross-check (`solver-core/tests/
 * cross_check.rs`), which compares every field of every fixture against the
 * port. Do not read a green Vitest run here as "both engines agree".
 */
describe('reference fixtures', () => {
  it('writes the cross-check fixtures', () => {
    // Shared by the plain and the founder-inbred first-cousin cases, so the
    // two differ only in the config being checked.
    const firstCousinPersons: Person[] = [
      p('p1', 'Male', false),
      p('p2', 'Female', false),
      p('p3', 'Female', false, 'p2', 'p1'),
      p('p4', 'Male', false, 'p2', 'p1'),
      p('p5', 'Male', false),
      p('p6', 'Female', false),
      p('p7', 'Female', false, 'p3', 'p5'),
      p('p8', 'Male', false, 'p6', 'p4'),
      p('p9', 'Male', true, 'p7', 'p8'),
      p('p10', 'Female', true, 'p7', 'p8'),
    ];
    const cases: {
      name: string;
      persons: Person[];
      config: SolverConfig;
      target: string | null;
      /** Explicit partner links, for couples that share no child yet. */
      couples?: [string, string][];
      /** Declared markers, spliced into the payload both engines read. */
      evidence?: MarkerEvidenceRecord[];
      /** Test-only solver knob (a lowered factor cap), not part of the payload. */
      options?: { maxFactorEntries?: number };
    }[] = [
      {
        name: 'empty',
        persons: [],
        config: { ...DEFAULT_CONFIG },
        target: null,
      },
      {
        name: 'single-unaffected-founder',
        persons: [p('S', 'Male', false)],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: null,
      },
      {
        name: 'ad-affected-child-unaffected-parents',
        persons: [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 },
        target: 'C',
      },
      {
        name: 'ar-sibling-carrier-risk',
        persons: [
          p('F', 'Male', false),
          p('M', 'Female', false),
          p('A', 'Male', true, 'M', 'F'),
          p('S', 'Female', false, 'M', 'F'),
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.000001 },
        target: 'S',
      },
      {
        name: 'xlr-affected-daughter',
        persons: [p('F', 'Male', false), p('M', 'Female', false), p('D', 'Female', true, 'M', 'F')],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 },
        target: 'D',
      },
      {
        name: 'xld-affected-father',
        persons: [
          p('F', 'Male', true),
          p('M', 'Female', false),
          p('D', 'Female', true, 'M', 'F'),
          p('S', 'Male', false, 'M', 'F'),
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.005 },
        target: 'D',
      },
      {
        name: 'ylinked-father-to-sons',
        persons: [
          p('F', 'Male', true),
          p('M', 'Female', false),
          p('S1', 'Male', true, 'M', 'F'),
          p('S2', 'Male', true, 'M', 'F'),
          p('D', 'Female', false, 'M', 'F'),
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'S1',
      },
      {
        name: 'mitochondrial-maternal',
        persons: [
          p('M', 'Female', true),
          p('F', 'Male', false),
          p('S', 'Male', true, 'M', 'F'),
          p('D', 'Female', true, 'M', 'F'),
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.02 },
        target: 'S',
      },
      {
        name: 'unknown-sex-child',
        persons: [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Unknown', true, 'M', 'F')],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 },
        target: 'C',
      },
      {
        name: 'single-parent-child',
        persons: [p('F', 'Male', false), p('C', 'Unknown', true, null, 'F')],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'C',
      },
      {
        // The father's sex is unknown but his role is not: he must be read as
        // a man, with the male X-linked genotype space, not the mixed one.
        name: 'unknown-sex-father',
        persons: [
          p('F', 'Unknown', false),
          p('M', 'Female', false),
          p('D', 'Female', true, 'M', 'F'),
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.001 },
        target: 'D',
      },
      {
        // The same person is a mother of one child and a father of another:
        // the roles conflict, and the report must say so.
        name: 'conflicting-parent-roles',
        persons: [
          p('A', 'Unknown', false),
          p('B', 'Unknown', false),
          p('C1', 'Male', false, 'A', 'B'),
          p('C2', 'Male', false, 'B', 'A'),
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: null,
      },
      {
        // A declared female recorded as a father: the role fixes the solve
        // sex, and the contradiction is warned about.
        name: 'role-sex-conflict',
        persons: [
          p('F', 'Female', false),
          p('M', 'Female', false),
          p('C', 'Male', false, 'M', 'F'),
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: null,
      },
      {
        // An explicit couple with no child: one partner's sex is unknown, so
        // the other's settles who is the mother. The unknown partner's joint
        // states must be restricted to genotypes that role can hold.
        name: 'explicit-couple-unknown-parent',
        persons: [p('A', 'Unknown', false), p('B', 'Male', false)],
        couples: [['A', 'B']],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'A',
      },
      {
        // Y-linked is ruled out by an affected female, yet the core-only
        // likelihood (nobody is connected here) stays finite. The posterior
        // must still give the ruled-out model no weight.
        name: 'ylinked-affected-female',
        persons: [p('F', 'Male', false), p('M', 'Female', true)],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: null,
      },
      {
        // Full penetrance can explain this pattern but the configured model
        // cannot: the status is RuledOut while `strictFeasible` is true, so
        // the explanation must not read as a clean bill of health. Pinned
        // word for word against the Rust port.
        name: 'zero-penetrance',
        persons: [p('A', 'Female', true)],
        config: { ...DEFAULT_CONFIG, penetrance: 0, allele_freq_q: 0.01 },
        target: null,
      },
      {
        // An empty parent id is no link in both engines. Rust used to look up
        // id "" and condition the child on that person; TypeScript treats the
        // id as falsey and ignores it. The two reports must agree. The founder
        // has a real id: an empty person id is not valid file input, and the
        // point here is the empty *parent* reference, which must resolve to
        // nobody even though a founder is present.
        name: 'empty-parent-id',
        persons: [
          p('U', 'Female', false),
          p('F', 'Male', true),
          p('C', 'Male', true, '', 'F'),
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'C',
      },
      {
        name: 'incomplete-penetrance',
        persons: [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')],
        config: { ...DEFAULT_CONFIG, penetrance: 0.5, allele_freq_q: 0.001 },
        target: 'C',
      },
      {
        name: 'de-novo',
        persons: [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')],
        config: { ...DEFAULT_CONFIG, de_novo_rate: 0.01, allele_freq_q: 0.001 },
        target: 'C',
      },
      {
        // A rate tiny enough that the prose must say "<0.1%", not "0.0%":
        // the Rust and TypeScript explanations are compared word for word.
        name: 'tiny-de-novo-rate',
        persons: [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')],
        config: { ...DEFAULT_CONFIG, de_novo_rate: 0.0001, allele_freq_q: 0.001 },
        target: 'C',
      },
      {
        name: 'consanguineous-cousins',
        persons: firstCousinPersons,
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'p9',
      },
      {
        // The founders themselves are inbred (F = 0.25), on top of the
        // shared ancestry the loop already integrates.
        name: 'consanguineous-cousins-founder-inbreeding',
        persons: firstCousinPersons,
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01, founder_inbreeding: 0.25 },
        target: 'p9',
      },
      {
        // One declared marker: two disease alleles in an unaffected father.
        name: 'marker-evidence-single',
        persons: [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'C',
        evidence: [
          { marker_id: 'rs-single', observed_dosages: { F: 2, M: 1, C: 2 }, error_rate: 0.05 },
        ],
      },
      {
        // Two markers read as independent observations of one latent genotype,
        // the second carrying per-call rates rather than a batch rate.
        name: 'marker-evidence-multi-per-call',
        persons: [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'C',
        evidence: [
          { marker_id: 'rs-a', observed_dosages: { F: 1, M: 1, C: 1 }, error_rate: 0.02 },
          {
            marker_id: 'rs-b',
            observed_dosages: { F: 1, M: 0, C: 2 },
            error_rate: 0.05,
            error_rates: { F: 0.2, C: 0.5 },
          },
        ],
      },
      {
        // Direct likelihood tables are indexed by disease-copy count. A leading
        // -1, a middle hole and a trailing invalid entry must each stay at their
        // own index: an unusable entry is no observation, never a shifted table
        // and never a fallback to the dosage (every person also has one).
        name: 'marker-evidence-likelihood-gaps',
        persons: [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'C',
        evidence: [
          {
            marker_id: 'rs-gaps',
            observed_dosages: { F: 2, M: 1, C: 0 },
            error_rate: 0.05,
            likelihoods: {
              F: [-1, 0.9, 0.1],
              M: [0.2, -1, 0.8],
              C: [0.7, 0.3, -1],
            },
          },
        ],
      },
      {
        // One shared genotype for the MZ pair, with a marker on both twins:
        // the cross-check pins z, every posterior and the support count.
        name: 'mz-twins-marker',
        persons: [
          p('F', 'Male', false),
          p('M', 'Female', false),
          { ...p('T1', 'Male', true, 'M', 'F'), twin: { id: 'T2', zygosity: 'MZ' } },
          { ...p('T2', 'Male', false, 'M', 'F'), twin: { id: 'T1', zygosity: 'MZ' } },
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'T1',
        evidence: [
          { marker_id: 'rs-twin', observed_dosages: { T1: 1, T2: 1 }, error_rate: 0.05 },
        ],
      },
      {
        // One MZ member's sex is unknown: the shared zygote's sex is fixed by
        // the known co-twin, and the order of the two must not matter.
        name: 'mz-twins-unknown-sex',
        persons: [
          p('F', 'Male', false),
          p('M', 'Female', false),
          { ...p('T1', 'Unknown', true, 'M', 'F'), twin: { id: 'T2', zygosity: 'MZ' } },
          { ...p('T2', 'Male', false, 'M', 'F'), twin: { id: 'T1', zygosity: 'MZ' } },
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'T1',
      },
      {
        // A cap far below the production one makes an ordinary trio refuse a
        // factor: both engines must report the same TooComplex status, the
        // same truncation reason and the same partial-answer flags.
        name: 'too-complex-low-cap',
        persons: [p('F', 'Male', false), p('M', 'Female', false), p('C', 'Male', true, 'M', 'F')],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'C',
        options: { maxFactorEntries: 10 },
      },
      {
        // Twenty unrelated founders: the assignment count is the product of
        // their genotype spaces, large but still below 2^53, so the Rust u64
        // count and the TypeScript double must agree exactly.
        name: 'many-unrelated-founders',
        persons: Array.from({ length: 20 }, (_, index) =>
          p(`F${index}`, index % 2 ? 'Male' : 'Female', false),
        ),
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: null,
      },
      {
        // Both MZ members' sexes are unknown: peeling must keep the half prior
        // once and choose the skipped base factor deterministically, so this
        // fixture pins the numbers the Rust port has to reproduce.
        name: 'mz-twins-both-unknown-sex',
        persons: [
          p('F', 'Male', false),
          p('M', 'Female', false),
          { ...p('T1', 'Unknown', true, 'M', 'F'), twin: { id: 'T2', zygosity: 'MZ' } },
          { ...p('T2', 'Unknown', false, 'M', 'F'), twin: { id: 'T1', zygosity: 'MZ' } },
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'T1',
      },
      {
        // One MZ member's sex is only fixed by a parental role: T2 is a mother
        // of C, so she is a woman, while T1 is a man. The declared field said
        // unknown, so the pair used to stay MZ and the X-linked equality factor
        // was all-zero. Both engines must read the role and agree on the
        // downgrade, its warning, and the resulting numbers.
        name: 'mz-twins-role-fixed-sexes',
        persons: [
          p('F', 'Male', false),
          p('M', 'Female', false),
          { ...p('T1', 'Male', true, 'M', 'F'), twin: { id: 'T2', zygosity: 'MZ' } },
          { ...p('T2', 'Unknown', false, 'M', 'F'), twin: { id: 'T1', zygosity: 'MZ' } },
          p('C', 'Male', true, 'T2'),
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'T1',
      },
      {
        // Dizygotic twins must agree with any other sibling pair.
        name: 'dz-twins',
        persons: [
          p('F', 'Male', false),
          p('M', 'Female', false),
          { ...p('T1', 'Male', true, 'M', 'F'), twin: { id: 'T2', zygosity: 'DZ' } },
          { ...p('T2', 'Female', false, 'M', 'F'), twin: { id: 'T1', zygosity: 'DZ' } },
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'T1',
      },
      {
        // An MZ pair cannot have two parentages: the link is warned about and
        // refused, so neither member's transmission is silently dropped.
        name: 'twin-different-parents',
        persons: [
          p('F1', 'Male', false),
          p('M1', 'Female', false),
          p('F2', 'Male', false),
          p('M2', 'Female', false),
          { ...p('T1', 'Male', true, 'M1', 'F1'), twin: { id: 'T2', zygosity: 'MZ' } },
          { ...p('T2', 'Male', false, 'M2', 'F2'), twin: { id: 'T1', zygosity: 'MZ' } },
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'T1',
      },
      {
        // DZ twins with no drawn parents are ordinary unrelated people: their
        // phenotypes are not connected evidence, so the model comparison
        // ignores them (only MZ twins share a genotype).
        name: 'dz-twins-no-parents',
        persons: [
          { ...p('T1', 'Male', true), twin: { id: 'T2', zygosity: 'DZ' } },
          { ...p('T2', 'Female', false), twin: { id: 'T1', zygosity: 'DZ' } },
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: null,
      },
      {
        // Opposite recorded sexes downgrade MZ to DZ, and a one-sided link is
        // not a pair: both warnings are cross-checked word for word.
        name: 'twin-link-warnings',
        persons: [
          p('F', 'Male', false),
          p('M', 'Female', false),
          { ...p('T1', 'Male', true, 'M', 'F'), twin: { id: 'T2', zygosity: 'MZ' } },
          { ...p('T2', 'Female', false, 'M', 'F'), twin: { id: 'T1', zygosity: 'MZ' } },
          { ...p('T3', 'Male', false, 'M', 'F'), twin: { id: 'T4', zygosity: 'MZ' } },
          p('T4', 'Male', false, 'M', 'F'),
        ],
        config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
        target: 'T1',
      },
    ];

    const out = cases.map((entry) => {
      // The evidence goes into the payload, not into the call: the engine
      // derives it from the input exactly as the app does, so both engines read
      // one shape.
      const input = {
        schema_version: 1 as const,
        persons: entry.persons,
        config: entry.config,
        target_individual_id: entry.target,
        ...(entry.couples ? { couples: entry.couples } : {}),
        ...(entry.evidence ? { marker_evidence: entry.evidence } : {}),
      };
      const report = analyzePedigree(input, entry.options ?? {});
      return {
        name: entry.name,
        // The file is read by the Rust port, whose wire structs still keep the
        // twin fields flat: project through the same boundary the app uses.
        input: sanitiseInput(input),
        ...(entry.options ? { options: entry.options } : {}),
        expected: roundNumbers({
          modes: report.modes.map((m) => ({
            mode: m.mode,
            status: modeStatusOf(m),
            strictFeasible: m.strictFeasible,
            currentFeasible: m.currentFeasible,
            conflicts: m.conflicts,
            validAssignments: m.validAssignments,
            truncated: m.truncated,
            truncationReason: m.truncationReason,
            logLikelihood: m.logLikelihood,
            explanation: m.explanation,
            individuals: m.individuals.map((i) => ({
              id: i.id,
              carrierRisk: i.carrierRisk,
              posteriors: i.posteriors.map((p) => ({
                genotype: p.genotype,
                label: p.label,
                prob: p.prob,
                atRisk: p.atRisk,
                carrier: p.carrier,
              })),
            })),
            target: m.target
              ? {
                  id: m.target.id,
                  carrierRisk: m.target.carrierRisk,
                  posteriors: m.target.posteriors.map((p) => ({
                    genotype: p.genotype,
                    label: p.label,
                    prob: p.prob,
                    atRisk: p.atRisk,
                    carrier: p.carrier,
                  })),
                }
              : null,
            couple: m.couple
              ? {
                  partnerId: m.couple.partnerId,
                  childRisk: m.couple.childRisk,
                }
              : null,
          })),
          modelPosterior: report.modelPosterior,
          targetModelPosterior: report.targetModelPosterior,
          warnings: report.warnings,
          individuals: report.individuals,
          schemaVersion: report.schemaVersion,
        }),
      };
    });

    // Every preset too, so the port is checked against the teaching cases.
    const presetOut = PRESETS.map((preset) => {
      const report = analyzePedigree({
        schema_version: 1,
        persons: preset.persons,
        config: preset.config,
        target_individual_id: preset.probandId,
      });
      return {
        name: `preset:${preset.id}`,
        // Display metadata too: the Rust preset table is a hand-kept mirror,
        // and a drifted tag went unnoticed once already.
        preset: { name: preset.name, tag: preset.tag },
        input: sanitiseInput({
          schema_version: 1,
          persons: preset.persons,
          config: preset.config,
          target_individual_id: preset.probandId,
        }),
        expected: roundNumbers({
          modes: report.modes.map((m) => ({
            mode: m.mode,
            status: modeStatusOf(m),
            strictFeasible: m.strictFeasible,
            currentFeasible: m.currentFeasible,
            conflicts: m.conflicts,
            validAssignments: m.validAssignments,
            truncated: m.truncated,
            truncationReason: m.truncationReason,
            logLikelihood: m.logLikelihood,
            explanation: m.explanation,
            individuals: m.individuals.map((i) => ({
              id: i.id,
              carrierRisk: i.carrierRisk,
              posteriors: i.posteriors.map((p) => ({
                genotype: p.genotype,
                label: p.label,
                prob: p.prob,
                atRisk: p.atRisk,
                carrier: p.carrier,
              })),
            })),
            target: m.target
              ? {
                  id: m.target.id,
                  carrierRisk: m.target.carrierRisk,
                  posteriors: m.target.posteriors.map((p) => ({
                    genotype: p.genotype,
                    label: p.label,
                    prob: p.prob,
                    atRisk: p.atRisk,
                    carrier: p.carrier,
                  })),
                }
              : null,
            couple: m.couple
              ? { partnerId: m.couple.partnerId, childRisk: m.couple.childRisk }
              : null,
          })),
          modelPosterior: report.modelPosterior,
          targetModelPosterior: report.targetModelPosterior,
          warnings: report.warnings,
          individuals: report.individuals,
          schemaVersion: report.schemaVersion,
        }),
      };
    });

    // A generator that only asserts it wrote something stays green even if the
    // engine regresses, so a few reference values are pinned here by hand,
    // derived from Mendel's rules rather than read back from the engine. The
    // Rust cross-check compares the port against the same file.
    expect(presetOut.map((entry) => entry.name)).toEqual(
      PRESETS.map((preset) => `preset:${preset.id}`),
    );
    const fixture = (name: string) => out.find((entry) => entry.name === name)!;
    const modeOf = (name: string, mode: string) =>
      fixture(name).expected.modes.find((entry) => entry.mode === mode)!;
    // An affected child of two unaffected parents: dominant inheritance needs
    // a de novo allele this fixture does not give it; recessive is explained
    // by two carrier parents.
    expect(modeOf('ad-affected-child-unaffected-parents', 'AutosomalDominant').status).toBe(
      'RuledOut',
    );
    expect(modeOf('ad-affected-child-unaffected-parents', 'AutosomalRecessive').status).toBe(
      'Compatible',
    );
    // A rare allele and one affected child: the unaffected sibling is a
    // carrier with probability 2/3 under recessive inheritance (Aa out of the
    // non-aa outcomes), and 1/2 under X-linked recessive (the father gives a
    // healthy X, the mother a carrier X half the time).
    expect(
      modeOf('ar-sibling-carrier-risk', 'AutosomalRecessive').target!.carrierRisk,
    ).toBeCloseTo(2 / 3, 12);
    expect(
      modeOf('ar-sibling-carrier-risk', 'XLinkedRecessive').target!.carrierRisk,
    ).toBeCloseTo(0.5, 12);

    mkdirSync(dirname(fixturesPath), { recursive: true });
    // The Rust suite reads this file while cargo test may run in parallel with
    // this suite: a direct write can be read half-finished. Write the whole
    // document under a temporary name, then rename it into place atomically.
    const temporaryPath = `${fixturesPath}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify([...out, ...presetOut], null, 2)}\n`);
    renameSync(temporaryPath, fixturesPath);
    expect(out.length + presetOut.length).toBeGreaterThan(0);
  });
});
