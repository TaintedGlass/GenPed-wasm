import { useState } from 'react';

/**
 * Chart-local identities that live outside the tab: the partner choice and
 * the two-step "link people" mode.
 *
 * They are chart-local because person ids are: carrying one across a tab
 * switch could silently connect an unrelated person who happens to share the
 * id, which is why every tab change resets them.
 */
export function useLinkState() {
  const [targetPartnerId, setTargetPartnerId] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const [linkSource, setLinkSource] = useState<string | null>(null);
  const [linkTarget, setLinkTarget] = useState<{ a: string; b: string } | null>(null);

  /** Drop every chart-local id (a tab switch, a preset load, a merge fallback). */
  const reset = () => {
    setTargetPartnerId(null);
    setLinking(false);
    setLinkSource(null);
    setLinkTarget(null);
  };

  return {
    targetPartnerId,
    setTargetPartnerId,
    linking,
    setLinking,
    linkSource,
    setLinkSource,
    linkTarget,
    setLinkTarget,
    reset,
  };
}
