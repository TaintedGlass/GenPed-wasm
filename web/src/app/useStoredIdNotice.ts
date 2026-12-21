import { useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from 'react';
import { ambiguousPersonIds } from '../engine/relationships';
import type { FamilyTab } from '../utils/tabs';
import type { SavedFamily } from '../utils/families';
import type { Notice } from './notice';

interface Options {
  families: SavedFamily[];
  tabs: FamilyTab[];
  setNotice: Dispatch<SetStateAction<Notice | null>>;
}

/**
 * The one-time notice for stored charts whose person ids cannot form an
 * unambiguous couple key (written by an older build; imports refuse them now).
 */
export function useStoredIdNotice({ families, tabs, setNotice }: Options) {
  /**
   * Stored charts whose person ids cannot form an unambiguous couple key.
   *
   * Import refuses such ids now, but a library written by an older build can
   * still hold them. The charts stay usable; their partner links may just be
   * wrong, which is what the one-time notice says.
   */
  const ambiguousStoredIds = useMemo(() => {
    const bad = new Set<string>();
    for (const family of families) {
      for (const id of ambiguousPersonIds(family.persons)) bad.add(id);
    }
    for (const tab of tabs) {
      for (const id of ambiguousPersonIds(tab.persons)) bad.add(id);
    }
    return [...bad].sort();
  }, [families, tabs]);
  const warnedStoredIds = useRef(new Set<string>());
  useEffect(() => {
    const fresh = ambiguousStoredIds.filter((id) => !warnedStoredIds.current.has(id));
    if (!fresh.length) return;
    for (const id of fresh) warnedStoredIds.current.add(id);
    setNotice({
      text: `Stored chart ids ${fresh
        .slice(0, 3)
        .map((id) => `“${id}”`)
        .join(', ')}${
        fresh.length > 3 ? ` and ${fresh.length - 3} more` : ''
      } contain “|”, whitespace or the id “0”, so partner links for them may be wrong. Re-import the chart with simple ids.`,
      kind: 'error',
    });
  }, [ambiguousStoredIds]);
}
