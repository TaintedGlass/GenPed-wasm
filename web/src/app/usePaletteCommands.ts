import type { Dispatch, SetStateAction } from 'react';
import { PRESETS } from '../engine/presets';
import { emptyChartState } from '../utils/tabs';
import type { Person } from '../types/genetics';
import type { SavedFamily } from '../utils/families';
import type { Workspace } from '../components/WorkspaceNav';
import type { PaletteCommand } from '../components/CommandPalette';
import { revealPersonOnCanvas } from '../components/canvas/canvasReveal';
import type { TabPatch } from './useChartEdits';
import type { Redaction } from '../repro/export';

interface Options {
  addPerson: () => void;
  setQuickAddOpen: (value: boolean) => void;
  newTab: (state: ReturnType<typeof emptyChartState>, title: string) => unknown;
  fileRef: { current: HTMLInputElement | null };
  saveActiveTab: () => void;
  linking: boolean;
  toggleLinkMode: () => void;
  commitChart: (patch: TabPatch, options?: { key?: string }) => void;
  undo: () => void;
  redo: () => void;
  setWorkspace: (value: Workspace) => void;
  zoomMode: boolean;
  setZoomMode: (value: boolean | ((current: boolean) => boolean)) => void;
  setShortcutsOpen: (value: boolean) => void;
  exportSvgFile: () => void;
  exportPngFile: () => Promise<void>;
  exportJson: () => void;
  exportMethods: () => void;
  exportRepro: (redaction: Redaction) => void;
  exportPedFile: () => void;
  openPreset: (preset: (typeof PRESETS)[number]) => void;
  families: SavedFamily[];
  openSavedFamily: (family: SavedFamily) => void;
  persons: Person[];
  activeTabId: string | null;
  overrides: Record<string, unknown>;
  patchTab: (tabId: string, patch: TabPatch) => void;
  recentCommandIds: string[];
  setRecentCommandIds: Dispatch<SetStateAction<string[]>>;
}

/**
 * The command palette's command list, rebuilt each render because the labels
 * reflect the current state ("Cancel link mode"), with recently used commands
 * leading.
 */
export function usePaletteCommands({
  addPerson,
  setQuickAddOpen,
  newTab,
  fileRef,
  saveActiveTab,
  linking,
  toggleLinkMode,
  commitChart,
  undo,
  redo,
  setWorkspace,
  zoomMode,
  setZoomMode,
  setShortcutsOpen,
  exportSvgFile,
  exportPngFile,
  exportJson,
  exportMethods,
  exportRepro,
  exportPedFile,
  openPreset,
  families,
  openSavedFamily,
  persons,
  activeTabId,
  overrides,
  patchTab,
  recentCommandIds,
  setRecentCommandIds,
}: Options) {
  // Everything the app can do, for the palette. Rebuilt each render because
  // the labels reflect the current state ("Cancel link mode").
  const rememberCommand = (id: string) => {
    setRecentCommandIds((current) =>
      [id, ...current.filter((item) => item !== id)].slice(0, 6),
    );
  };
  const paletteCommandsBase: PaletteCommand[] = [
    { id: 'new-person', group: 'Chart', label: 'Add a person', run: addPerson },
    { id: 'quick-add', group: 'Chart', label: 'Quick add a family as text', run: () => setQuickAddOpen(true) },
    { id: 'new-chart', group: 'Chart', label: 'New chart', run: () => newTab(emptyChartState(), 'Untitled chart') },
    {
      id: 'open-file',
      group: 'Chart',
      label: 'Open a chart file (JSON or PED)…',
      run: () => fileRef.current?.click(),
    },
    { id: 'save', group: 'Chart', label: 'Save to charts', hint: 'Ctrl+S', run: saveActiveTab },
    { id: 'link', group: 'Chart', label: linking ? 'Cancel link mode' : 'Link people', run: toggleLinkMode },
    {
      id: 'layout',
      group: 'Chart',
      label: 'Reset to the automatic layout',
      run: () => {
        if (Object.keys(overrides).length === 0) return;
        commitChart({ overrides: {} }, { key: 'layout' });
      },
    },
    { id: 'undo', group: 'Chart', label: 'Undo', hint: 'Ctrl+Z', run: undo },
    { id: 'redo', group: 'Chart', label: 'Redo', hint: 'Ctrl+Y', run: redo },
    { id: 'ws-pedigree', group: 'View', label: 'Show the Pedigree workspace', hint: 'Alt+1', run: () => setWorkspace('Pedigree') },
    { id: 'ws-genomics', group: 'View', label: 'Show the Genomics workspace', hint: 'Alt+2', run: () => setWorkspace('Genomics') },
    { id: 'ws-inheritance', group: 'View', label: 'Show the Inheritance workspace', hint: 'Alt+3', run: () => setWorkspace('Inheritance') },
    { id: 'zoom-mode', group: 'View', label: zoomMode ? 'Leave zoom mode' : 'Zoom to a point', run: () => setZoomMode((value) => !value) },
    { id: 'shortcuts', group: 'View', label: 'Keys and gestures', hint: '?', run: () => setShortcutsOpen(true) },
    { id: 'export-svg', group: 'Export', label: 'SVG diagram', run: exportSvgFile },
    { id: 'export-png', group: 'Export', label: 'PNG image', run: () => void exportPngFile() },
    { id: 'export-json', group: 'Export', label: 'Pedigree JSON', run: exportJson },
    { id: 'export-methods', group: 'Export', label: 'Methods paragraph', run: exportMethods },
    { id: 'export-repro', group: 'Export', label: 'Reproducibility bundle', run: () => exportRepro({ pseudonymiseLabels: false, withholdGenotypes: false }) },
    { id: 'export-repro-redacted', group: 'Export', label: 'Redacted bundle', run: () => exportRepro({ pseudonymiseLabels: true, withholdGenotypes: true }) },
    { id: 'export-ped', group: 'Export', label: 'PED table', run: exportPedFile },
    ...PRESETS.map((preset) => ({
      id: `preset-${preset.id}`,
      group: 'Teaching case',
      label: preset.name,
      run: () => openPreset(preset),
    })),
    ...families.map((family) => ({
      id: `family-${family.id}`,
      group: 'Saved chart',
      label: family.name,
      run: () => openSavedFamily(family),
    })),
    ...persons.map((person) => ({
      id: `person-${person.id}`,
      group: 'Person',
      label: `Jump to ${person.label}`,
      run: () => {
        setWorkspace('Pedigree');
        if (activeTabId) patchTab(activeTabId, { selectedId: person.id });
        // Select and centre: on a 30–100+ person chart the person may be far
        // outside the viewport, so a list jump must also pan to them.
        revealPersonOnCanvas(person.id);
      },
    })),
  ];
  // Recently used commands lead, so the palette gets faster with use. Running
  // a command from the palette is what records it; a keyboard shortcut is not
  // a visit to the list.
  const recentCommands = recentCommandIds
    .map((id) => paletteCommandsBase.find((command) => command.id === id))
    .filter((command): command is PaletteCommand => Boolean(command));
  const paletteCommands: PaletteCommand[] = [
    ...recentCommands,
    ...paletteCommandsBase.filter((command) => !recentCommandIds.includes(command.id)),
  ].map((command) => ({
    ...command,
    run: () => {
      rememberCommand(command.id);
      command.run();
    },
  }));
  return { paletteCommands };
}
