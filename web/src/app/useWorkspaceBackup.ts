/**
 * Whole-workspace backup and restore, wired into the shell.
 *
 * The format and the merge rules live in `utils/workspaceBackup`; this hook
 * only reads the live stores, drives the file in and out, and keeps the UI
 * state (busy line, progress, the confirmation before a restore). Keeping it
 * here leaves App.tsx a shell.
 */
import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { GenomicsApi } from '../genomics/useGenomics';
import type { BackupProgress } from '../genomics/backup';
import {
  emptyFamilyStore,
  mergeFamilyStores,
  readFamilyStoreFrom,
  type FamilyStore,
} from '../utils/families';
import {
  mergeTabsForPersist,
  readTabsFrom,
  type FamilyTab,
} from '../utils/tabs';
import { defaultStorage } from '../utils/storage';
import { downloadText } from '../utils/export';
import {
  backupTooLarge,
  createWorkspaceBackup,
  mergeWorkspaceFamilies,
  mergeWorkspaceTabs,
  parseWorkspaceBackup,
  previewWorkspaceRestore,
  serializeWorkspaceBackup,
  workspaceBackupFileName,
  type WorkspaceBackup,
  type WorkspaceRestorePreview,
} from '../utils/workspaceBackup';
import type { Notice } from './notice';

/** A validated backup waiting for the user's confirmation. */
export interface WorkspaceRestorePrompt {
  fileName: string;
  backup: WorkspaceBackup;
  preview: WorkspaceRestorePreview;
  warnings: string[];
}

interface Options {
  familyStore: FamilyStore;
  setFamilyStore: Dispatch<SetStateAction<FamilyStore>>;
  tabsRef: RefObject<FamilyTab[]>;
  setTabsNow: (
    next: FamilyTab[] | ((current: FamilyTab[]) => FamilyTab[]),
  ) => void;
  persistTabsNow: () => boolean;
  activeTabIdRef: RefObject<string | null>;
  genomics: GenomicsApi;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
  setExportOpen: Dispatch<SetStateAction<boolean>>;
  /** Stored workspace data exists that this build cannot read. */
  storageProtected: boolean;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'the browser refused the operation';
}

function tally(count: number, word: string): string {
  return `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`;
}

export function useWorkspaceBackup({
  familyStore,
  setFamilyStore,
  tabsRef,
  setTabsNow,
  persistTabsNow,
  activeTabIdRef,
  genomics,
  setNotice,
  setExportOpen,
  storageProtected,
}: Options) {
  const [busy, setBusy] = useState<'backup' | 'restore' | null>(null);
  const [progress, setProgress] = useState<BackupProgress | null>(null);
  const [restorePrompt, setRestorePrompt] = useState<WorkspaceRestorePrompt | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  /** Guards a double click the disabled button has not rendered over yet. */
  const busyRef = useRef(false);
  const backupFileRef = useRef<HTMLInputElement | null>(null);

  const backupWorkspace = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy('backup');
    setProgress(null);
    setExportOpen(false);
    setNotice({ text: 'Backing up the workspace…', kind: 'ok' });
    try {
      // Storage, not just this window: another window may have saved a chart
      // or opened a tab since this one last read. The merges are the same
      // ones every write path uses, so nothing local is dropped.
      const familyRead = readFamilyStoreFrom(defaultStorage());
      const storedFamilies = familyRead.status === 'ok' ? familyRead.store : emptyFamilyStore();
      const families = mergeFamilyStores(familyStore, storedFamilies).families;
      const tabsRead = readTabsFrom(defaultStorage());
      const tabs =
        tabsRead.status === 'ok'
          ? mergeTabsForPersist(tabsRef.current, tabsRead.tabs)
          : tabsRef.current;
      const leftOut =
        (familyRead.status === 'ok' && (familyRead.tooMany || familyRead.dropped)) ||
        familyRead.status === 'unreadable' ||
        (tabsRead.status === 'ok' && (tabsRead.tooMany || tabsRead.dropped)) ||
        tabsRead.status === 'unreadable';
      const onProgress = (next: BackupProgress) => {
        setProgress(next);
        setNotice({
          text: `${next.label}… ${next.done} of ${next.total}`,
          kind: 'ok',
        });
      };
      const genomicsSection = await genomics.store.exportLibraryForBackup(onProgress);
      const backup = createWorkspaceBackup({
        families,
        tabs,
        activeTabId: activeTabIdRef.current,
        genomics: genomicsSection,
      });
      const text = await serializeWorkspaceBackup(backup, { onProgress });
      downloadText(workspaceBackupFileName(), text, 'application/json');
      setNotice({
        text: `Workspace backup saved: ${tally(families.length, 'saved chart')}, ${tally(
          tabs.length,
          'open tab',
        )}, ${tally(genomicsSection.datasets.length, 'genomic dataset')}. Keep the file somewhere other than this browser.${
          leftOut
            ? ' Some stored data could not be read and was left out; the browser copy is untouched.'
            : ''
        }`,
        kind: 'ok',
      });
    } catch (cause) {
      setNotice({
        text: `The workspace backup failed: ${messageOf(cause)}`,
        kind: 'error',
      });
    } finally {
      busyRef.current = false;
      setBusy(null);
      setProgress(null);
    }
  }, [activeTabIdRef, familyStore, genomics, setExportOpen, setNotice, tabsRef]);

  const openRestorePicker = useCallback(() => {
    backupFileRef.current?.click();
  }, []);

  const chooseRestoreFile = useCallback(
    async (file: File | undefined) => {
      if (!file || busyRef.current) return;
      setExportOpen(false);
      const refused = backupTooLarge(file.name, file.size);
      if (refused) {
        setNotice({ text: refused, kind: 'error' });
        return;
      }
      if (storageProtected) {
        setNotice({
          text: 'Saved workspace data in this browser could not be read, so a restore would risk overwriting it. Reset that data first (the banner offers it), then restore the backup.',
          kind: 'error',
        });
        return;
      }
      setNotice({ text: `Reading “${file.name}”…`, kind: 'ok' });
      try {
        const text = await file.text();
        const read = parseWorkspaceBackup(text);
        if (read.status === 'error') {
          setNotice({ text: read.error, kind: 'error' });
          return;
        }
        const preview = previewWorkspaceRestore(
          familyStore,
          tabsRef.current,
          read.backup,
        );
        setRestoreError(null);
        setRestorePrompt({
          fileName: file.name,
          backup: read.backup,
          preview,
          warnings: read.warnings,
        });
        setNotice(null);
      } catch (cause) {
        setNotice({
          text: `“${file.name}” could not be read: ${messageOf(cause)}`,
          kind: 'error',
        });
      }
    },
    [familyStore, setExportOpen, setNotice, storageProtected, tabsRef],
  );

  const cancelRestore = useCallback(() => {
    if (busyRef.current) return;
    setRestorePrompt(null);
    setRestoreError(null);
  }, []);

  const confirmRestore = useCallback(async () => {
    const prompt = restorePrompt;
    if (!prompt || busyRef.current) return;
    busyRef.current = true;
    setBusy('restore');
    setRestoreError(null);
    setProgress(null);
    try {
      const library = await genomics.store.restoreLibraryFromBackup(
        prompt.backup.genomics,
        setProgress,
      );
      // Merge, never replace: the same rules the confirmation previewed.
      setFamilyStore((current) => mergeWorkspaceFamilies(current, prompt.backup));
      const tabMerge = mergeWorkspaceTabs(tabsRef.current, prompt.backup);
      setTabsNow(tabMerge.tabs);
      // Write the strip now, not at the next debounce: a restore is exactly
      // when the user may reload or close the tab.
      const tabsStored = persistTabsNow();
      await genomics.refresh();
      setNotice({
        text: `Workspace restored: ${tally(
          prompt.preview.families.added + prompt.preview.families.updated,
          'saved chart',
        )} merged, ${tally(tabMerge.added + tabMerge.replaced, 'open tab')} merged, ${tally(
          library.datasetsAdded,
          'genomic dataset',
        )} added. Nothing was deleted.${
          tabsStored
            ? ''
            : ' The open tabs could not be written to storage and will not survive a reload.'
        }`,
        kind: tabsStored ? 'ok' : 'error',
      });
      setRestorePrompt(null);
    } catch (cause) {
      setRestoreError(`The restore failed: ${messageOf(cause)}`);
    } finally {
      busyRef.current = false;
      setBusy(null);
      setProgress(null);
    }
  }, [
    genomics,
    persistTabsNow,
    restorePrompt,
    setFamilyStore,
    setNotice,
    setTabsNow,
    tabsRef,
  ]);

  return {
    backupFileRef,
    backupBusy: busy,
    backupProgress: progress,
    restorePrompt,
    restoreError,
    backupWorkspace,
    openRestorePicker,
    chooseRestoreFile,
    cancelRestore,
    confirmRestore,
  };
}
