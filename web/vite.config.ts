import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // Relative asset URLs, so the same build works at the domain root, under a
  // GitHub Pages project subpath (/genped-wasm/), and from the local preview
  // server - no per-deployment subpath to keep in sync. The app is a single
  // page with no history-API deep links, so relative URLs resolve correctly.
  base: './',
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        // Vite 8 bundles with Rolldown. The React runtime is shared by the
        // entry and every lazy workspace/wizard; splitting it into its own
        // long-lived chunk keeps the entry under the 500 kB budget and lets
        // the browser cache it across app builds, instead of re-downloading
        // React with the whole app shell on every release.
        codeSplitting: {
          groups: [
            {
              name: 'react-vendor',
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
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
