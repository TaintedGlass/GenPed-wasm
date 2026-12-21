import { lazy, Suspense, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import { CommandPalette, type PaletteCommand } from '../components/CommandPalette';
import { QuickAdd } from '../components/QuickAdd';
import { ShortcutsDialog } from '../components/ShortcutsDialog';
import type { GenomicsApi } from '../genomics/useGenomics';
import { partnerSexConflict } from '../engine/relationships';
import { afterSaveAttempt } from '../utils/savePrompt';
import { notebookStorageError, type PersistFailures } from '../utils/persist';
import { sanitiseNoteHtml } from '../utils/noteHtml';
import { emptyChartState, type FamilyTab } from '../utils/tabs';
import type { SavedFamily } from '../utils/families';
import type { Person } from '../types/genetics';
import { quickAddPersonRefusal } from './importChart';
import { endHistorySessionKey, type History, type HistorySession } from './history';
import { isCoarsePointer } from './dom';
import type { Notice } from './notice';
import type { PendingAction } from './useShellUi';
import type { SaveTabResult, } from './useLibraryActions';
import type { TabPatch } from './useChartEdits';
import type { QuickAddResult } from '../utils/quickAdd';
import type { SolverBackend } from '../wasm/engine';
import { AppFooter } from './AppChrome';
import { WorkspaceRestoreDialog } from './WorkspaceRestoreDialog';
import type { WorkspaceRestorePrompt } from './useWorkspaceBackup';
import type { BackupProgress } from '../genomics/backup';

const GenomicImport = lazy(() =>
  import('../components/GenomicImport').then((module) => ({ default: module.GenomicImport })),
);
const Notebook = lazy(() =>
  import('../components/Notebook').then((module) => ({ default: module.Notebook })),
);

interface Props {
  activeTab: FamilyTab | null;
  displayedEngine: SolverBackend;
  addChildOfCouple: (a: string, b: string) => void;
  addChildOfSingleParent: (parentId: string) => void;
  cancelLink: () => void;
  endSessions: (
    end: (sessions: Map<string, HistorySession>) => Map<string, HistorySession>,
  ) => void;
  genomics: GenomicsApi;
  history: History | undefined;
  importOpen: boolean;
  linkPartner: (a: string, b: string) => void;
  linkTarget: { a: string; b: string } | null;
  notebookOpen: boolean;
  notice: Notice | null;
  paletteCommands: PaletteCommand[];
  paletteOpen: boolean;
  pendingAction: PendingAction | null;
  persistFailures: PersistFailures;
  persistTabsNow: () => boolean;
  persons: Person[];
  quickAddOpen: boolean;
  redo: () => void;
  renameError: string;
  renameName: string;
  renameFamily: (family: SavedFamily, name: string) => boolean;
  renameTarget: SavedFamily | null;
  savePromptError: string | null;
  saveTabAsFamily: (tab: FamilyTab) => SaveTabResult;
  selectedId: string | null;
  setImportOpen: (value: boolean) => void;
  setNotebookOpen: (value: boolean) => void;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
  setPaletteOpen: Dispatch<SetStateAction<boolean>>;
  setPendingAction: Dispatch<SetStateAction<PendingAction | null>>;
  setQuickAddOpen: (value: boolean) => void;
  setRenameError: Dispatch<SetStateAction<string>>;
  setRenameName: Dispatch<SetStateAction<string>>;
  setRenameTarget: Dispatch<SetStateAction<SavedFamily | null>>;
  setSavePromptError: Dispatch<SetStateAction<string | null>>;
  setShortcutsOpen: (value: boolean) => void;
  shortcutsOpen: boolean;
  tabs: FamilyTab[];
  undo: () => void;
  commitChart: (patch: TabPatch, options?: { key?: string }) => void;
  newTab: (state: ReturnType<typeof emptyChartState>, title: string) => unknown;
  restorePrompt: WorkspaceRestorePrompt | null;
  restoreBusy: boolean;
  restoreProgress: BackupProgress | null;
  restoreError: string | null;
  cancelRestore: () => void;
  confirmRestore: () => void;
}

/**
 * Every shell overlay: the import wizard, command palette, quick add, notebook,
 * link dialog, unsaved-changes prompt, rename dialog and the toast.
 */
export function AppDialogs({
  activeTab,
  displayedEngine,
  addChildOfCouple,
  addChildOfSingleParent,
  cancelLink,
  endSessions,
  genomics,
  history,
  importOpen,
  linkPartner,
  linkTarget,
  notebookOpen,
  notice,
  paletteCommands,
  paletteOpen,
  pendingAction,
  persistFailures,
  persistTabsNow,
  persons,
  quickAddOpen,
  redo,
  renameError,
  renameName,
  renameFamily,
  renameTarget,
  savePromptError,
  saveTabAsFamily,
  selectedId,
  setImportOpen,
  setNotebookOpen,
  setNotice,
  setPaletteOpen,
  setPendingAction,
  setQuickAddOpen,
  setRenameError,
  setRenameName,
  setRenameTarget,
  setSavePromptError,
  setShortcutsOpen,
  shortcutsOpen,
  tabs,
  undo,
  commitChart,
  newTab,
  restorePrompt,
  restoreBusy,
  restoreProgress,
  restoreError,
  cancelRestore,
  confirmRestore,
}: Props) {
  const linkPeople = linkTarget
    ? {
        a: persons.find((p) => p.id === linkTarget.a) ?? null,
        b: persons.find((p) => p.id === linkTarget.b) ?? null,
      }
    : null;
  const linkConflict =
    linkPeople?.a && linkPeople.b
      ? partnerSexConflict(linkPeople.a, linkPeople.b)
      : null;

  return (
    <>
      {importOpen && (
        // A visible fallback: the shell locks the page for this dialog while
        // the lazy chunk loads, so `null` would freeze the body behind
        // nothing, with no Escape path (the wizard is not mounted yet).
        <Suspense
          fallback={
            <div className="modal-backdrop" role="status">
              <p>Loading the import wizard…</p>
            </div>
          }
        >
          <GenomicImport api={genomics} open={importOpen} onClose={() => setImportOpen(false)} />
        </Suspense>
      )}

      <CommandPalette
        open={paletteOpen}
        commands={paletteCommands}
        onClose={() => setPaletteOpen(false)}
      />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      <QuickAdd
        open={quickAddOpen}
        persons={persons}
        onClose={() => setQuickAddOpen(false)}
        onAdd={(result: QuickAddResult) => {
          // FINAL-FIX-IMPORT 1: the quick-add cap, before committing anyone.
          // A pasted block past the cap would save a chart the storage
          // readers then refuse to load, so the whole batch is refused here
          // (the single gate; see `quickAddPersonRefusal`).
          const tooMany = quickAddPersonRefusal(persons.length, result.persons.length);
          if (tooMany) {
            setNotice({ text: tooMany, kind: 'error' });
            return;
          }
          const last = result.persons[result.persons.length - 1];
          if (!activeTab) {
            // The last tab can be closed. Adding a family then has to open a
            // fresh chart instead of committing into nowhere and still
            // reporting the people as added.
            newTab(
              { ...emptyChartState(), persons: result.persons, selectedId: last?.id ?? null },
              'Untitled chart',
            );
          } else {
            commitChart({
              persons: [...persons, ...result.persons],
              selectedId: last?.id ?? selectedId,
            });
          }
          setQuickAddOpen(false);
          const added = `${result.persons.length} ${result.persons.length === 1 ? 'person' : 'people'} added.`;
          setNotice({
            text: result.warnings.length
              ? `${added} ${result.warnings.length} warning${result.warnings.length === 1 ? '' : 's'}: ${result.warnings[0]}`
              : added,
            kind: result.warnings.length ? 'error' : 'ok',
          });
        }}
      />

      <AppFooter displayedEngine={displayedEngine} />

      {notebookOpen && Boolean(activeTab) && (
        // Visible while the lazy editor loads: the shell has already locked
        // the page for this dialog.
        <Suspense
          fallback={
            <div className="modal-backdrop" role="status">
              <p>Loading the notebook…</p>
            </div>
          }
        >
          <Notebook
            open={notebookOpen && Boolean(activeTab)}
            chartId={activeTab?.id ?? ''}
            chartTitle={activeTab?.title ?? ''}
            html={activeTab?.notes ?? ''}
            onChange={(html) => commitChart({ notes: sanitiseNoteHtml(html) }, { key: 'notes' })}
            onClose={() => {
              // FINAL-FIX-STORAGE 3: closing the notebook ends the `notes`
              // session (two separated note edits = two undo steps). The
              // `.notebook` focusout branch covers blur-out; this covers a
              // close with focus still in the editor (×/Escape).
              endSessions((sessions) => endHistorySessionKey(sessions, 'notes'));
              setNotebookOpen(false);
            }}
            // The pagehide flush commits the note, then persists the tabs
            // synchronously: the debounced tab write would lose it to a frozen tab.
            onFlush={persistTabsNow}
            storageError={notebookStorageError(persistFailures)}
            onUndo={undo}
            onRedo={redo}
            canUndo={Boolean(history?.past.length)}
            canRedo={Boolean(history?.future.length)}
          />
        </Suspense>
      )}

      {linkPeople?.a && linkPeople.b && linkTarget && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) cancelLink();
          }}
        >
          <div
            className="family-modal link-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="link-modal-title"
          >
            <h2 id="link-modal-title">How are these two related?</h2>
            <p>
              {linkPeople.a.label} and {linkPeople.b.label} are both on the chart. Choose how
              they are related, or add a child of one parent.
            </p>
            <div className="link-choices">
              <button
                type="button"
                className="link-choice"
                onClick={() => {
                  linkPartner(linkPeople.a!.id, linkPeople.b!.id);
                  cancelLink();
                }}
              >
                <strong>Partners</strong>
                <span>Draw a partner line between them.</span>
              </button>
              <button
                type="button"
                className="link-choice"
                disabled={Boolean(linkConflict)}
                title={linkConflict ?? undefined}
                onClick={() => {
                  addChildOfCouple(linkPeople.a!.id, linkPeople.b!.id);
                  cancelLink();
                }}
              >
                <strong>Their child</strong>
                <span>
                  {linkConflict ??
                    'Add a child whose two parents are both on the chart.'}
                </span>
              </button>
            </div>
            <div className="link-single">
              <span>Child of one parent — the other parent is unknown</span>
              <div className="link-single-actions">
                <button
                  type="button"
                  className="small-button"
                  onClick={() => {
                    addChildOfSingleParent(linkPeople.a!.id);
                    cancelLink();
                  }}
                >
                  Child of {linkPeople.a.label}
                </button>
                <button
                  type="button"
                  className="small-button"
                  onClick={() => {
                    addChildOfSingleParent(linkPeople.b!.id);
                    cancelLink();
                  }}
                >
                  Child of {linkPeople.b.label}
                </button>
              </div>
            </div>
            <div className="modal-actions">
              <button type="button" className="text-button" onClick={cancelLink}>
                Cancel link mode
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingAction && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setPendingAction(null);
              setSavePromptError(null);
            }
          }}
        >
          <div
            className="family-modal save-prompt"
            role="dialog"
            aria-modal="true"
            aria-labelledby="save-prompt-title"
          >
            <h2 id="save-prompt-title">Save your changes?</h2>
            <p>
              This chart has edits that exist only in this browser. Save them to your
              charts before you {pendingAction.label.charAt(0).toLowerCase() + pendingAction.label.slice(1)}?
            </p>
            {savePromptError && (
              <p className="form-error" id="save-prompt-error" role="alert">
                {savePromptError}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="small-button"
                onClick={() => {
                  setPendingAction(null);
                  setSavePromptError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="small-button danger"
                onClick={() => {
                  const action = pendingAction;
                  setPendingAction(null);
                  setSavePromptError(null);
                  action.run();
                }}
              >
                {savePromptError ? 'Discard anyway' : 'Discard'}
              </button>
              <button
                type="button"
                className="primary-button"
                aria-describedby={savePromptError ? 'save-prompt-error' : undefined}
                onClick={() => {
                  const action = pendingAction;
                  const tab = tabs.find((item) => item.id === action.tabId);
                  const result = tab ? saveTabAsFamily(tab) : null;
                  const step = afterSaveAttempt(
                    result ? result.kind === 'saved' : true,
                    result?.kind === 'refused' ? result.refusal : 'storage',
                  );
                  setSavePromptError(step.error);
                  if (step.keepOpen) return;
                  setPendingAction(null);
                  // The saved family is passed along: the holder check must
                  // see the library entry this click just created, before its
                  // state update renders.
                  if (step.runAction) action.run(result?.kind === 'saved' ? result.family : null);
                }}
              >
                Save to charts
              </button>
            </div>
          </div>
        </div>
      )}

      {renameTarget && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setRenameTarget(null);
          }}
        >
          <form
            className="family-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="rename-title"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              const name = renameName.trim();
              if (!name) {
                setRenameError('Give the chart a name.');
                return;
              }
              // The dialog closes only once the rename is stored; on a
              // refused write it stays open with the typed name kept, so
              // the user can free space and retry instead of retyping.
              if (!renameFamily(renameTarget, name)) return;
              setRenameTarget(null);
              setRenameError('');
            }}
          >
            <h2 id="rename-title">Rename chart</h2>
            <p>
              The name appears in the tab strip and in the list of saved charts on the left.
            </p>
            <label className="field">
              <span>Chart name</span>
              <input
                autoFocus={!isCoarsePointer()}
                value={renameName}
                maxLength={120}
                onChange={(event) => {
                  setRenameName(event.target.value);
                  if (renameError) setRenameError('');
                }}
                aria-invalid={Boolean(renameError)}
                aria-describedby={renameError ? 'rename-error' : undefined}
              />
            </label>
            {renameError && (
              <p className="form-error" id="rename-error" role="alert">
                {renameError}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="small-button"
                onClick={() => setRenameTarget(null)}
              >
                Cancel
              </button>
              <button type="submit" className="primary-button">
                Rename
              </button>
            </div>
          </form>
        </div>
      )}

      <WorkspaceRestoreDialog
        prompt={restorePrompt}
        busy={restoreBusy}
        progress={restoreProgress}
        error={restoreError}
        onCancel={cancelRestore}
        onConfirm={confirmRestore}
      />

      <div
        className={`toast ${notice ? 'is-visible' : ''} ${
          notice?.kind === 'error' ? 'is-error' : ''
        }`}
        role={notice?.kind === 'error' ? 'alert' : 'status'}
        aria-live={notice?.kind === 'error' ? 'assertive' : 'polite'}
      >
        {notice?.text}
        {notice?.kind === 'error' && (
          <button type="button" className="text-button" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        )}
      </div>
    </>
  );
}
