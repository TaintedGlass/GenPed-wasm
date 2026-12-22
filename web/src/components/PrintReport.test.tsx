// @vitest-environment jsdom
/**
 * The paper report: title/meta, model table, selected-person and offspring
 * risk, methods paragraph, and the clean SVG captured just before printing.
 */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import type { RefObject } from 'react';
import { PrintReport } from './PrintReport';
import { analyzePedigree } from '../engine/genetics';
import { PRESETS } from '../engine/presets';
import { at } from '../utils/at';
import { APP_VERSION } from '../repro/export';
import type { PedigreeInput } from '../types/genetics';

const preset = at(PRESETS, 0);

function fixtureReport() {
  const input: PedigreeInput = {
    schema_version: 1,
    persons: preset.persons,
    config: preset.config,
    target_individual_id: 'p1',
    target_partner_id: 'p2',
  };
  return analyzePedigree(input);
}

describe('PrintReport', () => {
  it('renders the report table, selected-person risk and methods on paper only', () => {
    const report = fixtureReport();
    const selected = preset.persons.find((person) => person.id === 'p1') ?? null;
    const svgRef: RefObject<SVGSVGElement | null> = { current: null };
    const { container } = render(
      <PrintReport
        title="Cousin loop case"
        report={report}
        persons={preset.persons}
        selected={selected}
        config={preset.config}
        dataset={null}
        evidence={{ evidence: [], dosages: [], records: [] }}
        svgRef={svgRef}
        now={new Date('2026-12-22T12:00:00Z')}
      />,
    );

    expect(container.textContent).toContain('Cousin loop case');
    expect(container.textContent).toContain(`GenPed ${APP_VERSION}`);
    expect(container.textContent).toContain('Inheritance model screen');
    expect(container.textContent).toContain('Autosomal dominant');
    expect(container.textContent).toContain('log10 BF');
    expect(container.textContent).toContain('Selected individual');
    const person = container.querySelector('.print-person');
    expect(person?.textContent).toContain('I-1');
    expect(person?.textContent).toContain('Male');
    expect(person?.textContent).toContain('Unaffected');
    expect(container.textContent).toContain('Offspring risk');
    expect(container.textContent).toContain('Methods & parameters');
    expect(container.textContent).toContain('Inheritance screening was run in GenPed');
  });

  it('captures the unzoomed chart into the report before printing', () => {
    const report = fixtureReport();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '10 20 50 40');
    svg.setAttribute('data-chart-box', '0 0 400 300');
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    svg.appendChild(node);
    document.body.appendChild(svg);
    const svgRef: RefObject<SVGSVGElement | null> = { current: svg };

    const { container } = render(
      <PrintReport
        title="Captured chart"
        report={report}
        persons={preset.persons}
        selected={null}
        config={preset.config}
        dataset={null}
        evidence={{ evidence: [], dosages: [], records: [] }}
        svgRef={svgRef}
      />,
    );

    window.dispatchEvent(new Event('beforeprint'));
    const host = container.querySelector('.print-pedigree');
    expect(host?.innerHTML).toContain('<svg');
    expect(host?.innerHTML).toContain('viewBox="0 0 400 300"');
    svg.remove();
  });
});
