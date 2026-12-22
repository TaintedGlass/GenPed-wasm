import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// One version string: package.json is the source, the build and the tests both
// see it through __APP_VERSION__ instead of a hand-kept copy.
const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string };

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  // Relative asset URLs, so the same build works at the domain root, under a
  // GitHub Pages project subpath (/genped-wasm/), and from the local preview
  // server - no per-deployment subpath to keep in sync. The app is a single
  // page with no history-API deep links, so relative URLs resolve correctly.
  base: './',
  plugins: [react()],
  build: {
    // The default 500 kB warning is about JS code that ships eagerly. The only
    // chunk above it is curated-genes, a lazily imported JSON data chunk
    // (1.36 MB raw, ~307 kB gzip) that is fetched on demand by
    // src/genomics/catalogue.ts and never blocks the app shell. Every code
    // chunk stays well under 500 kB. Set the ceiling just above the data chunk
    // so a real code regression or uncontrolled data growth still warns.
    chunkSizeWarningLimit: 1500,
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
    // The engine and data suites are .ts and run in node. The shell's
    // component tests are .tsx and opt into jsdom with a per-file
    // `// @vitest-environment jsdom` docblock, so one run keeps both.
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    setupFiles: ['./src/test/setup.ts'],
    coverage: {
      provider: 'v8',
      // The solver and the code around it: the engine, the genomic data layer,
      // the Wasm boundary and the storage helpers. The React shell is covered
      // by jsdom + Testing Library component tests as well as the Chrome
      // checks, which drive real-browser interactions.
      include: [
        'src/engine/**/*.ts',
        'src/genomics/**/*.ts',
        'src/wasm/**/*.ts',
        'src/utils/**/*.ts',
      ],
      exclude: [
        '**/*.test.ts',
        '**/*.test.tsx',
        'src/test/**',
        'src/wasm/generated/**',
        // useGenomics is driven end to end by the Chrome checks rather than
        // measured here, so it is excluded to keep the threshold about code
        // Vitest can actually run, not a file that can only ever be 0%.
        'src/genomics/useGenomics.ts',
      ],
      thresholds: {
        lines: 85,
        branches: 75,
      },
    },
  },
});
