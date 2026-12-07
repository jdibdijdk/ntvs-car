import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let root = '/';
try { root = resolve(dirname(fileURLToPath(import.meta.url)), '..'); } catch { /* Cloudflare Workers: não há sistema de arquivos */ }

/**
 * Configuração lida do ambiente. No Node usa process.env; no Cloudflare o Durable Object chama
 * applyEnv(env) com as variáveis/segredos do Worker (wrangler.jsonc → vars, `wrangler secret put`).
 */
export const config = { root };

export function applyEnv(env = process.env) {
  const isProd = env.NODE_ENV === 'production';
  const dataDir = env.DATA_DIR ? resolve(env.DATA_DIR) : join(root, 'data');
  Object.assign(config, {
    publicDir: join(root, 'public'),
    dataDir,
    dbPath: env.DB_PATH || join(dataDir, 'ntvs-car.db'),
    port: Number(env.PORT) || 3000,
    isProd,
    // Cookie "Secure" exige HTTPS. Em produção é o padrão; desligue com COOKIE_SECURE=0 só para testes em HTTP.
    secureCookies: env.COOKIE_SECURE ? env.COOKIE_SECURE === '1' : isProd,
    trustProxy: env.TRUST_PROXY ? (Number(env.TRUST_PROXY) || env.TRUST_PROXY) : false,
    // Mapa: padrão OpenStreetMap (uso leve). Para muitos usuários, troque por um provedor próprio/comercial.
    tileUrl: env.TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    tileAttribution: env.TILE_ATTRIBUTION || '© OpenStreetMap',
    nominatimUrl: (env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org').replace(/\/$/, ''),
    osrmUrl: (env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/$/, ''),
    geoUserAgent: env.GEO_USER_AGENT || 'NTVS-Car/1.0 (PET-Saude GAT-06)',
    vapidSubject: env.VAPID_SUBJECT || 'mailto:admin@ntvs-car.invalid',
    vapidPublicKey: env.VAPID_PUBLIC_KEY || '',
    vapidPrivateKey: env.VAPID_PRIVATE_KEY || '',
    bootstrapAdmin: { login: env.ADMIN_LOGIN || 'admin', password: env.ADMIN_PASSWORD || '', name: env.ADMIN_NAME || 'Administrador' },
    sessionDays: 30,
  });
  return config;
}

applyEnv(typeof process !== 'undefined' ? process.env : {});
