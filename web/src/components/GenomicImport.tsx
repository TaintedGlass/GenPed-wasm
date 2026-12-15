/**
 * Import a genotype table.
 *
 * The sample → person mapping is the one decision the importer refuses to make
 * on its own. It is pre-filled only when a sample label or id matches a person
 * exactly, and it stays editable until the user commits.
 *
 * The steps live in ImportWizard; this component is the dialog the app mounts.
 */
import type { GenomicsApi } from '../genomics/useGenomics';
import { ImportWizard } from './ImportWizard';

interface Props {
  api: GenomicsApi;
  open: boolean;
  onClose: () => void;
}

export function GenomicImport({ api, open, onClose }: Props) {
  return <ImportWizard api={api} open={open} onClose={onClose} />;
}
