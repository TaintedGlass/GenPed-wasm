import type { Dispatch, SetStateAction } from 'react';
import { ancestorsOf, computeGenerations } from '../engine/layout';
import {
  conflictingPartner,
  coupleFromKey,
  coupleKey,
  partnerIds,
  partnerSexConflict,
} from '../engine/relationships';
import type { Person, TwinZygosity } from '../types/genetics';
import { emptyChartState, type FamilyTab } from '../utils/tabs';
import { nextLabel, personPatchChanges, relabelToGeneration, uniqueId } from './people';
import type { Notice } from './notice';
import type { TabPatch } from './useChartEdits';

interface Options {
  activeTab: FamilyTab | null;
  activeTabId: string | null;
  persons: Person[];
  couples: string[];
  overrides: Record<string, { x: number; y: number }>;
  selectedId: string | null;
  selected: Person | null;
  tabsRef: { current: FamilyTab[] };
  commitChart: (patch: TabPatch, options?: { key?: string }) => void;
  newTab: (state: ReturnType<typeof emptyChartState>, title: string, presetId?: string | null) => unknown;
  setLinking: (value: boolean) => void;
  setLinkSource: (value: string | null) => void;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
}

/**
 * Chart edits: people, partners, children, twins, and the validations that
 * refuse an edit instead of writing an impossible chart.
 */
export function usePedigreeEdits({
  activeTab,
  activeTabId,
  persons,
  couples,
  overrides,
  selectedId,
  selected,
  tabsRef,
  commitChart,
  newTab,
  setLinking,
  setLinkSource,
  setNotice,
}: Options) {
  // --- Editing --------------------------------------------------------------
  /**
   * Apply an edit, or refuse it and say why.
   *
   * The refusal is returned rather than toasted: the Inspector prints it under
   * the control that caused it, where it stays until the edit is corrected.
   */
  const updatePerson = (id: string, patch: Partial<Person>, key?: string): string | null => {
    // A patch that changes nothing is not an edit: re-clicking the active sex
    // or phenotype segment pushed an identical snapshot, so Ctrl+Z did
    // nothing. Checked before the validations, which could otherwise refuse
    // the state the person already has.
    // From the ref, not this render: a late commit must not judge against a
    // chart an earlier commit already changed (the rule commitChart follows).
    const current = tabsRef.current
      .find((tab) => tab.id === activeTabId)
      ?.persons.find((person) => person.id === id);
    if (current && !personPatchChanges(current, patch)) return null;
    const parentPatch = [patch.mother_id, patch.father_id].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    for (const parentId of parentPatch) {
      if (parentId === id) {
        return 'A person cannot be their own parent.';
      }
      if (ancestorsOf(persons, parentId).has(id)) {
        return 'That parent link would create a cycle. Choose someone outside this person’s descendants.';
      }
    }
    if (patch.sex) {
      const conflict = conflictingPartner(persons, couples, id, patch.sex);
      if (conflict) {
        const same = patch.sex === 'Male' ? 'two men' : 'two women';
        return `${conflict.label} is already a partner of this person, and ${same} cannot reproduce. Unlink them first, or choose a different sex.`;
      }
      const childrenOf = persons.filter((c) => c.mother_id === id || c.father_id === id);
      const asMother = childrenOf.some((c) => c.mother_id === id);
      const asFather = childrenOf.some((c) => c.father_id === id);
      if (patch.sex === 'Male' && asMother) {
        return `This person is the mother of ${childrenOf.length === 1 ? 'a child' : 'children'}, so they cannot be recorded as male. Change the parent role first.`;
      }
      if (patch.sex === 'Female' && asFather) {
        return `This person is the father of ${childrenOf.length === 1 ? 'a child' : 'children'}, so they cannot be recorded as female. Change the parent role first.`;
      }
    }
    const patched = persons.map((p) => (p.id === id ? { ...p, ...patch } : p));
    const nextPersons =
      'mother_id' in patch || 'father_id' in patch
        ? relabelToGeneration(patched, id)
        : patched;
    commitChart({ persons: nextPersons }, key ? { key } : {});
    return null;
  };

  const addPerson = () => {
    setLinking(false);
    setLinkSource(null);
    const id = uniqueId(persons);
    const label = nextLabel(persons, 0);
    const person: Person = {
      id,
      label,
      sex: 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
      generation: 0,
    };
    if (!activeTab) {
      // The last tab can be closed. Adding a person then has to open a fresh
      // chart instead of committing into nowhere.
      newTab({ ...emptyChartState(), persons: [person], selectedId: id }, 'Untitled chart');
    } else {
      commitChart({ persons: [...persons, person], selectedId: id });
    }
    setNotice({
      text: `${label} added. Set parents, or use “Link people” to connect an existing partner.`,
      kind: 'ok',
    });
  };

  const addPartner = () => {
    if (!selected) return;
    setLinking(false);
    setLinkSource(null);
    const generations = computeGenerations(persons);
    // The stored generation is written at creation and goes stale when a
    // parent link moves the person to another row; `computeGenerations`
    // already treats it as a floor, so its answer is the row layout uses.
    const generation = generations.get(selected.id) ?? selected.generation ?? 0;
    const id = uniqueId(persons);
    const partner: Person = {
      id,
      label: nextLabel(persons, generation),
      sex: selected.sex === 'Male' ? 'Female' : selected.sex === 'Female' ? 'Male' : 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
      generation,
    };
    const key = coupleKey(selected.id, id);
    commitChart({
      persons: [...persons, partner],
      couples: couples.includes(key) ? couples : [...couples, key],
      selectedId: id,
    });
  };

  const addChild = () => {
    if (!selected) return;
    const partnerId = partnerIds(persons, couples, selected.id)[0];
    const partner = partnerId ? persons.find((p) => p.id === partnerId) : undefined;
    const generations = computeGenerations(persons);
    const generation =
      Math.max(
        generations.get(selected.id) ?? selected.generation ?? 0,
        generations.get(partner?.id ?? '') ?? partner?.generation ?? 0,
      ) + 1;

    // Roles must be distinct even when a sex is unknown: a child cannot have
    // the same person as both parents.
    const knownMother =
      selected.sex === 'Female' ? selected : partner?.sex === 'Female' ? partner : null;
    const knownFather =
      selected.sex === 'Male' ? selected : partner?.sex === 'Male' ? partner : null;
    let motherId = knownMother?.id ?? null;
    let fatherId = knownFather?.id ?? null;
    if (motherId && !fatherId) {
      fatherId = partner ? (motherId === selected.id ? partner.id : selected.id) : null;
    } else if (!motherId && fatherId) {
      motherId = partner ? (fatherId === selected.id ? partner.id : selected.id) : null;
    } else if (!motherId && !fatherId) {
      motherId = selected.id;
      fatherId = partner?.id ?? null;
    }

    const child: Person = {
      id: uniqueId(persons),
      label: nextLabel(persons, generation),
      sex: 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: motherId,
      father_id: fatherId,
      generation,
    };
    commitChart({ persons: [...persons, child], selectedId: child.id });
    setNotice({
      text: partner
        ? `${child.label} added with ${partner.label} as the other parent.`
        : `${child.label} added with one known parent. Add a partner to complete the couple.`,
      kind: 'ok',
    });
  };

  const deletePerson = (id: string) => {
    setLinking(false);
    setLinkSource(null);
    const nextOverrides = { ...overrides };
    delete nextOverrides[id];
    const twinLeft = persons.some((p) => p.twin?.id === id);
    commitChart({
      persons: persons
        .filter((p) => p.id !== id)
        .map((p) => ({
          ...p,
          mother_id: p.mother_id === id ? null : p.mother_id,
          father_id: p.father_id === id ? null : p.father_id,
          // A twin pair is symmetric: removing one member clears the other's
          // half of the link instead of leaving a dangling id behind.
          ...(p.twin?.id === id ? { twin: undefined } : {}),
        })),
      couples: couples.filter((key) => {
        // An ambiguous key cannot be read back; keep it rather than delete a
        // link the user did not choose.
        const pair = coupleFromKey(key);
        return pair ? !pair.includes(id) : true;
      }),
      overrides: nextOverrides,
      selectedId: selectedId === id ? null : selectedId,
    });
    setNotice({
      text: twinLeft
        ? 'Person removed and the surviving twin link cleared. Undo with Ctrl+Z.'
        : 'Person removed. Undo with Ctrl+Z.',
      kind: 'ok',
    });
  };

  const linkPartner = (a: string, b: string) => {
    if (a === b) return;
    const personA = persons.find((p) => p.id === a);
    const personB = persons.find((p) => p.id === b);
    if (personA && personB) {
      const conflict = partnerSexConflict(personA, personB);
      if (conflict) {
        setNotice({ text: conflict, kind: 'error' });
        return;
      }
    }
    const key = coupleKey(a, b);
    if (!couples.includes(key)) commitChart({ couples: [...couples, key] });
    if (personA && personB) {
      setNotice({
        text: `${personA.label} and ${personB.label} linked as partners.`,
        kind: 'ok',
      });
    }
  };

  const unlinkPartner = (a: string, b: string) => {
    const key = coupleKey(a, b);
    commitChart({ couples: couples.filter((item) => item !== key) });
    setNotice({ text: 'Partner link removed.', kind: 'ok' });
  };

  /**
   * Record a twin link on both people in one edit.
   *
   * Both sides are written together because a one-sided link is not a twin
   * pair: the validator would ignore it. The same call updates the zygosity of
   * an existing pair, so the inspector has one path for link and change.
   */
  const linkTwin = (a: string, b: string, zygosity: TwinZygosity) => {
    if (a === b) return;
    commitChart({
      persons: persons.map((p) =>
        p.id === a || p.id === b
          ? { ...p, twin: { id: p.id === a ? b : a, zygosity } }
          : p,
      ),
    });
    const twinA = persons.find((p) => p.id === a);
    const twinB = persons.find((p) => p.id === b);
    setNotice({
      text: `${twinA?.label ?? a} and ${twinB?.label ?? b} linked as ${zygosity} twins.`,
      kind: 'ok',
    });
  };

  const unlinkTwin = (a: string, b: string) => {
    commitChart({
      persons: persons.map((p) =>
        p.id === a || p.id === b ? { ...p, twin: undefined } : p,
      ),
    });
    setNotice({ text: 'Twin link removed.', kind: 'ok' });
  };

  /** Add a child whose two parents are both already on the chart. */
  const addChildOfCouple = (a: string, b: string) => {
    const personA = persons.find((p) => p.id === a);
    const personB = persons.find((p) => p.id === b);
    if (!personA || !personB) return;
    const conflict = partnerSexConflict(personA, personB);
    if (conflict) {
      setNotice({ text: conflict, kind: 'error' });
      return;
    }
    const generations = computeGenerations(persons);
    const generation =
      Math.max(
        generations.get(a) ?? 0,
        generations.get(b) ?? 0,
      ) + 1;
    // Roles must be distinct even when a sex is unknown: a child cannot have
    // the same person as both parents.
    const knownMother =
      personA.sex === 'Female' ? personA : personB.sex === 'Female' ? personB : null;
    const knownFather =
      personA.sex === 'Male' ? personA : personB.sex === 'Male' ? personB : null;
    let motherId = knownMother?.id ?? null;
    let fatherId = knownFather?.id ?? null;
    if (motherId && !fatherId) {
      fatherId = motherId === a ? b : a;
    } else if (!motherId && fatherId) {
      motherId = fatherId === a ? b : a;
    } else if (!motherId && !fatherId) {
      motherId = a;
      fatherId = b;
    }
    const child: Person = {
      id: uniqueId(persons),
      label: nextLabel(persons, generation),
      sex: 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: motherId,
      father_id: fatherId,
      generation,
    };
    const key = coupleKey(a, b);
    commitChart({
      persons: [...persons, child],
      couples: couples.includes(key) ? couples : [...couples, key],
      selectedId: child.id,
    });
    setNotice({
      text: `${child.label} added as the child of ${personA.label} and ${personB.label}.`,
      kind: 'ok',
    });
  };

  /** Add a child of one person; the second parent is left unknown. */
  const addChildOfSingleParent = (parentId: string) => {
    const parent = persons.find((p) => p.id === parentId);
    if (!parent) return;
    const generations = computeGenerations(persons);
    const generation = (generations.get(parentId) ?? 0) + 1;
    const child: Person = {
      id: uniqueId(persons),
      label: nextLabel(persons, generation),
      sex: 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: parent.sex === 'Female' ? parent.id : null,
      father_id: parent.sex === 'Male' ? parent.id : null,
      generation,
    };
    // Unknown sex may take either role; label the child as having one known
    // parent either way.
    if (!child.mother_id && !child.father_id) child.mother_id = parent.id;
    commitChart({ persons: [...persons, child], selectedId: child.id });
    setNotice({
      text: `${child.label} added with ${parent.label} as the only known parent.`,
      kind: 'ok',
    });
  };
  return {
    updatePerson,
    addPerson,
    addPartner,
    addChild,
    deletePerson,
    linkPartner,
    unlinkPartner,
    linkTwin,
    unlinkTwin,
    addChildOfCouple,
    addChildOfSingleParent,
  };
}
