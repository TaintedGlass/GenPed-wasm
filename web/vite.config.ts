import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      // The solver and the code around it: the engine, the genomic data layer,
      // the Wasm boundary and the storage helpers. The React shell is exercised
      // by the Chrome checks, not by Vitest.
      include: [
        'src/engine/**/*.ts',
        'src/genomics/**/*.ts',
        'src/wasm/**/*.ts',
        'src/utils/**/*.ts',
      ],
      exclude: [
        '**/*.test.ts',
        'src/wasm/generated/**',
        // A React hook needs a DOM renderer this suite does not have (the
        // Chrome checks drive it instead). Excluded so the threshold measures
        // code Vitest can actually run, not a file that can only ever be 0%.
        'src/genomics/useGenomics.ts',
      ],
      thresholds: {
        lines: 85,
        branches: 75,
      },
    },
  },
});
