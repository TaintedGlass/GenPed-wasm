import type { Dispatch, RefObject, SetStateAction } from 'react';
import { PresetPicker } from '../components/PresetPicker';
import { ThemeMenu } from '../components/ThemeMenu';
import { IconDownload, IconOpen, IconRedo, IconSearch, IconUndo, Logo } from '../components/icons';
import type { Preset } from '../engine/presets';
import { APP_VERSION, type Redaction } from '../repro/export';
import type { FamilyTab } from '../utils/tabs';
import type { ThemePreference } from '../utils/themePreference';
import type { SolverBackend } from '../wasm/engine';
import type { Workspace } from '../components/WorkspaceNav';

interface TopBarProps {
  workspace: Workspace;
  activeTab: FamilyTab | null;
  openPreset: (preset: Preset) => void;
  setPaletteOpen: Dispatch<SetStateAction<boolean>>;
  theme: ThemePreference;
  changeTheme: (theme: ThemePreference) => void;
  exportOpen: boolean;
  setExportOpen: Dispatch<SetStateAction<boolean>>;
  exportTriggerRef: RefObject<HTMLButtonElement | null>;
  exportMenuRef: RefObject<HTMLDivElement | null>;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onOpenFile: () => void;
  runExport: (action: () => void) => void;
  exportSvgFile: () => void;
  exportPngFile: () => Promise<void>;
  exportJson: () => void;
  exportMethods: () => void;
  exportRepro: (redaction: Redaction) => void;
  exportPedFile: () => void;
  fileRef: RefObject<HTMLInputElement | null>;
  onImport: (file: File | undefined) => Promise<void>;
  /** True while a workspace backup or restore is running. */
  backupBusy: boolean;
  backupFileRef: RefObject<HTMLInputElement | null>;
  onBackupWorkspace: () => void;
  onRestoreBackup: () => void;
  onRestoreFile: (file: File | undefined) => void;
}

/** The skip link and the top bar: brand, teaching presets, commands, theme, export and file input. */
export function AppTopBar({
  workspace,
  activeTab,
  openPreset,
  setPaletteOpen,
  theme,
  changeTheme,
  exportOpen,
  setExportOpen,
  exportTriggerRef,
  exportMenuRef,
  undo,
  redo,
  canUndo,
  canRedo,
  onOpenFile,
  runExport,
  exportSvgFile,
  exportPngFile,
  exportJson,
  exportMethods,
  exportRepro,
  exportPedFile,
  fileRef,
  onImport,
  backupBusy,
  backupFileRef,
  onBackupWorkspace,
  onRestoreBackup,
  onRestoreFile,
}: TopBarProps) {
  return (
    <>
      <a className="skip-link" href={`#ws-panel-${workspace}`}>
        Skip to chart
      </a>
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <Logo />
          </span>
          <span className="brand-text">
            {/* The app shell has no other document title, so this is the h1. */}
            <h1 className="brand-name">GenPed</h1>
            <span>Pedigree workbench</span>
          </span>
        </div>

        <div className="topbar-center">
          <PresetPicker
            activePresetId={activeTab?.presetId ?? null}
            onOpen={openPreset}
          />
        </div>

        <div className="topbar-actions">
          <button
            type="button"
            className="palette-trigger"
            onClick={() => setPaletteOpen(true)}
            title="Search commands and people (Ctrl+K)"
            aria-haspopup="dialog"
          >
            <IconSearch />
            <span>Commands</span>
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={undo}
            disabled={!canUndo}
            aria-label="Undo"
            title="Undo (Ctrl+Z)"
          >
            <IconUndo />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={redo}
            disabled={!canRedo}
            aria-label="Redo"
            title="Redo (Ctrl+Y)"
          >
            <IconRedo />
          </button>
          <button
            type="button"
            className="text-button with-icon"
            onClick={onOpenFile}
            title="Open a pedigree JSON or PED chart file"
          >
            <IconOpen />
            <span>Open</span>
          </button>
          <ThemeMenu preference={theme} onChange={changeTheme} />
          <div className="export-wrap">
            <button
              type="button"
              className="text-button with-icon"
              id="export-trigger"
              ref={exportTriggerRef}
              aria-expanded={exportOpen}
              aria-haspopup="menu"
              onClick={(event) => {
                event.stopPropagation();
                setExportOpen((open) => !open);
              }}
            >
              <IconDownload />
              Export
            </button>
            {exportOpen && (
              <div
                ref={exportMenuRef}
                className="export-menu"
                role="menu"
                aria-labelledby="export-trigger"
                onClick={(event) => event.stopPropagation()}
              >
                <button type="button" role="menuitem" onClick={() => runExport(exportSvgFile)}>
                  SVG diagram
                  <span>vector, publication-clean</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(() => void exportPngFile())}>
                  PNG image
                  <span>2× raster</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(exportJson)}>
                  Pedigree JSON
                  <span>schema v1, round-trips</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(exportMethods)}>
                  Methods paragraph
                  <span>the assumptions, in prose</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(() => exportRepro({ pseudonymiseLabels: false, withholdGenotypes: false }))}>
                  Reproducibility bundle
                  <span>config, models, evidence</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(() => exportRepro({ pseudonymiseLabels: true, withholdGenotypes: true }))}>
                  Redacted bundle
                  <span>no labels, no calls</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(exportPedFile)}>
                  PED table
                  <span>6-column · twins not carried</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => runExport(onBackupWorkspace)}
                  disabled={backupBusy}
                >
                  Workspace backup
                  <span>every chart, tab and genomic dataset</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => runExport(onRestoreBackup)}
                  disabled={backupBusy}
                >
                  Restore backup…
                  <span>merge a workspace backup file</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() =>
                    runExport(() => {
                      setExportOpen(false);
                      window.print();
                    })
                  }
                >
                  Print / Save as PDF report
                  <span>paper report, analysis included</span>
                </button>
              </div>
            )}
          </div>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json,.ped,.txt"
            className="visually-hidden"
            aria-hidden
            tabIndex={-1}
            onChange={(event) => {
              void onImport(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
          <input
            ref={backupFileRef}
            type="file"
            accept="application/json,.json"
            className="visually-hidden"
            aria-hidden
            tabIndex={-1}
            onChange={(event) => {
              onRestoreFile(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
        </div>
      </header>
    </>
  );
}

interface FooterProps {
  displayedEngine: SolverBackend;
}

/** The standing educational-use disclaimer and the engine that solved this run. */
export function AppFooter({ displayedEngine }: FooterProps) {
  return (
      <footer className="app-footer">
        <p>
          <strong>Educational use only.</strong> GenPed models Mendelian and Bayesian inheritance
          under the assumptions you set. It is not a clinical device and must not guide diagnosis,
          treatment, or reproductive decisions.
        </p>
        {/* Which engine solved this run belongs next to the version, because it
            changes the numbers a reader is about to trust. */}
        <p className="footer-meta">
          v{APP_VERSION} · no telemetry ·{' '}
          {displayedEngine === 'wasm'
            ? 'Wasm solver'
            : displayedEngine === 'typescript'
              ? 'TypeScript engine'
              : 'loading solver'}
        </p>
      </footer>
  );
}
