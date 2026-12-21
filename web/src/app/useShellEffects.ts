import { useEffect, type Dispatch, type SetStateAction } from 'react';
import { partnerIds } from '../engine/relationships';
import { noticeLifetime } from '../utils/notice';
import { syncThemeColor } from '../theme';
import { applyTheme, type ThemePreference } from '../utils/themePreference';
import { useMenuKeyboard } from '../utils/menuKeys';
import type { Person } from '../types/genetics';
import type { Notice } from './notice';

interface Options {
  notice: Notice | null;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
  dirty: boolean;
  persons: Person[];
  couples: string[];
  selectedId: string | null;
  linkSource: string | null;
  setLinkSource: (value: string | null) => void;
  linkTarget: { a: string; b: string } | null;
  setLinkTarget: (value: { a: string; b: string } | null) => void;
  targetPartnerId: string | null;
  setTargetPartnerId: (value: string | null) => void;
  exportOpen: boolean;
  setExportOpen: Dispatch<SetStateAction<boolean>>;
  exportMenuRef: { current: HTMLDivElement | null };
  exportTriggerRef: { current: HTMLButtonElement | null };
  theme: ThemePreference;
  setTheme: (value: ThemePreference) => void;
}

/**
 * The shell's small effects: toast lifetime, the unload warning, pruning
 * chart-local ids that outlived their people, the export menu's close, and the
 * theme.
 */
export function useShellEffects({
  notice,
  setNotice,
  dirty,
  persons,
  couples,
  selectedId,
  linkSource,
  setLinkSource,
  linkTarget,
  setLinkTarget,
  targetPartnerId,
  setTargetPartnerId,
  exportOpen,
  setExportOpen,
  exportMenuRef,
  exportTriggerRef,
  theme,
  setTheme,
}: Options) {
  useEffect(() => {
    // An error is not transient: it waits for the user to dismiss it. Only a
    // confirmation times out.
    if (!notice) return;
    const lifetime = noticeLifetime(notice.kind);
    if (lifetime === null) return;
    const timer = window.setTimeout(() => setNotice(null), lifetime);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Warn before leaving with unsaved edits. The open tabs are kept in this
  // browser, but a tab that was never saved would be lost on a reload.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  useEffect(() => {
    setTargetPartnerId(null);
  }, [selectedId]);

  // Chart-local ids kept outside history can outlive the people they name:
  // undo, redo or a preset load replaces the cast without touching them. Drop
  // the ones that vanished, or a link dialog would lock the page with nothing
  // to show, and the partner select would hold a person who no longer exists.
  useEffect(() => {
    const ids = new Set(persons.map((p) => p.id));
    if (linkSource && !ids.has(linkSource)) setLinkSource(null);
    if (linkTarget && (!ids.has(linkTarget.a) || !ids.has(linkTarget.b))) setLinkTarget(null);
    if (
      targetPartnerId &&
      selectedId &&
      !partnerIds(persons, couples, selectedId).includes(targetPartnerId)
    ) {
      setTargetPartnerId(null);
    }
  }, [persons, couples, selectedId, linkSource, linkTarget, targetPartnerId]);

  // Arrow keys, Home/End, Escape and Tab come from the shared menu hook; this
  // effect only keeps the click-outside close.
  useMenuKeyboard({
    open: exportOpen,
    onClose: () => setExportOpen(false),
    menuRef: exportMenuRef,
    triggerRef: exportTriggerRef,
  });

  useEffect(() => {
    if (!exportOpen) return;
    const close = () => setExportOpen(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [exportOpen]);

  // The SVG is painted from JS, so it re-reads the tokens when the scheme
  // changes; the browser chrome's colour follows the paper in use.
  useEffect(() => {
    syncThemeColor();
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => syncThemeColor();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, [theme]);

  const changeTheme = (next: ThemePreference) => {
    applyTheme(next);
    setTheme(next);
    syncThemeColor();
  };
  return { changeTheme };
}
