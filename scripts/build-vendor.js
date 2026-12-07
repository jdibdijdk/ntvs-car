// Copia Leaflet e a fonte Poppins (self-hosted) de node_modules para public/.
// Os arquivos gerados são versionados: o app roda sem build e sem CDN (PWA offline).
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = (p) => join(root, 'node_modules', p);
const pub = (p) => join(root, 'public', p);

mkdirSync(pub('vendor/leaflet/images'), { recursive: true });
mkdirSync(pub('fonts'), { recursive: true });

cpSync(nm('leaflet/dist/leaflet.js'), pub('vendor/leaflet/leaflet.js'));
cpSync(nm('leaflet/dist/leaflet.css'), pub('vendor/leaflet/leaflet.css'));
for (const f of ['layers.png', 'layers-2x.png', 'marker-icon.png', 'marker-icon-2x.png', 'marker-shadow.png']) {
  cpSync(nm(`leaflet/dist/images/${f}`), pub(`vendor/leaflet/images/${f}`));
}
cpSync(nm('leaflet/LICENSE'), pub('vendor/leaflet/LICENSE'));

const weights = [400, 500, 600, 700];
let css = '/* Poppins (SIL OFL 1.1) — subset latin, inclui acentos do português */\n';
for (const w of weights) {
  const file = `poppins-latin-${w}-normal.woff2`;
  cpSync(nm(`@fontsource/poppins/files/${file}`), pub(`fonts/${file}`));
  css += `@font-face{font-family:'Poppins';font-style:normal;font-weight:${w};font-display:swap;src:url('./${file}') format('woff2');}\n`;
}
writeFileSync(pub('fonts/poppins.css'), css);
console.log('vendor ok');
