import express from 'express';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { config } from './config.js';
import { db, getSettings } from './db.js';
import { csrfGuard, ensureBootstrapAdmin, loadUser } from './auth.js';
import { HttpError } from './util.js';
import * as hub from './events.js';
import { initPush } from './push.js';
import { startSweeper, stopSweeper } from './rides.js';
import { router as authRoutes } from './routes/auth.js';
import { router as rideRoutes } from './routes/rides.js';
import { router as driverRoutes } from './routes/driver.js';
import { router as adminRoutes } from './routes/admin.js';
import { router as geoRoutes } from './routes/geo.js';

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', config.trustProxy);

/* ── Cabeçalhos de segurança ── */
function tileOrigin() {
  try {
    const u = new URL(config.tileUrl.replace('{s}', 'a').replace(/\{[xyz]\}/g, '0').replace('{r}', ''));
    return config.tileUrl.includes('{s}') ? `${u.protocol}//*.${u.hostname.split('.').slice(1).join('.')}` : u.origin;
  } catch { return ''; }
}
const CSP = [
  "default-src 'self'",
  `img-src 'self' data: blob: ${tileOrigin()}`,
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'geolocation=(self), notifications=(self), camera=(), microphone=()',
  });
  if (config.secureCookies) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

/* ── Service worker com versão e lista de pré-cache geradas a partir dos arquivos ── */
function listPublic(dir = config.publicDir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) listPublic(p, out);
    else out.push(p);
  }
  return out;
}
let swCache = null;
function buildSw() {
  const files = listPublic().filter((p) => {
    const rel = relative(config.publicDir, p).split(sep).join('/');
    return rel !== 'sw.js' && !rel.endsWith('.map') && !/vendor\/leaflet\/images\/(marker|layers)/.test(rel) && !rel.startsWith('icons/src');
  });
  const hash = createHash('sha1');
  const urls = ['/'];
  for (const p of files.sort()) {
    const rel = relative(config.publicDir, p).split(sep).join('/');
    hash.update(rel).update(String(statSync(p).mtimeMs)).update(String(statSync(p).size));
    if (rel !== 'index.html') urls.push('/' + rel);
  }
  hash.update(readFileSync(join(config.publicDir, 'index.html')));
  return readFileSync(join(config.publicDir, 'sw.js'), 'utf8')
    .replace('__BUILD__', hash.digest('hex').slice(0, 10))
    .replace('__PRECACHE__', JSON.stringify(urls));
}
app.get('/sw.js', (_req, res) => {
  if (!swCache || !config.isProd) swCache = buildSw();
  res.set({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }).send(swCache);
});

app.get('/healthz', (_req, res) => res.json({ ok: true }));

/* ── API ── */
app.use('/api', express.json({ limit: '60kb' }), (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, loadUser, csrfGuard);
for (const r of [authRoutes, rideRoutes, driverRoutes, adminRoutes, geoRoutes]) app.use('/api', r);
app.use('/api', (_req, _res, next) => next(new HttpError(404, 'not_found', 'Recurso não encontrado.')));

/* ── Estáticos + fallback do app (SPA) ── */
app.use(express.static(config.publicDir, {
  index: false,
  setHeaders(res, path) {
    if (path.includes(`${sep}fonts${sep}`)) res.set('Cache-Control', 'public, max-age=31536000, immutable');
    else res.set('Cache-Control', 'no-cache');
  },
}));
app.use((req, res, next) => {
  if (req.method !== 'GET' || /\.[a-z0-9]+$/i.test(req.path)) return next();
  res.set('Cache-Control', 'no-cache').sendFile(join(config.publicDir, 'index.html'));
});

/* ── Erros ── */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message });
  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) return res.status(400).json({ error: 'bad_json', message: 'Requisição inválida.' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'too_large', message: 'Requisição grande demais.' });
  console.error('[erro]', req.method, req.originalUrl, err);
  res.status(500).json({ error: 'server_error', message: 'Algo deu errado do nosso lado. Tente novamente.' });
});

/* ── Inicialização ── */
initPush();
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
