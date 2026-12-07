// Aplicação Express compartilhada: API REST + SSE. Roda no Node (server/index.js) e dentro do
// Durable Object do Cloudflare (cloudflare/worker.js). Os arquivos estáticos ficam a cargo de cada host.
import express from 'express';
import { config } from './config.js';
import { csrfGuard, loadUser } from './auth.js';
import { HttpError } from './util.js';
import { securityHeaders } from './security.js';
import { router as authRoutes } from './routes/auth.js';
import { router as rideRoutes } from './routes/rides.js';
import { router as driverRoutes } from './routes/driver.js';
import { router as adminRoutes } from './routes/admin.js';
import { router as geoRoutes } from './routes/geo.js';

/** mountStatic(app): opcional; registra arquivos estáticos depois da API e antes do tratador de erros. */
export function createApp({ mountStatic } = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', config.trustProxy);

  /* ── Cabeçalhos de segurança ── */
  const headers = securityHeaders({ tileUrl: config.tileUrl, hsts: config.secureCookies });
  app.use((_req, res, next) => { res.set(headers); next(); });

  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  /* ── API ── */
  app.use('/api', express.json({ limit: '60kb' }), (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, loadUser, csrfGuard);
  for (const r of [authRoutes, rideRoutes, driverRoutes, adminRoutes, geoRoutes]) app.use('/api', r);
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'not_found', 'Recurso não encontrado.')));

  if (mountStatic) mountStatic(app);

  /* ── Erros ── */
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message });
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) return res.status(400).json({ error: 'bad_json', message: 'Requisição inválida.' });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'too_large', message: 'Requisição grande demais.' });
    console.error('[erro]', req.method, req.originalUrl, err);
    res.status(500).json({ error: 'server_error', message: 'Algo deu errado do nosso lado. Tente novamente.' });
  });

  return app;
}
