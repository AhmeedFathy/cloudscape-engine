import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { stubPeople, journeyMarkup, define, json, target } from './vite.shared.js';

// One offline HTML: JS, CSS and the embedded event images all inlined.
export default defineConfig({
  plugins: [stubPeople, journeyMarkup, viteSingleFile()],
  define,
  json,
  build: {
    target,
    assetsInlineLimit: 100000000,
    chunkSizeWarningLimit: 4000,
    cssCodeSplit: false,
  },
});
