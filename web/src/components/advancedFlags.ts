/**
 * Compile-time switches for features that exist in the code but are not
 * offered in the ordinary UI.
 *
 * These are deliberately constants, not settings: a flag is flipped in a
 * build, reviewed with the code around it, and has no persistence of its own.
 */

/**
 * Offer haplotype grouping in the evidence wizard.
 *
 * Off because the importer canonicalises a genotype by sorting its alleles
 * (`canonicalGenotype` in `genomics/import.ts`), so the store keeps no phase
 * order across markers: the merged group can only be an allele-burden
 * summary, not the two oriented haplotypes the toggle's wording suggests. The
 * engine in `genomics/haplotypeEvidence.ts` is kept, and still reads saved
 * `DeclaredMarker.haplotype` declarations, so existing declarations remain
 * valid; only the wizard entry point is hidden.
 *
 * UI acceptance is covered by component tests (`EvidenceWizard.test.tsx`,
 * rendered with `@testing-library/react` under jsdom): with the flag off, the
 * wizard offers no haplotype toggle even when several markers are selected.
 * An existing saved group still lists, solves and can be removed on the
 * Inheritance screen.
 */
export const HAPLOTYPE_MODE_ADVANCED = false;

/**
 * Whether the wizard may offer haplotype grouping for a selection.
 *
 * A group needs at least two markers; the flag gates the whole Advanced block.
 * The flag is a parameter with the compile-time value as its default so the
 * count rule can be tested both ways without rebuilding.
 */
export function offersHaplotypeGrouping(
  markerCount: number,
  advanced = HAPLOTYPE_MODE_ADVANCED,
): boolean {
  return advanced && markerCount >= 2;
}
