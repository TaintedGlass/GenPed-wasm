import { useEffect, useRef, useState } from 'react';
import { PresetPicker } from '../components/PresetPicker';
import { ThemeMenu } from '../components/ThemeMenu';
import { WorkspaceNav } from '../components/WorkspaceNav';
import { useMenuKeyboard } from '../utils/menuKeys';
import {
  IconChevronDown,
  IconDownload,
  IconInfo,
  IconOpen,
  IconRedo,
  IconSearch,
  IconUndo,
  Logo,
} from '../components/icons';
import { APP_VERSION } from '../repro/export';
import type { SolverBackend } from '../wasm/engine';
import { useChart } from './context/ChartContext';
import { useShellUiContext } from './context/ShellUiContext';

/** The skip link and the top bar: brand, workspaces, teaching presets, actions and file inputs. */
export function AppTopBar() {
  const { activeTab, undo, redo, canUndo, canRedo } = useChart();
  const {
    workspace,
    setWorkspace,
    genomics,
    openPreset,
    setPaletteOpen,
    theme,
    changeTheme,
    exportOpen,
    setExportOpen,
    exportTriggerRef,
    exportMenuRef,
    onOpenFile,
    fileRef,
    onImport,
    runExport,
    exportSvgFile,
    exportPngFile,
    exportJson,
    exportMethods,
    exportRepro,
    exportPedFile,
    shareLink,
    backupBusy,
    backupFileRef,
    onBackupWorkspace,
    onRestoreBackup,
    onRestoreFile,
  } = useShellUiContext();
  const genomicsAvailable = genomics.dataset !== null;
  const [openMenu, setOpenMenu] = useState(false);
  const openWrapRef = useRef<HTMLDivElement | null>(null);
  const openTriggerRef = useRef<HTMLButtonElement | null>(null);
  const openMenuRef = useRef<HTMLDivElement | null>(null);
  const [phoneOpenMenu, setPhoneOpenMenu] = useState(false);
  const phoneOpenWrapRef = useRef<HTMLDivElement | null>(null);
  const phoneOpenTriggerRef = useRef<HTMLButtonElement | null>(null);
  const phoneOpenMenuRef = useRef<HTMLDivElement | null>(null);

  useMenuKeyboard({
    open: openMenu,
    onClose: () => setOpenMenu(false),
    menuRef: openMenuRef,
    triggerRef: openTriggerRef,
  });

  useMenuKeyboard({
    open: phoneOpenMenu,
    onClose: () => setPhoneOpenMenu(false),
    menuRef: phoneOpenMenuRef,
    triggerRef: phoneOpenTriggerRef,
  });

  useEffect(() => {
    if (!openMenu) return;
    const closePointer = (event: PointerEvent) => {
      if (openWrapRef.current?.contains(event.target as Node)) return;
      setOpenMenu(false);
    };
    const closeKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpenMenu(false);
      openTriggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', closePointer, true);
    window.addEventListener('keydown', closeKey);
    return () => {
      document.removeEventListener('pointerdown', closePointer, true);
      window.removeEventListener('keydown', closeKey);
    };
  }, [openMenu]);

  useEffect(() => {
    if (!phoneOpenMenu) return;
    const closePointer = (event: PointerEvent) => {
      if (phoneOpenWrapRef.current?.contains(event.target as Node)) return;
      setPhoneOpenMenu(false);
    };
    const closeKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      setPhoneOpenMenu(false);
      phoneOpenTriggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', closePointer, true);
    window.addEventListener('keydown', closeKey);
    return () => {
      document.removeEventListener('pointerdown', closePointer, true);
      window.removeEventListener('keydown', closeKey);
    };
  }, [phoneOpenMenu]);

  return (
    <>
      <a className="skip-link" href={`#ws-panel-${workspace}`}>
        Skip to chart
      </a>
      <header className="topbar">
        <div className="topbar-left">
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
          <div className="topbar-history">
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
          </div>
        </div>

        <div className="topbar-center">
          <WorkspaceNav
            active={workspace}
            onChange={setWorkspace}
            genomicsAvailable={genomicsAvailable}
          />
        </div>

        <div className="topbar-actions">
          <PresetPicker
            activePresetId={activeTab?.presetId ?? null}
            onOpen={openPreset}
          />
          <button
            type="button"
            className="palette-trigger"
            onClick={() => setPaletteOpen(true)}
            title="Search commands and people (Ctrl+K)"
            aria-haspopup="dialog"
          >
            <IconSearch />
            <span>Search commands…</span>
          </button>
          <div className="open-wrap open-wrap--desktop" ref={openWrapRef}>
            <button
              ref={openTriggerRef}
              type="button"
              className="text-button with-icon"
              id="open-trigger"
              aria-expanded={openMenu}
              aria-haspopup="menu"
              onClick={() => {
                setExportOpen(false);
                setPhoneOpenMenu(false);
                setOpenMenu((open) => !open);
              }}
              title="Open a pedigree chart file or restore a workspace backup"
            >
              <IconOpen />
              <span>Open</span>
              <IconChevronDown width={14} height={14} />
            </button>
            {openMenu && (
              <div
                ref={openMenuRef}
                className="topbar-menu"
                role="menu"
                aria-labelledby="open-trigger"
                onClick={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpenMenu(false);
                    onOpenFile();
                  }}
                >
                  Open chart file…
                  <span>JSON or PED chart file</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpenMenu(false);
                    onRestoreBackup();
                  }}
                  disabled={backupBusy}
                >
                  Restore workspace backup…
                  <span>merge a workspace backup file</span>
                </button>
              </div>
            )}
          </div>
          <div className="open-wrap open-wrap--phone" ref={phoneOpenWrapRef}>
            <button
              ref={phoneOpenTriggerRef}
              type="button"
              className="text-button with-icon topbar-more-trigger"
              aria-label="More actions"
              aria-expanded={phoneOpenMenu}
              aria-haspopup="menu"
              onClick={() => {
                setExportOpen(false);
                setOpenMenu(false);
                setPhoneOpenMenu((open) => !open);
              }}
              title="Open a pedigree chart file or restore a workspace backup"
            >
              <IconOpen />
              <span>More actions</span>
              <IconChevronDown width={14} height={14} />
            </button>
            {phoneOpenMenu && (
              <div
                ref={phoneOpenMenuRef}
                className="topbar-menu topbar-more-menu"
                role="menu"
                aria-label="More actions"
                onClick={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setPhoneOpenMenu(false);
                    onOpenFile();
                  }}
                >
                  Open chart file…
                  <span>JSON or PED chart file</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setPhoneOpenMenu(false);
                    onRestoreBackup();
                  }}
                  disabled={backupBusy}
                >
                  Restore workspace backup…
                  <span>merge a workspace backup file</span>
                </button>
              </div>
            )}
          </div>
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
                setOpenMenu(false);
                setPhoneOpenMenu(false);
                setExportOpen((open) => !open);
              }}
            >
              <IconDownload />
              Export
            </button>
            {exportOpen && (
              <div
                ref={exportMenuRef}
                className="export-menu topbar-menu"
                role="menu"
                aria-labelledby="export-trigger"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="export-section-label" role="presentation">
                  Image &amp; print
                </div>
                <button type="button" role="menuitem" onClick={() => runExport(exportSvgFile)}>
                  SVG diagram
                  <span>vector, publication-clean</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(() => void exportPngFile())}>
                  PNG image
                  <span>2× raster</span>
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
                <div className="export-section-label" role="presentation">
                  Data &amp; academic
                </div>
                <button type="button" role="menuitem" onClick={() => runExport(exportJson)}>
                  Pedigree JSON
                  <span>schema v1, round-trips</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runExport(exportPedFile)}>
                  PED table
                  <span>6-column · twins not carried</span>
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
                <button type="button" role="menuitem" onClick={() => runExport(() => void shareLink())}>
                  Copy share link
                  <span>compressed URL, 8 KB cap</span>
                </button>
                <div className="export-section-label" role="presentation">
                  Workspace
                </div>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => runExport(onBackupWorkspace)}
                  disabled={backupBusy}
                >
                  Workspace backup
                  <span>every chart, tab and genomic dataset</span>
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
        <IconInfo className="footer-icon" width={16} height={16} />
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
