import { startTransition, useEffect, useRef, useState } from 'react';
import { analyzePedigree } from '../engine/genetics';
import { coupleFromKey } from '../engine/relationships';
import type { DeclaredEvidence } from '../genomics/declaredEvidence';
import type { AnalysisReport, PedigreeInput, Person, SolverConfig } from '../types/genetics';
import {
  evaluatePedigree,
  evaluatePedigreeAsync,
  evaluatePedigreeLean,
  loadSolver,
  solverBackend,
  solverFailureReason,
  SolverDeadlineError,
  SolverSupersededError,
  WORKER_THRESHOLD,
  type LeanUpdate,
  type SolverBackend,
  type SolverFailureReason,
} from '../wasm/engine';
import { clearSolveFailure, isReportStale, markSolveFailed, NO_SOLVE_FAILURE } from '../utils/solveDisplay';
import { modeFactsFromStatus } from '../utils/modeStatus';
import { EMPTY_REPORT } from './report';
import type { ModeReport } from '../types/genetics';

interface Options {
  activeTabId: string | null;
  persons: Person[];
  couples: string[];
  config: SolverConfig;
  evidence: DeclaredEvidence;
  selectedId: string | null;
  targetPartnerId: string | null;
}

/** Pedigrees at or above this size paint a lean summary before the full report. */
export const LEAN_FIRST_THRESHOLD = 20;

/**
 * Name the engine behind a report that may be a composite.
 *
 * The base solve may come from the worker while the target sections are
 * finished on the TypeScript reference engine on the main thread. That is
 * provenance only: name the weaker engine so a TypeScript contribution is
 * never hidden behind a Wasm label, without treating it as a solver failure.
 */
export function compositeEngine(engine: SolverBackend, main: SolverBackend): SolverBackend {
  return engine === 'typescript' || main === 'typescript'
    ? 'typescript'
    : engine === 'wasm' || main === 'wasm'
      ? 'wasm'
      : 'loading';
}

/**
 * Merge a lean summary into a report (a full one for the same chart, or an
 * empty skeleton on the first solve). Only the verdict facts, likelihoods,
 * model posterior and focused carrier risk move; all other sections stay from
 * the last full report and are filled in when the full solve lands.
 */
export function mergeLeanReport(base: AnalysisReport, update: LeanUpdate): AnalysisReport {
  const existing = new Map(base.modes.map((mode) => [mode.mode, mode]));
  const modes: ModeReport[] = update.modes.map((summary) => {
    const old = existing.get(summary.mode);
    const facts = modeFactsFromStatus(
      summary.status,
      old ?? { tooComplex: false, strictFeasible: false, currentFeasible: false },
    );
    const next: ModeReport = old
      ? { ...old, ...facts, logLikelihood: summary.logLikelihood }
      : {
          mode: summary.mode,
          ...facts,
          conflicts: [],
          explanation: '',
          validAssignments: 0,
          truncated: false,
          logLikelihood: summary.logLikelihood,
          individuals: [],
          target: null,
          couple: null,
        };
    const risk = summary.carrierRisk;
    if (risk != null && update.targetId) {
      if (next.target?.id === update.targetId) {
        next.target = { ...next.target, carrierRisk: risk };
      }
      if (next.individuals.some((person) => person.id === update.targetId)) {
        next.individuals = next.individuals.map((person) =>
          person.id === update.targetId ? { ...person, carrierRisk: risk } : person,
        );
      }
    }
    return next;
  });

  let maxLog = Number.NEGATIVE_INFINITY;
  for (const mode of modes) {
    if (mode.currentFeasible && Number.isFinite(mode.logLikelihood) && mode.logLikelihood > maxLog) {
      maxLog = mode.logLikelihood;
    }
  }
  const scaled = modes.map((mode) => ({
    mode: mode.mode,
    weight:
      mode.currentFeasible && Number.isFinite(mode.logLikelihood)
        ? Math.exp(mode.logLikelihood - maxLog)
        : 0,
  }));
  const total = scaled.reduce((sum, entry) => sum + entry.weight, 0);
  const modelPosterior = scaled.map((entry) => ({
    mode: entry.mode,
    weight: total > 0 ? entry.weight / total : 0,
  }));
  return { ...base, modes, modelPosterior };
}

/**
 * The chart's analysis report and the solve lifecycle that produces it.
 *
 * The report follows the active tab. What the chart shows about each model
 * (verdict, likelihood, posteriors, conflicts) does not depend on which person
 * is selected, so that solve is cached per chart and the selection only
 * recomputes the target and couple sections. The chart solve goes to a worker
 * on large pedigrees; the selection-only solve is a fraction of it.
 */
export function useSolver({
  activeTabId,
  persons,
  couples,
  config,
  evidence,
  selectedId,
  targetPartnerId,
}: Options) {
  const [backend, setBackend] = useState<SolverBackend>(() => solverBackend());
  const [solverFailure, setSolverFailure] = useState<SolverFailureReason | null>(() =>
    solverFailureReason(),
  );
  /** Mirror the boundary's current backend and failure state into React. */
  const syncSolverState = () => {
    setBackend(solverBackend());
    setSolverFailure(solverFailureReason());
  };
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      if (cancelled) return;
      void loadSolver().then(() => {
        if (cancelled) return;
        setBackend(solverBackend());
        setSolverFailure(solverFailureReason());
      });
    };
    // Fetch and compile the Wasm solver once the browser is idle, instead of
    // competing with fonts and the first chart paint on mount.
    const idle = (window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    }).requestIdleCallback;
    if (typeof idle === 'function') {
      const handle = idle(load, { timeout: 2000 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback?.(handle);
      };
    }
    const timer = window.setTimeout(load, 1200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  // The report follows the active tab. What the chart shows about each model
  // (verdict, likelihood, posteriors, conflicts) does not depend on which
  // person is selected, so that solve is cached per chart and the selection
  // only recomputes the target and couple sections. The chart solve goes to a
  // worker on large pedigrees; the selection-only solve is a fraction of it.
  const baseReportRef = useRef<{ hash: string; report: AnalysisReport; engine: SolverBackend } | null>(null);
  const targetReportRef = useRef<{ hash: string; report: AnalysisReport; engine: SolverBackend } | null>(null);
  /** The selection hash currently on screen, so a cached report is not re-applied. */
  const shownRef = useRef<string | null>(null);
  /**
   * The shape of the last solve this effect acted on, split from the config.
   *
   * A change that keeps the structure and only moves a config value is a
   * slider pull: it gets lean updates while it keeps moving, then one full
   * solve when it settles. Everything else keeps the full path.
   */
  const lastSolveKeyRef = useRef<{
    structure: string;
    config: string;
    /** Everything but the cast: selection, couples, evidence, tab. */
    context: string;
  } | null>(null);
  /** Solver-relevant fields of the last render, to spot a label-only keystroke. */
  const personGeneticsRef = useRef<string | null>(null);
  /** Bumped for every lean request and every committed full report; older lean replies are dropped. */
  const leanSeqRef = useRef(0);
  // The report belongs to the tab that produced it: after a tab switch the old
  // one describes another family, whose person ids may collide.
  const [reportState, setReportState] = useState<{
    tabId: string | null;
    report: AnalysisReport;
    /** The selection this report was solved for, so it cannot be shown under another. */
    selectedId: string | null;
    targetPartnerId: string | null;
    /** Which engine produced this report (a worker can answer differently from the main thread). */
    engine: SolverBackend;
  }>({
    tabId: null,
    report: EMPTY_REPORT,
    selectedId: null,
    targetPartnerId: null,
    engine: solverBackend(),
  });
  /**
   * The tab whose last solve failed.
   *
   * Kept apart from the report: the first solve can fail before any report
   * exists, and a report solved for another chart must not be relabelled.
   */
  const [solveFailure, setSolveFailure] = useState(NO_SOLVE_FAILURE);
  /** The last failure was the worker's deadline, not a generic solve error. */
  const [solveDeadline, setSolveDeadline] = useState(false);
  /** Bumped by Retry to re-run the solve effect after a failure. */
  const [solveAttempt, setSolveAttempt] = useState(0);
  const report = reportState.tabId === activeTabId ? reportState.report : EMPTY_REPORT;
  /** The report on screen is for this tab, and a later solve failed. */
  const reportIsStale = isReportStale(solveFailure, activeTabId);
  /**
   * The engine behind what is on screen.
   *
   * A worker solve can use the TypeScript engine while the main thread's Wasm
   * module loaded fine, so the footer must read the report's engine, not the
   * main thread's backend. Before the first report for this tab, the backend
   * is all there is to name.
   */
  const displayedEngine: SolverBackend =
    reportState.tabId === activeTabId && reportState.report.modes.length > 0
      ? reportState.engine
      : backend;
  /** True only while the report on screen belongs to the current selection. */
  const reportMatchesSelection =
    reportState.tabId === activeTabId &&
    reportState.selectedId === selectedId &&
    reportState.targetPartnerId === targetPartnerId;
  const [isComputing, setIsComputing] = useState(false);
  /**
   * A solve the user cancelled.
   *
   * The effect's cleanup already drops a late worker reply; this flag makes the
   * re-run that the cancel button triggers a no-op instead of starting the same
   * solve again. It resets on that re-run, so the next edit solves normally.
   */
  const solveCancelled = useRef(false);

  useEffect(() => {
    if (!activeTabId) return;
    if (solveCancelled.current) {
      solveCancelled.current = false;
      setIsComputing(false);
      return;
    }
    // Everything that changes the per-mode evidence, without the selection.
    const baseHash = JSON.stringify({
      // The report belongs to one tab: two tabs with identical content must
      // still not reuse each other's report, because a switch to the second
      // one would leave the UI with no report for it.
      tab: activeTabId,
      // Which engine answered is part of the result: a late Wasm load must
      // re-solve, and a retired module must not keep the old label.
      backend,
      p: persons,
      c: couples,
      cf: config,
      e: evidence.records,
    });
    // The target and couple sections are the only selection-dependent part.
    const selectionHash = JSON.stringify({ baseHash, t: selectedId, tp: targetPartnerId });

    // A pull that only moves a config value is not a new chart: while it keeps
    // moving it gets lean updates, and the full solve waits for it to settle.
    // Everything else (structure, selection, tab, evidence, a backend change)
    // keeps the full path.
    const structureKey = JSON.stringify({
      tab: activeTabId,
      p: persons,
      c: couples,
      e: evidence.records,
      t: selectedId,
      tp: targetPartnerId,
    });
    const configKey = JSON.stringify(config);
    // Only genetic fields change the answer; a label keystroke should not run a
    // full solve on every character, so it waits briefly for typing to settle
    // while the chart still repaints immediately.
    const geneticsKey = JSON.stringify(
      persons.map((person) => [
        person.id,
        person.sex,
        person.affected,
        person.obligate_carrier,
        person.mother_id,
        person.father_id,
        person.twin?.id ?? null,
        person.twin?.zygosity ?? null,
      ]),
    );
    const previousGenetics = personGeneticsRef.current;
    personGeneticsRef.current = geneticsKey;
    const previous = lastSolveKeyRef.current;
    // What a label keystroke may change and nothing else: the cast is excluded
    // (any persons change moves structureKey), so a selection, couple, evidence
    // or tab change is never mistaken for typing and delayed by the text wait.
    const contextKey = JSON.stringify({
      tab: activeTabId,
      c: couples,
      e: evidence.records,
      t: selectedId,
      tp: targetPartnerId,
    });
    lastSolveKeyRef.current = { structure: structureKey, config: configKey, context: contextKey };
    const textOnly =
      previous !== null &&
      previous.context === contextKey &&
      previous.structure !== structureKey &&
      previous.config === configKey &&
      previousGenetics === geneticsKey;
    const configOnly =
      previous !== null && previous.structure === structureKey && previous.config !== configKey;
    const leanEligible =
      persons.length >= LEAN_FIRST_THRESHOLD &&
      typeof Worker !== 'undefined' &&
      !textOnly;

    if (shownRef.current === selectionHash) {
      // A solve for another tab may still have the spinner on; this tab needs
      // no work, so it must not keep showing one.
      setIsComputing(false);
      // The shown report is exactly this selection's, so a failure left by
      // another selection is no longer true.
      setSolveFailure((current) => clearSolveFailure(current, activeTabId));
      return;
    }

    let cancelled = false;
    let frame = 0;
    let fallback = 0;
    let settle = 0;
    // Only lean replies from this run may paint; a committed full report or a
    // newer pull bumps the sequence and makes older replies stale.
    const seq = (leanSeqRef.current += 1);
    /**
     * A solve failed: keep the last report on screen, but mark it stale so no
     * surface presents it as the answer for the chart as it is now.
     */
    const markStale = (deadline = false) => {
      if (cancelled) return;
      setIsComputing(false);
      // Every failure re-decides the deadline: a later generic failure must
      // not keep a previous run's "ran past its deadline" banner.
      setSolveDeadline(deadline);
      setSolveFailure((current) => markSolveFailed(current, activeTabId));
    };
    // A lean pull keeps the last report on screen; a spinner would flicker on
    // every tick. The full solve after the pull settles stays silent for the
    // same reason, so only the full path announces that it is computing.
    if (!leanEligible) setIsComputing(persons.length >= 7);

    // Coalesce the result onto an animation frame, so a burst of edits never
    // paints more often than the display can show.
    const apply = (next: AnalysisReport, engine: SolverBackend) => {
      if (cancelled) return;
      // A report is often a composite: the base solve may come from the worker
      // while the target sections are finished on the main thread. Name the
      // weaker engine, so a TypeScript contribution is never hidden behind a
      // Wasm label (the two agree numerically, but the footer must not lie).
      const named = compositeEngine(engine, solverBackend());
      let done = false;
      const commit = () => {
        // Both the frame and the timer below call this; the first one wins and
        // cancels the other, so the report is applied (and rendered) once.
        if (cancelled || done) return;
        done = true;
        if (frame) {
          window.cancelAnimationFrame(frame);
          frame = 0;
        }
        window.clearTimeout(fallback);
        // This full report is newer than any lean reply still in flight.
        leanSeqRef.current += 1;
        shownRef.current = selectionHash;
        // A full report can take hundreds of milliseconds to render on a
        // large pedigree: a transition keeps typing and clicking responsive
        // while React applies it.
        startTransition(() => {
          setReportState({ tabId: activeTabId, report: next, selectedId, targetPartnerId, engine: named });
        });
        setSolveFailure((current) => clearSolveFailure(current, activeTabId));
        setSolveDeadline(false);
        setIsComputing(false);
      };
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        // A hidden tab gets no animation frames at all, which used to leave the
        // verdict strip at 0/0/0 and the model list empty until the tab was
        // looked at. The report is data, not paint: apply it now.
        commit();
        return;
      }
      frame = window.requestAnimationFrame(commit);
      // Frames can also be starved by a throttled background timer, so the
      // result lands regardless. Whichever fires first wins.
      fallback = window.setTimeout(commit, 250);
    };

    const baseInput: PedigreeInput = {
      schema_version: 1,
      persons,
      config,
      couples: couples.flatMap((key) => {
        const pair = coupleFromKey(key);
        return pair ? [pair] : [];
      }),
      // Absent when no marker is declared, which reproduces the phenotype-only
      // answer exactly.
      ...(evidence.records.length > 0 ? { marker_evidence: evidence.records } : {}),
    };

    /**
     * Paint a lean summary onto the report on screen.
     *
     * Only the fields the summary carries move: each mode's verdict and
     * likelihood, and the focused person's carrier risk. The rest of the
     * report (individuals, target, couple, warnings) stays that of the last
     * full solve, so the chart never blanks or reshapes mid-drag.
     */
    const applyLean = (update: LeanUpdate) => {
      if (cancelled || seq !== leanSeqRef.current) return;
      setReportState((current) => {
        const sameTab = current.tabId === activeTabId;
        const report = mergeLeanReport(sameTab ? current.report : EMPTY_REPORT, update);
        return {
          ...current,
          tabId: activeTabId,
          report,
          ...(sameTab ? {} : { selectedId: null, targetPartnerId: null }),
          engine: update.engine,
        };
      });
    };

    /** Complete the chart's report with the sections the selection changes. */
    const finish = (base: AnalysisReport, engine: SolverBackend) => {
      if (cancelled) return;
      if (!selectedId) {
        targetReportRef.current = { hash: selectionHash, report: base, engine };
        apply(base, engine);
        return;
      }
      if (targetReportRef.current?.hash === selectionHash) {
        const cached = targetReportRef.current;
        apply(cached.report, cached.engine);
        return;
      }
      // The Inspector's per-person sections are solved from the cached
      // report: one accumulate/joint peel and one leave-one-out peel per
      // model, instead of re-running the chart and its conflict search.
      try {
        const next = analyzePedigree(
          {
            ...baseInput,
            target_individual_id: selectedId,
            ...(selectedId && targetPartnerId ? { target_partner_id: targetPartnerId } : {}),
          },
          { targetOnlyOf: base },
        );
        // The target/couple sections are always finished by the TypeScript
        // reference engine here, not by the main thread's Wasm backend, so
        // the composite report must name `typescript` or the footer would
        // hide that contribution behind a Wasm label.
        targetReportRef.current = { hash: selectionHash, report: next, engine: 'typescript' };
        apply(next, 'typescript');
      } catch (error) {
        console.warn('The selection solve failed; keeping the last report.', error);
        markStale();
      }
    };

    const solveBase = () => {
      if (cancelled) return;
      const cached = baseReportRef.current;
      if (cached?.hash === baseHash) {
        finish(cached.report, cached.engine);
        return;
      }
      const store = (next: AnalysisReport, engine: SolverBackend) => {
        if (cancelled) return;
        baseReportRef.current = { hash: baseHash, report: next, engine };
        finish(next, engine);
      };
      // Yield to the browser so the loading text paints before the solve
      // starts. Large pedigrees go to a worker; small ones stay on the fast
      // synchronous path (a worker round-trip would cost more than the solve).
      if (persons.length >= WORKER_THRESHOLD) {
        void evaluatePedigreeAsync(baseInput)
          .then((solved) => {
            syncSolverState();
            store(solved.report, solved.engine);
          })
          .catch((error) => {
            if (cancelled || error instanceof SolverSupersededError) return;
            console.warn('The background solver failed; keeping the last report.', error);
            markStale(error instanceof SolverDeadlineError);
          });
      } else {
        try {
          const next = evaluatePedigree(baseInput);
          syncSolverState();
          store(next, solverBackend());
        } catch (error) {
          console.warn('The solver failed; keeping the last report.', error);
          markStale();
        }
      }
    };

    if (leanEligible) {
      // The worker coalesces these and only the newest reply paints; a stale
      // one is dropped by the sequence guard in `applyLean`. The lean path is
      // an optimisation: its failure must not throw out of this effect (the
      // full solve below is still coming).
      try {
        evaluatePedigreeLean(
          {
            ...baseInput,
            ...(selectedId ? { target_individual_id: selectedId } : {}),
          },
          applyLean,
        );
        syncSolverState();
      } catch (error) {
        console.warn('The lean solver failed; waiting for the full solve.', error);
      }
      // The pull has settled when no new value has arrived for a moment; then
      // the full report catches up with everything the summary does not carry.
      settle = window.setTimeout(
        solveBase,
        configOnly ? (textOnly ? 300 : 250) : 60,
      );
    } else {
      settle = window.setTimeout(solveBase, textOnly ? 250 : 0);
    }

    return () => {
      cancelled = true;
      window.clearTimeout(settle);
      window.clearTimeout(fallback);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [persons, config, couples, activeTabId, evidence, selectedId, targetPartnerId, backend, solveAttempt]);

  /**
   * Drop every cached solve and run the chart again.
   *
   * The stale banner offers this instead of a dead end: the report on screen
   * may be from another selection, another config, or another engine, so the
   * only safe retry forgets all of it.
   */
  const retrySolve = () => {
    baseReportRef.current = null;
    targetReportRef.current = null;
    shownRef.current = null;
    lastSolveKeyRef.current = null;
    setSolveAttempt((attempt) => attempt + 1);
  };

  /** Stop the solve in flight: its reply is dropped by the effect cleanup. */
  const cancelSolve = () => {
    solveCancelled.current = true;
    setIsComputing(false);
    setSolveAttempt((attempt) => attempt + 1);
  };

  // The last chart can be closed while a solve is still running. Its result is
  // dropped with the tab, so the spinner must not outlive it; keyed on the tab
  // alone, this cannot re-run itself.
  useEffect(() => {
    if (!activeTabId) setIsComputing(false);
  }, [activeTabId]);

  return {
    report,
    reportIsStale,
    displayedEngine,
    solverFailure,
    reportMatchesSelection,
    isComputing,
    retrySolve,
    cancelSolve,
    solveDeadline,
    reportState,
  };
}
