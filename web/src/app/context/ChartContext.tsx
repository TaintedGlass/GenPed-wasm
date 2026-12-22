/**
 * ChartContext: the active chart's content, selection, view and edit actions.
 *
 * Container shells consume this instead of threading dozens of props through
 * AppShell -> PedigreeWorkspace -> dialogs. Leaf components stay prop-driven
 * and testable in isolation.
 */
import { createContext, useContext, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import type { Point, Rect } from '../../engine/layout';
import type { Preset } from '../../engine/presets';
import type { Person, SolverConfig, TwinZygosity } from '../../types/genetics';
import type { FamilyTab } from '../../utils/tabs';
import type { TabPatch } from '../useChartEdits';

export interface ChartContextValue {
  activeTab: FamilyTab | null;
  activeTabId: string | null;
  persons: Person[];
  couples: string[];
  config: SolverConfig;
  overrides: Record<string, Point>;
  sheet: Rect | null;
  selected: Person | null;
  selectedId: string | null;
  focusedMode: import('../../types/genetics').InheritanceMode;
  dirty: boolean;
  activePreset: Preset | null;
  targetPartnerId: string | null;
  setTargetPartnerId: (value: string | null) => void;
  linkSource: string | null;
  linkTarget: { a: string; b: string } | null;
  linking: boolean;
  canvasHintHidden: boolean;
  setCanvasHintHidden: (value: boolean) => void;
  zoomMode: boolean;
  setZoomMode: Dispatch<SetStateAction<boolean>>;
  storageFailed: boolean;
  titleEditing: boolean;
  titleDraft: string;
  setTitleDraft: (value: string) => void;
  chartNameRef: RefObject<HTMLButtonElement | null>;
  titleInputRef: RefObject<HTMLInputElement | null>;
  titleFocusReturn: MutableRefObject<boolean>;
  svgRef: RefObject<SVGSVGElement | null>;
  commitChart: (patch: TabPatch, options?: { key?: string }) => void;
  newTab: (state: ReturnType<typeof import('../../utils/tabs').emptyChartState>, title: string) => unknown;
  patchTab: (tabId: string, patch: TabPatch) => void;
  updatePerson: (id: string, patch: Partial<Person>, key?: string) => string | null;
  deletePerson: (id: string) => void;
  addPerson: () => void;
  addPartner: () => void;
  addChild: () => void;
  addChildOfCouple: (a: string, b: string) => void;
  addChildOfSingleParent: (parentId: string) => void;
  linkPartner: (a: string, b: string) => void;
  unlinkPartner: (a: string, b: string) => void;
  linkTwin: (a: string, b: string, zygosity: TwinZygosity) => void;
  unlinkTwin: (a: string, b: string) => void;
  beginLinkFrom: (personId: string) => void;
  toggleLinkMode: () => void;
  cancelLink: () => void;
  handleCanvasSelect: (id: string | null) => void;
  beginTitleEdit: () => void;
  cancelTitleEdit: () => void;
  commitTitleEdit: () => void;
  saveActiveTab: () => boolean;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  suppressSheetFit: MutableRefObject<boolean>;
  manuallyGrown: MutableRefObject<Set<string>>;
}

export const ChartContext = createContext<ChartContextValue | null>(null);

export function useChart(): ChartContextValue {
  const value = useContext(ChartContext);
  if (!value) throw new Error('useChart must be used inside ChartContext.Provider.');
  return value;
}
