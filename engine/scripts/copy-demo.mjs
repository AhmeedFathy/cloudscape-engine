// Appends the Microsoft Rocketbox MIT notice to the single-file build (only when it was built with CROWD3D=1), then copies it next to Cloudscape.html.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const from = path.resolve(here, '../dist/index.html');
const CROWD3D0 = process.env.CROWD3D === '1';
const to = path.resolve(here, CROWD3D0 ? '../dist/Cloudscape-Engine-3dcrowd.html' : '../../Cloudscape-Engine.html'); // a CROWD3D build never overwrites the demo
const CROWD3D = process.env.CROWD3D === '1'; // the Rocketbox notice belongs only in builds that contain Rocketbox
let html = fs.readFileSync(from, 'utf8');
if (CROWD3D && !html.includes('Contains 3D people from Microsoft Rocketbox')) {
  const lic = fs.readFileSync(path.resolve(here, '../../assets/rocketbox/LICENSE.md'), 'utf8').replace(/--/g, '- -');
  html = html.replace(/\s*$/, '') + '\n<!--\nContains 3D people from Microsoft Rocketbox Avatar Library (https://github.com/microsoft/Microsoft-Rocketbox)\n\n' + lic.trim() + '\n-->\n';
  fs.writeFileSync(from, html);
}
fs.copyFileSync(from, to);
console.log(path.basename(to), (fs.statSync(to).size / 1024).toFixed(0), 'KB');
