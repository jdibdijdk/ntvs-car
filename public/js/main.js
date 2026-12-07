import { api, onUnauthorized } from './api.js';
import { apply as applyPrefs } from './prefs.js';
import { html, mount, raw, icon, toast, onAction, withBusy, announce } from './ui.js';
import { syncPush } from './notify.js';

const app = document.getElementById('app');
export const session = { user: null, config: null, driver: null, installPrompt: null };
let view = null;      // view do perfil atual: { mount, unmount, onEvent, refresh }
let es = null;        // EventSource
let esRetry = null;

/* ───────── Service worker / instalação ───────── */
function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('SW:', e));
  let had = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!had) { had = true; return; } // primeira instalação: não há "nova versão"
    toast('Nova versão do NTVS Car disponível.', { action: 'Atualizar', onAction: () => location.reload(), timeout: 0 });
  });
}
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); session.installPrompt = e; window.dispatchEvent(new Event('installready')); });
window.addEventListener('appinstalled', () => { session.installPrompt = null; toast('NTVS Car instalado!'); });

/* ───────── Conexão ───────── */
const offlineBar = document.createElement('div');
offlineBar.className = 'banner banner-warn';
offlineBar.style.cssText = 'position:fixed;z-index:3500;left:12px;right:12px;top:calc(var(--safe-t) + 8px);max-width:520px;margin:0 auto;box-shadow:var(--shadow-md)';
offlineBar.setAttribute('role', 'status');
offlineBar.hidden = true;
offlineBar.innerHTML = `${icon('wifi-off', 18)}<div><strong>Sem conexão.</strong> Tentando reconectar…</div>`;
document.body.append(offlineBar);
window.addEventListener('offline', () => { offlineBar.hidden = false; announce('Sem conexão com a internet.', true); });
window.addEventListener('online', () => { offlineBar.hidden = true; announce('Conexão restabelecida.'); view?.refresh?.(); connectEvents(true); });

/* ───────── Tempo real (SSE) ───────── */
const EVENTS = ['ride', 'offer', 'offer_closed', 'driver_location', 'driver'];
function connectEvents(force = false) {
  if (!session.user || session.user.must_change_password) return;
  if (es && !force && es.readyState !== EventSource.CLOSED) return;
  es?.close();
  clearTimeout(esRetry);
  es = new EventSource('/api/events');
  let opened = false;
  es.addEventListener('hello', () => { if (opened) view?.refresh?.(); opened = true; });
  for (const type of EVENTS) es.addEventListener(type, (ev) => { try { view?.onEvent?.(type, JSON.parse(ev.data)); } catch (e) { console.error(e); } });
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED) {
      // O navegador desistiu (ex.: sessão expirou). Confere a sessão antes de reconectar.
      esRetry = setTimeout(async () => {
        try { await api.get('/me'); connectEvents(true); } catch (e) { if (e.status === 401) return; connectEvents(true); }
      }, 3000);
    }
  };
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && session.user) { view?.refresh?.(); if (es?.readyState === EventSource.CLOSED) connectEvents(true); }
});

/* ───────── Fluxo principal ───────── */
async function enter() {
  const { user } = session;
  if (user.must_change_password) {
    const { showPasswordChange } = await import('./views/auth.js');
    return showPasswordChange(app, { user, onDone: async () => { await loadSession(); await enter(); } });
  }
  const mod = await import(`./views/${user.role}.js`);
  view?.unmount?.();
  view = mod.create({ session, logout, go });
  view.mount(app);
  connectEvents(true);
  syncPush();
  if (!location.hash || location.hash === '#') history.replaceState(null, '', '#/');
}

export const go = (hash) => { location.hash = hash; };

async function loadSession() {
  const me = await api.get('/me');
  session.user = me.user; session.config = me.config; session.driver = me.driver || null;
}

async function showLogin(notice) {
  es?.close(); es = null;
  view?.unmount?.(); view = null;
  const { renderLogin } = await import('./views/auth.js');
  renderLogin(app, {
    notice,
    onSuccess: async (data) => { session.user = data.user; session.config = data.config; await loadSession().catch(() => {}); await enter(); },
  });
}

export async function logout() {
  try { await api.post('/auth/logout'); } catch { /* sai mesmo assim */ }
  session.user = null;
  location.hash = '';
  await showLogin();
}

onUnauthorized(() => { if (session.user) { session.user = null; showLogin('Sua sessão expirou. Entre novamente.'); } });

(async function boot() {
  applyPrefs();
  registerSW();
  try {
    await loadSession();
    await enter();
  } catch (e) {
    if (e.status === 401) await showLogin();
    else mount(app, html`<div class="auth"><div class="empty"><div class="ring-icon">${raw(icon('wifi-off', 28))}</div><h3>Sem conexão com o servidor</h3><p>${e.message}</p><button class="btn btn-primary" type="button" data-act="reload">Tentar de novo</button></div></div>`);
  }
})();
onAction({ reload: () => location.reload() });
