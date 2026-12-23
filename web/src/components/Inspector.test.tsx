// @vitest-environment jsdom
/**
 * The analysis inspector's section and scroll behavior: the default section,
 * keeping the active section when selection changes from outside, and the
 * rail's own selection controls.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { ComponentProps } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Inspector } from './Inspector';
import {
  DEFAULT_CONFIG,
  type AnalysisReport,
  type InheritanceMode,
  type ModeReport,
  type Person,
} from '../types/genetics';

type InspectorProps = ComponentProps<typeof Inspector>;

const MODES: InheritanceMode[] = [
  'AutosomalDominant',
  'AutosomalRecessive',
  'XLinkedDominant',
  'XLinkedRecessive',
  'YLinked',
  'Mitochondrial',
];

function makePerson(id: string, label: string, sex: Person['sex']): Person {
  return {
    id,
    label,
    sex,
    affected: null,
    obligate_carrier: false,
    deceased: false,
  };
}

const ALICE = makePerson('alice', 'Alice', 'Female');
const BOB = makePerson('bob', 'Bob', 'Male');
const PERSONS = [ALICE, BOB];

function makeReport(persons: Person[]): AnalysisReport {
  const genotype = {
    genotype: 'theirs',
    label: 'Aa',
    prob: 1,
    atRisk: false,
    carrier: true,
  };
  const modes = MODES.map((mode): ModeReport => ({
    mode,
    tooComplex: false,
    strictFeasible: true,
    currentFeasible: true,
    conflicts: mode === 'AutosomalDominant' ? [BOB.id] : [],
    explanation: `${mode} explanation`,
    validAssignments: 1,
    truncated: false,
    logLikelihood: 0,
    individuals: persons.map((person) => ({
      id: person.id,
      label: person.label,
      posteriors: [genotype],
      carrierRisk: 0.5,
    })),
    target: null,
    couple: null,
  }));
  return {
    schemaVersion: 1,
    warnings: [],
    individuals: persons.map(({ id, label }) => ({ id, label })),
    modelPosterior: MODES.map((mode) => ({ mode, weight: 1 / MODES.length })),
    targetModelPosterior: persons.map((person) => ({
      id: person.id,
      label: person.label,
      informative: false,
      posterior: MODES.map((mode) => ({ mode, weight: 1 / MODES.length })),
    })),
    modes,
  };
}

const REPORT = makeReport(PERSONS);

function makeProps(overrides: Partial<InspectorProps> = {}): InspectorProps {
  return {
    selected: ALICE,
    persons: PERSONS,
    couples: [],
    report: REPORT,
    reportMatchesSelection: false,
    reportStale: false,
    focusedMode: 'AutosomalDominant',
    config: DEFAULT_CONFIG,
    targetPartnerId: null,
    onTargetPartnerChange: vi.fn(),
    onFocusMode: vi.fn(),
    onConfigChange: vi.fn(),
    onResetConfig: vi.fn(),
    onSelect: vi.fn(),
    onUpdate: vi.fn(() => null),
    onDelete: vi.fn(),
    onAddPartner: vi.fn(),
    onAddChild: vi.fn(),
    onLinkPartner: vi.fn(),
    onUnlinkPartner: vi.fn(),
    onLinkTwin: vi.fn(),
    onUnlinkTwin: vi.fn(),
    ...overrides,
  };
}

function sectionTab(name: 'Person' | 'Models' | 'Genotypes' | 'Settings') {
  const tabs = screen.getByRole('group', { name: 'Inspector sections' });
  return within(tabs).getByRole('button', { name });
}

function isPressed(name: 'Person' | 'Models' | 'Genotypes' | 'Settings') {
  return sectionTab(name).getAttribute('aria-pressed');
}

let scrollTo: ReturnType<typeof vi.fn>;
let originalScrollTo: PropertyDescriptor | undefined;

beforeEach(() => {
  originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
  scrollTo = vi.fn();
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    writable: true,
    value: scrollTo,
  });
});

afterEach(() => {
  if (originalScrollTo) {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo);
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
  }
});

describe('Inspector section context', () => {
  it('opens on the Person section by default', () => {
    render(<Inspector {...makeProps()} />);

    expect(isPressed('Person')).toBe('true');
    expect(isPressed('Models')).toBe('false');
    expect(isPressed('Genotypes')).toBe('false');
    expect(isPressed('Settings')).toBe('false');
    expect(screen.getByRole('heading', { name: 'Selected person' })).toBeDefined();
  });

  it('keeps Models pressed and visible when selection changes from outside, without scrolling', async () => {
    const user = userEvent.setup();
    const props = makeProps();
    const { rerender } = render(<Inspector {...props} />);

    await user.click(sectionTab('Models'));
    expect(isPressed('Models')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Model screen' })).toBeDefined();
    scrollTo.mockClear();

    rerender(<Inspector {...props} selected={BOB} />);

    expect(isPressed('Models')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Model screen' })).toBeDefined();
    expect(screen.getByText('Bob · 6 models')).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Selected person' })).toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('keeps Genotypes pressed and visible when selection changes from outside, without scrolling', async () => {
    const user = userEvent.setup();
    const props = makeProps();
    const { rerender } = render(<Inspector {...props} />);

    await user.click(sectionTab('Genotypes'));
    expect(isPressed('Genotypes')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Genotype probabilities' })).toBeDefined();
    scrollTo.mockClear();

    rerender(<Inspector {...props} selected={BOB} />);

    expect(isPressed('Genotypes')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Genotype probabilities' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Bob' }).getAttribute('aria-current')).toBe('true');
    expect(screen.queryByRole('heading', { name: 'Selected person' })).toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('keeps Settings active when selection changes from outside, without scrolling', async () => {
    const user = userEvent.setup();
    const props = makeProps();
    const { rerender } = render(<Inspector {...props} />);

    await user.click(sectionTab('Settings'));
    expect(isPressed('Settings')).toBe('true');
    scrollTo.mockClear();

    rerender(<Inspector {...props} selected={BOB} />);

    expect(isPressed('Settings')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Model settings' })).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Selected person' })).toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('keeps the active section through a cleared selection and the next selection', async () => {
    const user = userEvent.setup();
    const props = makeProps();
    const { rerender } = render(<Inspector {...props} />);

    await user.click(sectionTab('Models'));
    scrollTo.mockClear();

    rerender(<Inspector {...props} selected={null} />);

    expect(isPressed('Models')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Model screen' })).toBeDefined();
    expect(screen.getByText('No person selected')).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Selected person' })).toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();

    rerender(<Inspector {...props} selected={BOB} />);

    expect(isPressed('Models')).toBe('true');
    expect(screen.getByText('Bob · 6 models')).toBeDefined();
    expect(screen.getByText('Selected Bob, male, not recorded')).toBeDefined();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('keeps Models active when selecting a prediction target from the rail', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const props = makeProps({ onSelect });
    const { rerender } = render(<Inspector {...props} />);

    await user.click(sectionTab('Models'));
    scrollTo.mockClear();

    await user.click(screen.getByRole('button', { name: 'Next prediction target' }));
    expect(onSelect).toHaveBeenCalledWith(BOB.id);

    rerender(<Inspector {...props} selected={BOB} />);

    expect(isPressed('Models')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Model screen' })).toBeDefined();
    expect(
      (screen.getByRole('combobox', { name: 'Select prediction target' }) as HTMLSelectElement)
        .value,
    ).toBe(BOB.id);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('keeps Models active when a conflict chip selects another person', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const props = makeProps({ onSelect });
    const { rerender } = render(<Inspector {...props} />);

    await user.click(sectionTab('Models'));
    scrollTo.mockClear();

    await user.click(screen.getByRole('button', { name: 'Bob' }));
    expect(onSelect).toHaveBeenCalledWith(BOB.id);

    rerender(<Inspector {...props} selected={BOB} />);

    expect(isPressed('Models')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Model screen' })).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Selected person' })).toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('keeps Genotypes active when picking a person from its individual list', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const props = makeProps({ onSelect });
    const { rerender } = render(<Inspector {...props} />);

    await user.click(sectionTab('Genotypes'));
    scrollTo.mockClear();

    await user.click(screen.getByRole('button', { name: 'Bob' }));
    expect(onSelect).toHaveBeenCalledWith(BOB.id);

    rerender(<Inspector {...props} selected={BOB} />);

    expect(isPressed('Genotypes')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Genotype probabilities' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Bob' }).getAttribute('aria-current')).toBe('true');
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('scrolls only for a fresh person selection while Person is active', async () => {
    const user = userEvent.setup();
    const props = makeProps();
    const { rerender } = render(<Inspector {...props} />);
    scrollTo.mockClear();

    await user.click(sectionTab('Models'));
    await user.click(sectionTab('Person'));
    expect(scrollTo).not.toHaveBeenCalled();

    rerender(<Inspector {...props} selected={BOB} />);

    expect(isPressed('Person')).toBe('true');
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0 });
  });

  it('keeps the stale note and live selection announcement while in another section', async () => {
    const user = userEvent.setup();
    const props = makeProps({ reportStale: true });
    const { rerender } = render(<Inspector {...props} />);

    await user.click(sectionTab('Models'));

    rerender(<Inspector {...props} selected={BOB} />);

    expect(isPressed('Models')).toBe('true');
    expect(screen.getByText(/The last analysis could not be updated/)).toBeDefined();
    expect(screen.getByText('Selected Bob, male, not recorded')).toBeDefined();
  });
});
