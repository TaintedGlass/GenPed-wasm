import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Person, TwinZygosity } from '../../types/genetics';
import { mzTwinSexConflictHint } from '../../engine/genetics';
import { restoreFocus } from './common';

interface Options {
  selected: Person | null;
  persons: Person[];
  selectedPartnerIds: Set<string>;
  edit: (patch: Partial<Person>, key?: string) => void;
  onLinkTwin: (a: string, b: string, zygosity: TwinZygosity) => void;
  onUnlinkTwin: (a: string, b: string) => void;
}

/** Everything the twin field reads and every action it can take. */
export interface TwinEditor {
  linkedTwin: Person | undefined;
  twinCandidates: Person[];
  chosenTwin: Person | null;
  effectiveTwinZygosity: TwinZygosity;
  twinZygosityValue: '' | TwinZygosity;
  twinIsPartner: boolean;
  linkedTwinSexConflict: boolean;
  twinError: string;
  twinZygosityRef: RefObject<HTMLSelectElement | null>;
  onZygosityChange: (value: '' | TwinZygosity) => void;
  onCoTwinChange: (id: string) => void;
  onUnlink: () => void;
  linkTwin: () => void;
}

/**
 * Twin editing. A co-twin must be a sibling: same recorded parents, and at
 * least one recorded parent to make "sibling" mean something. Candidates that
 * are already someone else's twin or a partner are still listed, so choosing
 * one can be refused with a specific reason instead of silently missing from
 * the list.
 */
export function useTwinEditor({
  selected,
  persons,
  selectedPartnerIds,
  edit,
  onLinkTwin,
  onUnlinkTwin,
}: Options): TwinEditor {
  const [twinChoice, setTwinChoice] = useState('');
  const [twinDraft, setTwinDraft] = useState<'' | TwinZygosity>('');
  const [twinError, setTwinError] = useState('');
  const twinZygosityRef = useRef<HTMLSelectElement | null>(null);

  useEffect(() => {
    setTwinChoice('');
    setTwinDraft('');
    setTwinError('');
  }, [selected?.id]);

  const sameParents = (a: Person, b: Person): boolean =>
    (a.mother_id ?? null) === (b.mother_id ?? null) &&
    (a.father_id ?? null) === (b.father_id ?? null) &&
    Boolean(a.mother_id || a.father_id);
  const linkedTwin =
    selected?.twin ? persons.find((p) => p.id === selected.twin?.id) : undefined;
  const twinCandidates = selected
    ? persons.filter((p) => p.id !== selected.id && sameParents(selected, p))
    : [];
  const chosenTwin = twinCandidates.find((p) => p.id === twinChoice) ?? null;
  // The solver reads a pair as MZ only when both people record MZ, so the
  // select and the chip share that effective reading instead of each trusting
  // its own side of a half-declared pair.
  const effectiveTwinZygosity: TwinZygosity =
    selected?.twin?.zygosity === 'MZ' && linkedTwin?.twin?.zygosity === 'MZ'
      ? 'MZ'
      : linkedTwin
        ? 'DZ'
        : (selected?.twin?.zygosity ?? 'DZ');
  const twinZygosityValue: '' | TwinZygosity = selected?.twin
    ? effectiveTwinZygosity
    : twinDraft;
  const twinIsPartner =
    selected && linkedTwin ? selectedPartnerIds.has(linkedTwin.id) : false;
  const linkedTwinSexConflict =
    selected && linkedTwin ? mzTwinSexConflictHint(selected, linkedTwin, persons) : false;

  const onZygosityChange = (value: '' | TwinZygosity) => {
    if (!selected) return;
    setTwinError('');
    if (!value) {
      if (selected.twin && linkedTwin) {
        onUnlinkTwin(selected.id, linkedTwin.id);
      } else if (selected.twin) {
        // The co-twin is gone: clear the dangling link.
        edit({ twin: undefined });
      }
      setTwinDraft('');
      return;
    }
    if (selected.twin && linkedTwin) {
      onLinkTwin(selected.id, linkedTwin.id, value);
    } else {
      setTwinDraft(value);
    }
  };

  const onCoTwinChange = (id: string) => {
    setTwinChoice(id);
    setTwinError('');
  };

  const onUnlink = () => {
    if (!selected || !linkedTwin) return;
    onUnlinkTwin(selected.id, linkedTwin.id);
    setTwinError('');
  };

  const linkTwin = () => {
    if (!selected) return;
    const twin = twinCandidates.find((p) => p.id === twinChoice);
    if (!twin) return;
    if (!twinDraft) {
      setTwinError('Choose MZ or DZ before linking a co-twin.');
      return;
    }
    if (twin.twin && twin.twin.id !== selected.id) {
      const other = persons.find((p) => p.id === twin.twin?.id);
      setTwinError(
        `${twin.label} is already the twin of ${other?.label ?? twin.twin.id}. Unlink them first.`,
      );
      return;
    }
    if (selectedPartnerIds.has(twin.id)) {
      setTwinError(
        `${selected.label} and ${twin.label} are partners, so they cannot also be twins. Unlink them as partners first.`,
      );
      return;
    }
    onLinkTwin(selected.id, twin.id, twinDraft);
    setTwinChoice('');
    setTwinDraft('');
    setTwinError('');
    // The Link twin button unmounts with the choice; the zygosity select
    // stays, so hand focus back to it instead of dropping to <body>.
    restoreFocus(twinZygosityRef.current);
  };

  return {
    linkedTwin,
    twinCandidates,
    chosenTwin,
    effectiveTwinZygosity,
    twinZygosityValue,
    twinIsPartner,
    linkedTwinSexConflict,
    twinError,
    twinZygosityRef,
    onZygosityChange,
    onCoTwinChange,
    onUnlink,
    linkTwin,
  };
}
