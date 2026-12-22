/**
 * ShellUiContext: workspace navigation, tabs, library, dialogs, theme and
 * file/backup chrome.
 */
import { createContext, useContext, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { Preset } from '../../engine/presets';
import type { GenomicsApi } from '../../genomics/useGenomics';
import type { SavedFamily } from '../../utils/families';
import type { FamilyTab } from '../../utils/tabs';
import type { ThemePreference } from '../../utils/themePreference';
import type { Workspace } from '../../components/WorkspaceNav';
import type { PaletteCommand } from '../../components/CommandPalette';
import type { Redaction } from '../../repro/export';
import type { Notice } from '../notice';
import type { PendingAction } from '../useShellUi';
import type { SaveTabResult } from '../useLibraryActions';
import type { WorkspaceRestorePrompt } from '../useWorkspaceBackup';
import type { BackupProgress } from '../../genomics/backup';

export interface ShellUiContextValue {
  workspace: Workspace;
  setWorkspace: (workspace: Workspace) => void;
  visitedWorkspaces: Set<Workspace>;
  tabs: FamilyTab[];
  tabsRef: { current: FamilyTab[] };
  setTabs: (next: FamilyTab[]) => void;
  selectTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  newTab: (state: ReturnType<typeof import('../../utils/tabs').emptyChartState>, title: string) => unknown;
  openPreset: (preset: Preset) => void;
  families: SavedFamily[];
  familyUnreadable: boolean;
  unreadableStoreText: string | null;
  resetUnreadableStores: () => void;
  storageNotice: 'hidden' | 'shown' | 'dismissed';
  setStorageNotice: Dispatch<SetStateAction<'hidden' | 'shown' | 'dismissed'>>;
  tabsUnreadable: boolean;
  openSavedFamily: (family: SavedFamily) => void;
  renameRestoreFamilyId: { current: string | null };
  setRenameTarget: Dispatch<SetStateAction<SavedFamily | null>>;
  setRenameName: Dispatch<SetStateAction<string>>;
  setRenameError: Dispatch<SetStateAction<string>>;
  renameName: string;
  renameError: string;
  renameTarget: SavedFamily | null;
  deleteFamily: (family: SavedFamily) => boolean;
  togglePin: (family: SavedFamily) => void;
  renameFamily: (family: SavedFamily, name: string) => boolean;
  saveTabAsFamily: (tab: FamilyTab) => SaveTabResult;
  savePromptError: string | null;
  setSavePromptError: Dispatch<SetStateAction<string | null>>;
  pendingAction: PendingAction | null;
  setPendingAction: Dispatch<SetStateAction<PendingAction | null>>;
  notice: Notice | null;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
  paletteOpen: boolean;
  setPaletteOpen: Dispatch<SetStateAction<boolean>>;
  paletteCommands: PaletteCommand[];
  shortcutsOpen: boolean;
  setShortcutsOpen: Dispatch<SetStateAction<boolean>>;
  quickAddOpen: boolean;
  setQuickAddOpen: Dispatch<SetStateAction<boolean>>;
  importOpen: boolean;
  setImportOpen: Dispatch<SetStateAction<boolean>>;
  restorePrompt: WorkspaceRestorePrompt | null;
  restoreBusy: boolean;
  restoreProgress: BackupProgress | null;
  restoreError: string | null;
  cancelRestore: () => void;
  confirmRestore: () => void;
  theme: ThemePreference;
  changeTheme: (theme: ThemePreference) => void;
  genomics: GenomicsApi;
  exportOpen: boolean;
  setExportOpen: Dispatch<SetStateAction<boolean>>;
  exportTriggerRef: RefObject<HTMLButtonElement | null>;
  exportMenuRef: RefObject<HTMLDivElement | null>;
  onOpenFile: () => void;
  fileRef: RefObject<HTMLInputElement | null>;
  onImport: (file: File | undefined) => Promise<void>;
  runExport: (action: () => void) => void;
  exportSvgFile: () => void;
  exportPngFile: () => Promise<void>;
  exportJson: () => void;
  exportMethods: () => void;
  exportRepro: (redaction: Redaction) => void;
  exportPedFile: () => void;
  shareLink: () => Promise<void>;
  backupBusy: boolean;
  backupFileRef: RefObject<HTMLInputElement | null>;
  onBackupWorkspace: () => void;
  onRestoreBackup: () => void;
  onRestoreFile: (file: File | undefined) => void;
}

export const ShellUiContext = createContext<ShellUiContextValue | null>(null);

export function useShellUiContext(): ShellUiContextValue {
  const value = useContext(ShellUiContext);
  if (!value) throw new Error('useShellUiContext must be used inside ShellUiContext.Provider.');
  return value;
}
