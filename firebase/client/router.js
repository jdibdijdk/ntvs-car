// "Servidor" dentro do navegador: recebe as mesmas chamadas (método + caminho + corpo) que o front-end faria
// a /api/... e responde com os mesmos JSON, só que lendo/gravando no Firestore. O front-end não percebe a troca.
import { signOut } from 'firebase/auth';
import { getDoc } from 'firebase/firestore';
import { isLat, isLng, isNum } from '../../server/util.js';
import * as admin from './admin.js';
import * as auth from './auth.js';
import { createContext, data, getSettings, publicConfig, syncClock, translate } from './context.js';
import { createDispatcher } from './dispatch.js';
import { createEvents } from './events.js';
import { createGeo } from './geo.js';
import * as rides from './rides.js';
import { publicUser } from './views.js';

const ADMIN_GRACE_MS = 6000;

function parseLoc(ctx, b) {
  if (!b || !isLat(b.lat) || !isLng(b.lng)) throw ctx.fail(400, 'invalid_location', 'Localização inválida.');
  const opt = (v, max) => (isNum(v) && v >= 0 && v <= max ? v : null);
  return { lat: b.lat, lng: b.lng, accuracy: opt(b.accuracy, 100_000), heading: opt(b.heading, 360), speed: opt(b.speed, 400) };
}

export function createBackend({ config, ApiError, emulators = null, persist = true, name = '[DEFAULT]' }) {
  const ctx = createContext({ config, ApiError, emulators, persist, name });
  const geo = createGeo(ctx);
  ctx.handlers = {};
  let events = null;

  /** Garante a sessão: espera o Firebase restaurar o login e carrega o perfil. */
  async function user() {
    await ctx.auth.authStateReady();
    if (ctx.user && ctx.auth.currentUser) return ctx.user;
    if (!ctx.auth.currentUser) throw ctx.fail(401, 'unauthenticated', 'Entre para continuar.');
    const u = await auth.loadProfile(ctx);
    await syncClock(ctx);
    return u;
  }
  async function need(...roles) {
    const u = await user();
    if (roles.length && !roles.includes(u.role)) throw ctx.fail(403, 'forbidden', 'Você não tem acesso a este recurso.');
    return u;
  }
  const idOf = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : -1; };

  const R = []; // [método, regex, perfis | null (público) | [] (qualquer logado), handler]
  const route = (method, pattern, roles, fn) => R.push([method, new RegExp(`^${pattern}$`), roles, fn]);

  /* ── instalação e sessão ── */
  route('GET', '/setup/status', null, () => auth.setupStatus(ctx));
  route('POST', '/setup', null, async (_m, _q, b) => { const out = await auth.setupAdmin(ctx, b); return out; });
  route('POST', '/auth/login', null, (_m, _q, b) => auth.login(ctx, b));
  route('POST', '/auth/logout', null, async () => { stopEvents(); return auth.logout(ctx); });
  route('GET', '/me', [], async () => {
    const u = await user();
    const s = await getSettings(ctx);
    const out = { user: publicUser(u), config: publicConfig(ctx, s) };
    if (u.role === 'driver' && !u.must_change_password) out.driver = await rides.driverSnapshot(ctx);
    return out;
  });
  route('POST', '/me/password', [], (_m, _q, b) => auth.changePassword(ctx, b));
  route('POST', '/me/profile', [], (_m, _q, b) => auth.updateProfile(ctx, b));
  // Sem servidor não há Web Push: o app avisa localmente enquanto estiver aberto.
  route('POST', '/push/subscribe', [], () => ({ ok: true }));
  route('POST', '/push/unsubscribe', [], () => ({ ok: true }));
  route('POST', '/push/test', [], () => { throw ctx.fail(409, 'no_subscription', 'Neste modo, os avisos aparecem apenas com o app aberto.'); });

  /* ── enfermagem ── */
  route('POST', '/rides', ['nurse'], (_m, _q, b) => rides.createRide(ctx, b));
  route('GET', '/rides/active', ['nurse'], () => rides.activeRide(ctx));
  route('GET', '/rides', ['nurse', 'driver'], (_m, q) => rides.history(ctx, q));
  route('POST', '/rides/(\\d+)/cancel', ['nurse'], (m, _q, b) => rides.cancelRide(ctx, 'nurse', idOf(m[1]), b?.reason));
  route('POST', '/rides/(\\d+)/retry', ['nurse'], (m) => rides.retryRide(ctx, idOf(m[1])));
  route('GET', '/rides/(\\d+)', [], (m) => rides.getRideById(ctx, idOf(m[1])));

  /* ── motorista ── */
  route('GET', '/driver/state', ['driver'], () => rides.driverSnapshot(ctx));
  route('PUT', '/driver/availability', ['driver'], (_m, _q, b) => {
    const available = b?.available === true;
    return rides.setAvailability(ctx, available, available ? parseLoc(ctx, b.location) : null);
  });
  route('POST', '/driver/location', ['driver'], (_m, _q, b) => rides.updateLocation(ctx, parseLoc(ctx, b)));
  route('POST', '/offers/([^/]+)/accept', ['driver'], (m) => rides.acceptOffer(ctx, decodeURIComponent(m[1])));
  route('POST', '/offers/([^/]+)/decline', ['driver'], (m) => rides.declineOffer(ctx, decodeURIComponent(m[1])));
  route('POST', '/driver/rides/(\\d+)/start', ['driver'], (m) => rides.startRide(ctx, idOf(m[1])));
  route('POST', '/driver/rides/(\\d+)/complete', ['driver'], (m) => rides.completeRide(ctx, idOf(m[1])));
  route('POST', '/driver/rides/(\\d+)/release', ['driver'], (m) => rides.releaseRide(ctx, idOf(m[1])));
  route('GET', '/driver/rides/(\\d+)', ['driver'], (m) => rides.driverRide(ctx, idOf(m[1])));

  /* ── administração ── */
  route('GET', '/admin/users', ['admin'], (_m, q) => admin.listUsers(ctx, q));
  route('POST', '/admin/users', ['admin'], (_m, _q, b) => admin.createUser(ctx, b));
  route('PATCH', '/admin/users/(\\d+)', ['admin'], (m, _q, b) => admin.patchUser(ctx, idOf(m[1]), b));
  route('POST', '/admin/users/(\\d+)/reset-password', ['admin'], (m) => admin.resetPassword(ctx, idOf(m[1])));
  route('GET', '/admin/rides', ['admin'], (_m, q) => admin.adminRides(ctx, q));
  route('GET', '/admin/rides/(\\d+)', ['admin'], (m) => admin.adminRideDetail(ctx, idOf(m[1])));
  route('POST', '/admin/rides/(\\d+)/cancel', ['admin'], (m, _q, b) => rides.cancelRide(ctx, 'admin', idOf(m[1]), b?.reason));
  route('POST', '/admin/rides/(\\d+)/complete', ['admin'], (m) => rides.adminCompleteRide(ctx, idOf(m[1])));
  route('GET', '/admin/stats', ['admin'], (_m, q) => admin.adminStats(ctx, q));
  route('GET', '/admin/live', ['admin'], () => admin.adminLive(ctx));
  route('GET', '/admin/settings', ['admin'], () => admin.getAdminSettings(ctx));
  route('PUT', '/admin/settings', ['admin'], (_m, _q, b) => admin.putAdminSettings(ctx, b));

  /* ── mapa ── */
  route('GET', '/geo/search', [], (_m, q) => geo.search(q));
  route('GET', '/geo/reverse', [], (_m, q) => geo.reverse(q));
  route('GET', '/geo/route', [], (_m, q) => geo.route(q));

  /** Equivalente a fetch('/api' + path): devolve o JSON ou lança ApiError. */
  async function request(method, path, body) {
    const url = new URL(path, 'http://app.local');
    const q = Object.fromEntries(url.searchParams);
    for (const [m, re, roles, fn] of R) {
      if (m !== method) continue;
      const match = re.exec(url.pathname);
      if (!match) continue;
      try {
        if (roles) await need(...roles);
        return await fn(match, q, body);
      } catch (e) {
        throw await classify(e);
      }
    }
    throw ctx.fail(404, 'not_found', 'Recurso não encontrado.');
  }

  /** permission-denied pode significar "conta desativada": nesse caso vira 401 e a sessão é encerrada. */
  async function classify(e) {
    const err = translate(ctx, e);
    if (err.status === 403 && err.code === 'forbidden' && ctx.auth.currentUser) {
      try {
        const p = data(await getDoc(ctx.ref.uid(ctx.auth.currentUser.uid)));
        if (!p || !p.active) { await signOut(ctx.auth).catch(() => {}); ctx.user = null; stopEvents(); return ctx.fail(401, 'unauthenticated', 'Sua sessão expirou. Entre novamente.'); }
      } catch { /* mantém o 403 */ }
    }
    return err;
  }

  /** Baixa um relatório (CSV) como o servidor faria: devolve { blob, filename }. */
  async function download(path) {
    const url = new URL(path, 'http://app.local');
    try {
      await need('admin');
      if (url.pathname !== '/admin/rides.csv') throw ctx.fail(404, 'not_found', 'Recurso não encontrado.');
      const f = await admin.ridesCsv(ctx, Object.fromEntries(url.searchParams));
      return { blob: new Blob([f.text], { type: f.type }), filename: f.filename };
    } catch (e) { throw await classify(e); }
  }

  function startEvents(emit) {
    stopEvents();
    ctx.dispatcher = createDispatcher(ctx, { grace: ctx.user?.role === 'admin' ? ADMIN_GRACE_MS : 0 });
    events = createEvents(ctx, emit);
    events.start();
  }
  function stopEvents() { events?.stop(); events = null; }

  return {
    ctx,
    request,
    download,
    startEvents,
    stopEvents,
    onDenied: (fn) => { ctx.handlers.denied = fn; },
    close: async () => { stopEvents(); await ctx.close(); },
  };
}
