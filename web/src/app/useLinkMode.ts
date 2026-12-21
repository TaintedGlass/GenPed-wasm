import type { Dispatch, SetStateAction } from 'react';
import { partnerSexConflict } from '../engine/relationships';
import type { Person } from '../types/genetics';
import type { Notice } from './notice';
import type { TabPatch } from './useChartEdits';

interface Options {
  activeTabId: string | null;
  persons: Person[];
  linking: boolean;
  setLinking: (value: boolean) => void;
  linkSource: string | null;
  setLinkSource: (value: string | null) => void;
  setLinkTarget: (value: { a: string; b: string } | null) => void;
  patchTab: (tabId: string, patch: TabPatch) => void;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
}

/**
 * The two-step "link people" mode: pick a first person, then a second, and
 * choose how they are related.
 */
export function useLinkMode({
  activeTabId,
  persons,
  linking,
  setLinking,
  linkSource,
  setLinkSource,
  setLinkTarget,
  patchTab,
  setNotice,
}: Options) {
  // --- Linking mode ---------------------------------------------------------
  const cancelLink = () => {
    setLinking(false);
    setLinkSource(null);
    setLinkTarget(null);
  };

  const toggleLinkMode = () => {
    if (linking) {
      cancelLink();
      return;
    }
    setLinking(true);
    setLinkSource(null);
    setLinkTarget(null);
    setNotice({
      text: 'Link mode: click the first person, then the second, and choose how they are related.',
      kind: 'ok',
    });
  };

  const handleCanvasSelect = (id: string | null) => {
    if (!activeTabId) return;
    if (!id) {
      patchTab(activeTabId, { selectedId: null });
      return;
    }
    if (!linking) {
      patchTab(activeTabId, { selectedId: id });
      return;
    }
    if (!linkSource) {
      setLinkSource(id);
      patchTab(activeTabId, { selectedId: id });
      const person = persons.find((p) => p.id === id);
      setNotice({
        text: `${person?.label ?? 'Person'} selected. Click a second person, or add a child of one parent.`,
        kind: 'ok',
      });
      return;
    }
    if (linkSource === id) {
      setNotice({ text: 'Choose a different second person.', kind: 'error' });
      return;
    }
    const source = persons.find((p) => p.id === linkSource);
    const target = persons.find((p) => p.id === id);
    if (source && target) {
      const conflict = partnerSexConflict(source, target);
      if (conflict) {
        setNotice({ text: conflict, kind: 'error' });
        return;
      }
    }
    patchTab(activeTabId, { selectedId: id });
    setLinkTarget({ a: linkSource, b: id });
  };
  return { cancelLink, toggleLinkMode, handleCanvasSelect };
}
