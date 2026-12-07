// Gera firebase-dist/: o app (public/) + o "backend" que roda no navegador (SDK do Firebase empacotado) + a
// configuração do projeto. É o que o Firebase Hosting publica.
//   npm run build:fb                 → para publicar (usa firebase/web-config.json ou a variável FIREBASE_WEB_CONFIG)
//   npm run build:fb -- --emulators  → para testar localmente contra os emuladores (também gera firebase.emulators.json)
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { renderServiceWorker } from '../server/sw.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'firebase-dist');
const emulators = process.argv.includes('--emulators') || process.env.FIREBASE_EMULATORS === '1';
const EMU = { auth: 'http://127.0.0.1:9099', firestore: ['127.0.0.1', 8081] };

let web = JSON.parse(readFileSync(join(root, 'firebase', 'web-config.json'), 'utf8'));
if (process.env.FIREBASE_WEB_CONFIG) web = JSON.parse(process.env.FIREBASE_WEB_CONFIG);
if (emulators) web = { ...web, apiKey: 'demo-key', projectId: 'demo-ntvs-car', authDomain: 'demo-ntvs-car.firebaseapp.com', appId: 'demo', storageBucket: '', messagingSenderId: '0' };
for (const k of ['apiKey', 'authDomain', 'projectId', 'appId']) if (!web[k]) throw new Error(`firebase/web-config.json: falta "${k}"`);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, 'public'), out, { recursive: true, filter: (src) => !src.endsWith('.map') });

// 1) O backend (SDK do Firebase + a lógica em firebase/client) vira um único módulo ES carregado sob demanda.
await build({
  entryPoints: [join(root, 'firebase', 'client', 'index.js')],
  outfile: join(out, 'js', 'backend-firebase.js'),
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, legalComments: 'none',
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
});

// 2) Configuração lida por public/js/main.js (substitui o arquivo padrão, que usa o servidor próprio).
const config = {
  firebase: web,
  tileUrl: process.env.TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  tileAttribution: process.env.TILE_ATTRIBUTION || '© OpenStreetMap',
  ...(emulators ? { emulators: EMU, debug: !!process.env.NTVS_DEBUG } : {}),
};
writeFileSync(join(out, 'js', 'backend-config.js'),
  `// Gerado por scripts/build-firebase.js — não editar.\nexport const BACKEND = 'firebase';\nexport const FIREBASE = ${JSON.stringify(config, null, 2)};\n`);

// 3) Service worker com versão e lista de pré-cache.
writeFileSync(join(out, 'sw.js'), renderServiceWorker(out));

// 4) Para os emuladores locais, o CSP precisa liberar as portas do Firestore e do Auth em 127.0.0.1.
if (emulators) {
  const base = JSON.parse(readFileSync(join(root, 'firebase.json'), 'utf8'));
  for (const rule of base.hosting.headers) for (const h of rule.headers) {
    if (h.key === 'Content-Security-Policy') h.value = h.value.replace('connect-src', 'connect-src http://127.0.0.1:8081 http://127.0.0.1:9099 http://localhost:8081 http://localhost:9099');
    if (h.key === 'Strict-Transport-Security') h.value = 'max-age=0';
  }
  writeFileSync(join(root, 'firebase.emulators.json'), JSON.stringify(base, null, 2) + '\n');
}

if (!existsSync(join(out, 'index.html')) || !existsSync(join(out, 'js', 'backend-firebase.js'))) throw new Error('build incompleto');
const kb = Math.round(readFileSync(join(out, 'js', 'backend-firebase.js')).length / 1024);
console.log(`firebase-dist pronto — projeto ${web.projectId}${emulators ? ' (emuladores)' : ''}, backend de ${kb} KB.`);
