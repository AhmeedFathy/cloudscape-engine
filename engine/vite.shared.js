// Options shared by the offline single-file build (vite.config.js) and the Astro site (site/astro.config.mjs).
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// The Rocketbox 3D crowd (people.js + its glbs, ~7 MB) is only bundled with CROWD3D=1; the default build uses the photo crowd alone.
export const CROWD3D = process.env.CROWD3D === '1';

export const stubPeople = {
  name: 'stub-people',
  enforce: 'pre',
  resolveId(source, importer) {
    if (!CROWD3D && /(^|\/)people\.js$/.test(source) && importer && !importer.includes('node_modules')) return path.join(here, 'src', 'people-stub.js');
    return null;
  },
};

// Replaces the exact marker <!--journey--> in index.html with engine/journey.html (the journey markup).
export const journeyMarkup = {
  name: 'journey-markup',
  transformIndexHtml: {
    order: 'pre',
    handler(html) {
      return html.replace('<!--journey-->', () => fs.readFileSync(path.join(here, 'journey.html'), 'utf8'));
    },
  },
};

export const define = { __CROWD3D__: JSON.stringify(CROWD3D) };
export const json = { stringify: true };
export const target = 'es2022';
