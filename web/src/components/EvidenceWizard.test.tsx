// @vitest-environment jsdom
/**
 * The evidence wizard's haplotype gate.
 *
 * `HAPLOTYPE_MODE_ADVANCED` is off, so even a multi-marker selection must not
 * offer the haplotype toggle; the wizard explains why instead.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { GenomicsApi } from '../genomics/useGenomics';
import { HAPLOTYPE_MODE_ADVANCED } from './advancedFlags';
import { EvidenceWizard } from './EvidenceWizard';

/** Only the fields the wizard reads on the mapping step. */
function mappingApi(): GenomicsApi {
  return {
    scope: 'chart-test',
    store: {
      markersByIds: vi.fn(async () => new Map()),
    },
  } as unknown as GenomicsApi;
}

describe('EvidenceWizard haplotype gate', () => {
  it.skipIf(HAPLOTYPE_MODE_ADVANCED)(
    'offers no haplotype toggle for a multi-marker selection while the flag is off',
    async () => {
      render(
        <EvidenceWizard
          api={mappingApi()}
          persons={[]}
          evidence={[]}
          open
          initialStep="mapping"
          initialMarkers={['rs1', 'rs2']}
          onClose={vi.fn()}
          onApply={vi.fn()}
        />,
      );

      expect(await screen.findByText(/Haplotype grouping is not offered yet/)).toBeDefined();
      expect(screen.queryByRole('checkbox', { name: /Read as one haplotype/ })).toBeNull();
      expect(screen.queryByText('Advanced')).toBeNull();
    },
  );
});
