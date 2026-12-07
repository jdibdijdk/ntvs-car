// Servidor Node.js (VPS, máquina local, Docker…). Para rodar no Cloudflare veja cloudflare/worker.js.
import express from 'express';
import { join, sep } from 'node:path';
import { config } from './config.js';
import { db, getSettings, initDb, useBackend } from './db.js';
import { openNodeBackend } from './db-node.js';
import { ensureBootstrapAdmin } from './auth.js';
import * as hub from './events.js';
import { initPush } from './push.js';
import { startSweeper, stopSweeper } from './rides.js';
import { renderServiceWorker } from './sw.js';
import { createApp } from './app.js';

/* ── Estáticos + service worker (no Cloudflare isto é feito pelos "Static Assets") ── */
let swCache = null;
const app = createApp({
  mountStatic(a) {
    a.get('/sw.js', (_req, res) => {
      if (!swCache || !config.isProd) swCache = renderServiceWorker(config.publicDir);
      res.set({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }).send(swCache);
    });
    a.use(express.static(config.publicDir, {
      index: false,
      setHeaders(res, path) {
        if (path.includes(`${sep}fonts${sep}`)) res.set('Cache-Control', 'public, max-age=31536000, immutable');
        else res.set('Cache-Control', 'no-cache');
      },
    }));
    a.use((req, res, next) => {
      if (req.method !== 'GET' || /\.[a-z0-9]+$/i.test(req.path)) return next();
      res.set('Cache-Control', 'no-cache').sendFile(join(config.publicDir, 'index.html'));
    });
  },
});

/* ── Inicialização ── */
useBackend(openNodeBackend(config.dbPath));
initDb();
await initPush();
const boot = await ensureBootstrapAdmin();
getSettings();
startSweeper();

const server = app.listen(config.port, () => {
  console.log(`\n  NTVS Car rodando em http://localhost:${config.port}`);
  if (boot?.password) {
    console.log('\n  Primeiro acesso — administrador criado:');
    console.log(`    usuário: ${boot.login}`);
    console.log(`    senha provisória: ${boot.password}   (será exigida a troca no primeiro login)\n`);
  }
  if (config.isProd && !config.secureCookies) console.warn('  ⚠ Cookies sem "Secure": use HTTPS (necessário para PWA, geolocalização e push).');
});

function shutdown() {
  stopSweeper();
  hub.closeAll();
  server.close(() => { db.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
