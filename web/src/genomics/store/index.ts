/**
 * Genomic store barrel: the exact public API the single-file module exposed,
 * now assembled from `types`, `keys`, `library`, the two backends and `open`.
 */
export {
  DATASET_SCOPE_PREFIX,
  DB_NAME,
  DB_VERSION,
  LEGACY_SCOPE,
  MAX_COLLECT,
} from './types';
export type {
  GenomicStore,
  LoadedGenomics,
  MarkerSearchResult,
  QueryOptions,
  QueryPage,
  StoredMarker,
} from './types';
export { datasetScope, newDatasetId } from './keys';
export { buildDataset, buildLibraryDataset } from './library';
export { MemoryDatabase, MemoryGenomicStore } from './memoryStore';
export { IndexedDbGenomicStore } from './indexedDbStore';
export { openGenomicStore, runQuery } from './open';
