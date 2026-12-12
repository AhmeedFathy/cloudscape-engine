import { defineConfig } from 'astro/config';
import { stubPeople, define, json, target } from '../engine/vite.shared.js';

// The Home page (src/pages/index.astro) hosts the unchanged engine; the journey markup comes from engine/journey.html.
export default defineConfig({
  output: 'static',
  vite: {
    plugins: [stubPeople],
    define,
    json,
    // engine/src (event.js, photocrowd.js) decode ?url imports as base64 data: URIs, so assets must be inlined like the offline build.
    build: { target, assetsInlineLimit: 100000000, chunkSizeWarningLimit: 4000 },
  },
});
