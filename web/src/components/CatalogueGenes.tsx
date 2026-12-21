/**
 * The curated catalogue, read against the genes this dataset actually has.
 *
 * The catalogue holds four thousand genes. The genes in one family's dataset
 * are the point, so this panel intersects the two and says what the curated
 * sources know about each: the mode of inheritance the diseases carry, the
 * diseases themselves, and how many of the catalogue's markers the dataset
 * already carries calls for.
 */
import { Fragment, useEffect, useState } from 'react';
import {
  INHERITANCE_LABEL,
  loadGeneCatalogue,
  type CuratedGene,
  type GeneCatalogue,
} from '../genomics/catalogue';
import type { InheritanceMode } from '../types/genetics';

interface Props {
  /** Gene symbols present in the loaded dataset. */
  genes: string[];
  /** rsIDs the dataset carries, so the panel can count what it holds. */
  rsids?: string[];
  /** Called when a gene is chosen: the user wants to see that gene's markers. */
  onSelectGene?: (gene: string) => void;
}

/** The order the solver evaluates the models in, so the list reads the same way. */
const MODE_ORDER: InheritanceMode[] = [
  'AutosomalDominant',
  'AutosomalRecessive',
  'XLinkedDominant',
  'XLinkedRecessive',
  'YLinked',
  'Mitochondrial',
];

function orderModes(modes: InheritanceMode[]): InheritanceMode[] {
  return [...modes].sort((a, b) => MODE_ORDER.indexOf(a) - MODE_ORDER.indexOf(b));
}

export function CatalogueGenes({ genes, rsids, onSelectGene }: Props) {
  const [catalogue, setCatalogue] = useState<GeneCatalogue | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadGeneCatalogue()
      .then((loaded) => {
        if (!cancelled) setCatalogue(loaded);
      })
      .catch(() => {
        // A failed chunk load is no catalogue, not an unhandled rejection:
        // the panel stays out and the rest of the workspace works.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!catalogue) return null;

  const present = catalogue.genesInUse(genes);
  if (present.length === 0) {
    return (
      <section className="gx-catalogue-genes" aria-label="Curated catalogue">
        <h3>
          Curated catalogue <span className="gx-muted">— no gene in this dataset is catalogued</span>
        </h3>
        <p className="gx-muted gx-small">
          The catalogue holds genes whose variants are associated with a disease.{' '}
          {genes.length === 0
            ? 'This dataset names no genes, so no gene can be in the catalogue.'
            : `None of this dataset's ${genes.length} gene${genes.length === 1 ? '' : 's'} is in the catalogue.`}{' '}
          That is not a statement about the family.
        </p>
      </section>
    );
  }

  // The catalogue stores bare ClinVar RS numbers, while the dataset's rsIDs
  // keep their "rs" prefix.
  const held = new Set((rsids ?? []).map((rs) => rs.replace(/^rs/i, '')));

  return (
    <details className="gx-catalogue-genes">
      <summary>
        Curated catalogue{' '}
        <span className="gx-muted">
          — {present.length} of {genes.length} gene{genes.length === 1 ? '' : 's'} in this dataset
        </span>
      </summary>
      <p className="gx-muted gx-small">
        Each gene below is one the curated sources link to a disease with a stated mode of
        inheritance. The modes are what the solver weighs, so they are the reason to look at a
        family under one model rather than another. Source data:{' '}
        {catalogue.sources.join(', ')}, curated {catalogue.generated}.
      </p>
      <ul className="gx-catalogue-gene-list">
        {present.map((gene: CuratedGene) => {
          const modes = orderModes(gene.inheritance);
          const inDataset = gene.markers.filter((rs) => held.size === 0 || held.has(rs)).length;
          return (
            <li key={gene.gene} className="gx-catalogue-gene">
              <div className="gx-catalogue-gene-head">
                <strong>{gene.gene}</strong>
                {onSelectGene && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => onSelectGene(gene.gene)}
                  >
                    Show in table
                  </button>
                )}
              </div>
              <p className="gx-catalogue-modes">
                {modes.map((mode, index) => (
                  <Fragment key={mode}>
                    {index > 0 && ', '}
                    <span className="gx-chip gx-mode-chip">
                      {INHERITANCE_LABEL[mode]}
                    </span>
                  </Fragment>
                ))}
              </p>
              <ul className="gx-catalogue-diseases">
                {gene.diseases.slice(0, 4).map((disease) => (
                  <li key={disease.omim}>
                    {disease.name}
                    <span className="gx-muted">
                      {' '}
                      · OMIM {disease.omim}
                      {disease.inheritance.length > 0
                        ? ` · ${orderModes(disease.inheritance)
                            .map((mode) => INHERITANCE_LABEL[mode])
                            .join(', ')}`
                        : ''}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="gx-muted gx-small">
                {gene.markers.length} catalogued marker{gene.markers.length === 1 ? '' : 's'}
                {held.size > 0
                  ? `, ${inDataset} of which this dataset carries`
                  : ''}
                .
              </p>
            </li>
          );
        })}
      </ul>
      <p className="gx-muted gx-small">
        A catalogue entry is a published association. It says a disease is linked to a gene, not
        that anyone in this chart carries a variant, and it is not a diagnosis.
      </p>
    </details>
  );
}
