// Gera os ícones PNG do PWA a partir do SVG da marca. Requer Playwright/Chromium (somente para desenvolvimento).
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
mkdirSync(out, { recursive: true });

const PIN = 'M16 2.5c-5.8 0-10.5 4.4-10.5 10 0 7.4 8.4 15.5 9.8 16.8a1 1 0 0 0 1.4 0c1.4-1.3 9.8-9.4 9.8-16.8 0-5.6-4.7-10-10.5-10z';
const mark = (bg1, bg2, rounded, scale = 1) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="512" height="512">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${bg1}"/><stop offset="1" stop-color="${bg2}"/></linearGradient></defs>
  ${rounded ? '<rect width="64" height="64" rx="15" fill="url(#g)"/>' : '<rect width="64" height="64" fill="url(#g)"/>'}
  <g transform="translate(32 33) scale(${1.45 * scale}) translate(-16 -16)">
    <path d="${PIN}" fill="#fff"/>
    <path d="M16 7.5v9M11.5 12h9" stroke="#0b7a6d" stroke-width="2.8" stroke-linecap="round" fill="none"/>
  </g>
</svg>`;
const badge = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="96" height="96"><path d="${PIN}" fill="#fff"/><path d="M16 7.5v9M11.5 12h9" stroke="#000" stroke-width="2.8" stroke-linecap="round" fill="none"/></svg>`;

writeFileSync(join(out, 'favicon.svg'), mark('#12a594', '#0b7a6d', true, 1).replace('width="512" height="512"', 'width="64" height="64"'));

const browser = await chromium.launch();
async function png(svg, size, file, transparent = true) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
  await page.screenshot({ path: join(out, file), omitBackground: transparent, clip: { x: 0, y: 0, width: size, height: size } });
  await page.close();
}
await png(mark('#12a594', '#0b7a6d', true), 192, 'icon-192.png');
await png(mark('#12a594', '#0b7a6d', true), 512, 'icon-512.png');
await png(mark('#12a594', '#0b7a6d', false, 0.78), 512, 'maskable-512.png', false); // área segura do maskable
await png(mark('#12a594', '#0b7a6d', false), 180, 'apple-touch-icon.png', false);    // iOS aplica o arredondamento
await png(badge, 96, 'badge-96.png');
await browser.close();
console.log('ícones ok');
