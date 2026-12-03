import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

// Builds only the React popup/options; esbuild still owns content/background/manifest.
// Runs AFTER scripts/build.mjs, which empties dist/.
export default defineConfig({
  root: path.resolve(import.meta.dirname, 'src', 'ui'),
  base: './', // extension-relative asset URLs; MV3 forbids absolute-root paths
  css: { postcss: {} }, // repo-root postcss.config.js is for content styles only
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@shared': path.resolve(import.meta.dirname, 'src', 'shared'),
      '@key-codes': path.resolve(import.meta.dirname, 'src', 'shared', 'key-codes.js'),
    },
  },
  build: {
    outDir: path.resolve(import.meta.dirname, 'dist', 'ui-react'),
    emptyOutDir: true, // scoped to ui-react/, never touches esbuild output
    rollupOptions: {
      input: {
        popup: path.resolve(import.meta.dirname, 'src', 'ui', 'popup-react', 'index.html'),
        options: path.resolve(import.meta.dirname, 'src', 'ui', 'options-react', 'index.html'),
      },
    },
  },
});
