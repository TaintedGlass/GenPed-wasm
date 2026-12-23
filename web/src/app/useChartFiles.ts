import type { Dispatch, SetStateAction } from 'react';
import { clampConfig } from '../engine/genetics';
import { canBePartners, coupleFromKey, coupleKey } from '../engine/relationships';
import { buildSnapshot, methodsText, type Redaction, type SnapshotInput } from '../repro/export';
import type { AnalysisReport, Person, SolverConfig } from '../types/genetics';
import {
  downloadText,
  exportPed,
  exportPng,
  exportSvg,
  parsePedigreeFile,
  pedRoundTripLosses,
  pedigreeExportBlockers,
  slug,
  toPedigreeFile,
} from '../utils/export';
import { parsePed } from '../utils/ped';
import { shareUrlForChart } from '../utils/shareUrl';
import { importTooLarge } from '../utils/importSize';
import type { ChartState, FamilyTab } from '../utils/tabs';
import type { SavedFamily } from '../utils/families';
import { sameImportedContent } from './importChart';
import { importedPersonRefusal } from './importChart';
import type { Notice } from './notice';

interface Options {
  activeTab: FamilyTab | null;
  persons: Person[];
  couples: string[];
  config: SolverConfig;
  tabsRef: { current: FamilyTab[] };
  svgRef: { current: SVGSVGElement | null };
  exportTriggerRef: { current: HTMLButtonElement | null };
  report: AnalysisReport;
  reportIsStale: boolean;
  reportMatchesSelection: boolean;
  genomicsDataset: SnapshotInput['dataset'];
  evidence: {
    requests: SnapshotInput['evidence'];
    tables: SnapshotInput['dosages'];
    recordsByRequest: SnapshotInput['records'];
  };
  guardEdits: (label: string, run: (justSaved?: SavedFamily | null) => void) => void;
  selectTab: (tabId: string) => void;
  newTab: (state: ChartState, title: string, presetId?: string | null) => unknown;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
  setExportOpen: Dispatch<SetStateAction<boolean>>;
}

/**
 * Reading chart files in and writing them out: JSON/PED import, and the
 * exports (JSON, PED, SVG, PNG, methods, reproducibility bundles).
 */
export function useChartFiles({
  activeTab,
  persons,
  couples,
  config,
  tabsRef,
  svgRef,
  exportTriggerRef,
  report,
  reportIsStale,
  reportMatchesSelection,
  genomicsDataset,
  evidence,
  guardEdits,
  selectTab,
  newTab,
  setNotice,
  setExportOpen,
}: Options) {
  const onImport = async (file: File | undefined) => {
    if (!file) return;
    // Read whole before parsing: refuse an oversized pick before file.text()
    // materialises it.
    const refused = importTooLarge(file.name, file.size);
    if (refused) {
      setNotice({ text: refused, kind: 'error' });
      return;
    }
    try {
      const text = await file.text();
      // A PED table carries no config or couples of its own; a JSON file does.
      const isPed = /\.(ped|txt)$/i.test(file.name);
      const parsed = isPed
        ? { ...parsePed(text), config: clampConfig(undefined) }
        : parsePedigreeFile(text);
      // The byte cap cannot bound the cast: a ~1 MB PED is thousands of
      // people. Refuse past the person cap before the chart is built.
      const tooMany = importedPersonRefusal(file.name, parsed.persons.length);
      if (tooMany) {
        setNotice({ text: tooMany, kind: 'error' });
        return;
      }
      const baseName = file.name
        .replace(/\.(json|ped|txt)$/i, '')
        .replace(/[_-]+/g, ' ')
        .trim();
      guardEdits(`Import “${file.name}”`, () => {
        const state: ChartState = {
          persons: parsed.persons,
          couples: parsed.couples.map(([a, b]) => coupleKey(a, b)),
          config: clampConfig(parsed.config),
          focusedMode: 'AutosomalDominant',
          overrides: {},
          selectedId:
            parsed.persons.find((p) => p.affected === true)?.id ?? parsed.persons[0]?.id ?? null,
        };
        // Importing the same file twice focuses the first copy rather than
        // adding another tab for the same chart. "The same file" means the
        // same content, not merely the same name (F8): a different file
        // that shares the title is imported as its own tab.
        const title = baseName || 'Imported chart';
        // The ref, not this render: the file read above may have outlived the
        // tab strip this closure saw.
        const alreadyOpen = tabsRef.current.find(
          (tab) =>
            tab.title === title &&
            !tab.familyId &&
            sameImportedContent(
              tab.persons,
              tab.couples,
              state.persons,
              state.couples,
              tab.config,
              state.config,
            ),
        );
        if (alreadyOpen) {
          selectTab(alreadyOpen.id);
          setNotice({ text: `“${title}” is already open.`, kind: 'ok' });
          return;
        }
        newTab(state, title);
        setNotice({
          text: `Imported ${parsed.persons.length} ${parsed.persons.length === 1 ? 'person' : 'people'}.`,
          kind: 'ok',
        });
      });
    } catch (error) {
      setNotice({
        text:
          error instanceof Error ? error.message : 'The pedigree file could not be read.',
        kind: 'error',
      });
    }
  };

  const exportJson = () => {
    const blockers = pedigreeExportBlockers(persons);
    if (blockers.length) {
      setNotice({ text: blockers.join(' '), kind: 'error' });
      setExportOpen(false);
      return;
    }
    const payload = toPedigreeFile(persons, config, couples);
    // The JSON writer leaves out an explicit couple that cannot reproduce (two
    // partners of the same sex), because the reader refuses such a pair. Say so
    // instead of dropping the link silently, the way the PED export reports its
    // losses: the file is still written, so this is a note, not an error.
    const byId = new Map(persons.map((person) => [person.id, person]));
    const written = new Set(payload.couples.map(([a, b]) => coupleKey(a, b)));
    const droppedCouples = new Set<string>();
    for (const key of couples) {
      const pair = coupleFromKey(key);
      if (!pair) continue;
      const [a, b] = pair;
      if (a === b) continue;
      const normalized = coupleKey(a, b);
      if (written.has(normalized) || droppedCouples.has(normalized)) continue;
      const first = byId.get(a);
      const second = byId.get(b);
      if (!first || !second || canBePartners(first.sex, second.sex)) continue;
      droppedCouples.add(normalized);
    }
    if (droppedCouples.size > 0) {
      setNotice({
        text: `JSON pedigree exported. ${
          droppedCouples.size === 1
            ? 'One partner link was'
            : `${droppedCouples.size} partner links were`
        } left out: a couple of the same sex cannot be read back as a biological pairing.`,
        kind: 'ok',
      });
    }
    downloadText(
      `${slug(activeTab?.title ?? 'pedigree')}.json`,
      `${JSON.stringify(payload, null, 2)}\n`,
      'application/json',
    );
    setExportOpen(false);
  };

  /**
   * Report-derived exports are refused unless the report on screen belongs to
   * this chart and selection: a methods paragraph or a reproducibility bundle
   * describing an earlier version of the chart - or the empty report of a tab
   * that has not solved yet - is worse than no export at all.
   */
  const refuseStaleExport = (): boolean => {
    if (!reportIsStale && reportMatchesSelection && report.modes.length > 0) return false;
    setNotice({
      text: reportIsStale
        ? 'The analysis is out of date. Retry it before exporting methods or a reproducibility bundle.'
        : 'The analysis for this chart has not finished yet. Wait for it before exporting methods or a reproducibility bundle.',
      kind: 'error',
    });
    return true;
  };

  // A record of what the screen showed, for someone who was not at the screen.
  const exportRepro = (redaction: Redaction) => {
    if (refuseStaleExport()) return;
    const title = activeTab?.title ?? 'pedigree';
    const snapshot = buildSnapshot({
      title,
      config,
      persons,
      report,
      dataset: genomicsDataset,
      evidence: evidence.requests,
      dosages: evidence.tables,
      records: evidence.recordsByRequest,
      redaction,
    });
    downloadText(
      `${slug(title)}${redaction.withholdGenotypes ? '-redacted' : ''}.repro.json`,
      `${JSON.stringify(snapshot, null, 2)}\n`,
      'application/json',
    );
    setExportOpen(false);
  };

  const exportMethods = () => {
    if (refuseStaleExport()) return;
    const title = activeTab?.title ?? 'pedigree';
    const snapshot = buildSnapshot({
      title,
      config,
      persons,
      report,
      dataset: genomicsDataset,
      evidence: evidence.requests,
      dosages: evidence.tables,
      records: evidence.recordsByRequest,
    });
    downloadText(`${slug(title)}.methods.txt`, `${methodsText(snapshot)}\n`, 'text/plain');
    setExportOpen(false);
  };

  const exportSvgFile = () => {
    if (!svgRef.current) return;
    exportSvg(svgRef.current, slug(activeTab?.title ?? 'pedigree'));
    setExportOpen(false);
  };

  const exportPngFile = async () => {
    if (!svgRef.current) return;
    try {
      // No setExportOpen here: runExport already closed the menu for this
      // click, and closing again after the async render would shut a menu the
      // user reopened in the meantime.
      await exportPng(svgRef.current, slug(activeTab?.title ?? 'pedigree'));
    } catch (error) {
      setNotice({
        text: error instanceof Error ? error.message : 'PNG export failed.',
        kind: 'error',
      });
    }
  };

  const exportPedFile = () => {
    const blockers = pedigreeExportBlockers(persons);
    if (blockers.length) {
      setNotice({ text: blockers.join(' '), kind: 'error' });
      setExportOpen(false);
      return;
    }
    const losses = pedRoundTripLosses(persons, config, couples);
    if (losses.length) {
      // The table is still written - it is the format the user asked for - so
      // this is not an error. An error notice would stay on screen beside a
      // successful download, presenting success and failure as one state.
      setNotice({
        text: `PED table exported. ${losses.join(' ')} The JSON export keeps everything.`,
        kind: 'ok',
      });
    }
    exportPed(persons, `FAM-${slug(activeTab?.title ?? 'pedigree').toUpperCase()}`);
    setExportOpen(false);
  };

  /** Encode the chart into a shareable hash URL and copy it to the clipboard. */
  const shareLink = async () => {
    setExportOpen(false);
    try {
      const blockers = pedigreeExportBlockers(persons);
      if (blockers.length > 0) {
        setNotice({
          text: `This chart cannot be shared: ${blockers[0] ?? 'it cannot be exported.'}`,
          kind: 'error',
        });
        return;
      }
      if (typeof CompressionStream === 'undefined' || typeof TextEncoder === 'undefined') {
        setNotice({
          text: 'This browser cannot compress share links. Use Export → Pedigree JSON instead.',
          kind: 'error',
        });
        return;
      }
      const base = `${window.location.origin}${window.location.pathname}`;
      const url = await shareUrlForChart(base, persons, config, couples);
      if (!url) {
        setNotice({
          text: 'This chart is too large for a share link (8 KB cap). Use Export → Pedigree JSON instead.',
          kind: 'error',
        });
        return;
      }
      if (!navigator.clipboard?.writeText) {
        throw new Error('The clipboard is unavailable in this browser; export the JSON file instead.');
      }
      await navigator.clipboard.writeText(url);
      setNotice({ text: 'Share link copied to the clipboard.', kind: 'ok' });
    } catch (error) {
      setNotice({
        text: error instanceof Error ? error.message : 'The share link could not be copied.',
        kind: 'error',
      });
    }
  };

  /** Run an export command and return focus to the trigger the menu unmounted. */
  const runExport = (action: () => void) => {
    try {
      action();
    } finally {
      // A refused export (stale report) leaves the menu open, and focus on the
      // trigger outside it would make Escape - handled by the menu - unable to
      // close it. Close first, then restore focus.
      setExportOpen(false);
      exportTriggerRef.current?.focus();
    }
  };

  return {
    onImport,
    exportJson,
    refuseStaleExport,
    exportRepro,
    exportMethods,
    exportSvgFile,
    exportPngFile,
    exportPedFile,
    shareLink,
    runExport,
  };
}
