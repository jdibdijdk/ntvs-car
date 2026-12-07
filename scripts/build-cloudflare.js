// Gera cloudflare/dist: cópia de public/ com o service worker já versionado e o arquivo _headers
// (cabeçalhos de segurança e cache que, no Node, o Express aplica em tempo de execução).
//   npm run build:cf
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderServiceWorker } from '../server/sw.js';
import { securityHeaders } from '../server/security.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'cloudflare', 'dist');

/** Lê vars do wrangler.jsonc (JSON com comentários) para o CSP usar o mesmo TILE_URL do runtime. */
function wranglerVars() {
  try {
    const txt = readFileSync(join(root, 'wrangler.jsonc'), 'utf8');
    const json = txt.split('\n').map((l) => (/^\s*\/\//.test(l) ? '' : l.replace(/\s\/\/.*$/, (m) => (m.includes('"') ? m : '')))).join('\n').replace(/,(\s*[}\]])/g, '$1');
    return JSON.parse(json).vars || {};
  } catch { return {}; }
}

const vars = wranglerVars();
const tileUrl = process.env.TILE_URL || vars.TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, 'public'), out, { recursive: true, filter: (src) => !src.endsWith('.map') });
writeFileSync(join(out, 'sw.js'), renderServiceWorker(out));

const h = securityHeaders({ tileUrl, hsts: true });
const block = (path, lines) => `${path}\n${lines.map((l) => `  ${l}`).join('\n')}\n`;
writeFileSync(join(out, '_headers'), [
  block('/*', Object.entries(h).map(([k, v]) => `${k}: ${v}`)),
  block('/fonts/*', ['Cache-Control: public, max-age=31536000, immutable']),
  block('/sw.js', ['Service-Worker-Allowed: /']),
].join('\n'));

if (!existsSync(join(out, 'index.html'))) throw new Error('index.html não foi copiado');
console.log(`cloudflare/dist pronto (${tileUrl})`);
