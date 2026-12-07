// Contexto compartilhado do "backend Firebase": SDK, relógio do servidor, tradução de erros e leitura de ajustes.
// Nada aqui depende do navegador: os testes usam os mesmos módulos em Node, contra os emuladores.
import { initializeApp, deleteApp } from 'firebase/app';
import {
  initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, inMemoryPersistence, connectAuthEmulator,
} from 'firebase/auth';
import {
  initializeFirestore, connectFirestoreEmulator, doc, getDoc, getDocFromServer, setDoc, serverTimestamp, terminate,
} from 'firebase/firestore';
import { HttpError } from '../../server/util.js';
import { DEFAULT_SETTINGS } from '../../server/db.js';

export const ACTIVE = ['searching', 'accepted', 'in_progress'];
export const FINAL = ['completed', 'cancelled', 'no_driver'];

/** Timestamp do Firestore (ou número) → milissegundos. */
export const ms = (t) => (t == null ? null : typeof t === 'number' ? t : typeof t.toMillis === 'function' ? t.toMillis() : null);
/** Lê um documento, com a estimativa local para campos serverTimestamp ainda pendentes. */
export const data = (snap) => (snap?.exists() ? snap.data({ serverTimestamps: 'estimate' }) : null);

export function createContext({ config, ApiError, emulators = null, persist = true, name = '[DEFAULT]' }) {
  const app = initializeApp(config.firebase, name);
  // Sem o "popupRedirectResolver": o app só usa e-mail/senha e assim o SDK não carrega iframes nem scripts do Google.
  const auth = initializeAuth(app, { persistence: persist ? [indexedDBLocalPersistence, browserLocalPersistence] : inMemoryPersistence });
  const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  if (emulators) {
    connectAuthEmulator(auth, emulators.auth, { disableWarnings: true });
    connectFirestoreEmulator(db, emulators.firestore[0], emulators.firestore[1]);
  }
  const ctx = {
    app, auth, db, config, ApiError, emulators, persist,
    user: null,          // perfil carregado (linha de `users`) da sessão atual
    skew: 0,             // relógio do servidor − relógio do aparelho (ms)
    cache: {},
    secondary: null,
    ref: {
      user: (id) => doc(db, 'users', String(id)),
      uid: (uid) => doc(db, 'uids', uid),
      login: (login) => doc(db, 'logins', login),
      ride: (id) => doc(db, 'rides', String(id)),
      offer: (id) => doc(db, 'offers', id),
      driver: (id) => doc(db, 'driver_state', String(id)),
      nurseActive: (id) => doc(db, 'nurse_active', String(id)),
      counter: (n) => doc(db, 'counters', n),
      settings: () => doc(db, 'settings', 'system'),
    },
  };
  ctx.now = () => Date.now() + ctx.skew;
  ctx.fail = (status, code, message) => new ApiError(status, code, message);
  ctx.close = async () => {
    await terminate(db).catch(() => {});
    if (ctx.secondary) await deleteApp(ctx.secondary.app).catch(() => {});
    await deleteApp(app).catch(() => {});
  };
  return ctx;
}

/** Converte qualquer erro (Firebase, HttpError, ApiError) em ApiError com mensagem em português. */
export function translate(ctx, e, denied) {
  if (e instanceof ctx.ApiError) return e;
  if (e instanceof HttpError) return new ctx.ApiError(e.status, e.code, e.message);
  const code = String(e?.code || '');
  if (code === 'permission-denied') {
    if (ctx.config.debug) console.warn('[regras] negado:', String(e.message).slice(0, 700));
  }
  if (code === 'permission-denied') return denied || new ctx.ApiError(403, 'forbidden', 'Você não tem permissão para esta ação.');
  if (code === 'unavailable' || code === 'deadline-exceeded' || code === 'auth/network-request-failed' || code === 'cancelled') {
    return new ctx.ApiError(0, 'network', 'Sem conexão com o servidor. Verifique sua internet e tente de novo.');
  }
  if (code === 'resource-exhausted') {
    return new ctx.ApiError(429, 'quota', 'O limite diário gratuito do Firebase foi atingido. Tente novamente amanhã ou fale com o administrador.');
  }
  if (code === 'auth/too-many-requests') return new ctx.ApiError(429, 'rate_limited', 'Muitas tentativas. Aguarde um instante e tente de novo.');
  if (code === 'unauthenticated' || code === 'auth/user-token-expired' || code === 'auth/requires-recent-login') {
    return new ctx.ApiError(401, 'unauthenticated', 'Entre para continuar.');
  }
  if (code === 'failed-precondition' && /index/i.test(e?.message || '')) {
    console.error('[firestore] índice ausente — rode "npm run deploy:fb" para publicar os índices.', e);
    return new ctx.ApiError(500, 'missing_index', 'Falta publicar os índices do Firestore (npm run deploy:fb).');
  }
  console.error('[firebase]', e);
  return new ctx.ApiError(500, 'server_error', 'Algo deu errado. Tente novamente.');
}

/* ───────────── ajustes do sistema ───────────── */

export async function getSettings(ctx, { fresh = false } = {}) {
  const c = ctx.cache;
  if (!fresh && c.settings && Date.now() - c.settingsAt < 60_000) return c.settings;
  let stored = {};
  try { stored = data(await getDoc(ctx.ref.settings())) || {}; } catch (e) { if (c.settings) return c.settings; throw e; }
  const out = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in stored) out[k] = stored[k];
  c.settings = out; c.settingsAt = Date.now();
  return out;
}
export const dropSettingsCache = (ctx) => { ctx.cache.settings = null; };

export function publicConfig(ctx, s) {
  const ok = s.ntvs_lat != null && s.ntvs_lng != null;
  const c = ctx.config;
  return {
    tileUrl: c.tileUrl, tileAttribution: c.tileAttribution,
    vapidPublicKey: null, // sem servidor, não há Web Push: avisos são locais (app aberto)
    ntvs: { name: s.ntvs_name, short: s.ntvs_short, address: s.ntvs_address, lat: s.ntvs_lat, lng: s.ntvs_lng, configured: ok },
    offer_timeout_sec: s.offer_timeout_sec,
    arrival_radius_m: s.arrival_radius_m,
    search_timeout_sec: s.search_timeout_sec,
    // Economiza a cota gratuita do Firestore: menos gravações de posição do que no servidor próprio.
    loc_idle_ms: c.locIdleMs ?? 60_000,
    loc_ride_ms: c.locRideMs ?? 15_000,
    backend: 'firebase',
  };
}

/* ───────────── relógio do servidor ───────────── */

/** Mede a diferença entre o relógio do aparelho e o do servidor (1 gravação + 1 leitura). */
export async function syncClock(ctx) {
  const uid = ctx.auth.currentUser?.uid;
  if (!uid) return;
  try {
    const t0 = Date.now();
    await setDoc(doc(ctx.db, 'clock', uid), { t: serverTimestamp() });
    const snap = await getDocFromServer(doc(ctx.db, 'clock', uid));
    const t1 = Date.now();
    const server = ms(snap.data()?.t);
    if (server != null) ctx.skew = Math.round(server - (t0 + t1) / 2);
  } catch { /* mantém a última estimativa */ }
}

/** Quanto falta (ms) para a oferta vencer, segundo o relógio do servidor. */
export const offerLeft = (ctx, o) => ms(o.offered_at) + o.duration_ms - ctx.now();

export const sleep = (t) => new Promise((r) => setTimeout(r, t));
export const cleanPhone = (v) => (typeof v === 'string' ? v : '');
