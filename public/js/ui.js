// Utilitários de interface: templates seguros (escapam por padrão), formatação pt-BR, diálogos, toasts e estados.
import { icon } from './icons.js';

/* ───────── Templates: tudo é escapado, exceto o que vem de html``/raw() ───────── */
class Safe { constructor(s) { this.s = s; } toString() { return this.s; } }
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const toStr = (v) => (v instanceof Safe ? v.s : Array.isArray(v) ? v.map(toStr).join('') : v == null || v === false ? '' : esc(v));
export function html(strings, ...vals) {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += toStr(vals[i]) + strings[i + 1];
  return new Safe(out);
}
export const raw = (s) => new Safe(String(s));
export const mount = (el, tpl) => { el.innerHTML = tpl instanceof Safe ? tpl.s : String(tpl); return el; };
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export { icon };

/* ───────── Ações por delegação: <button data-act="nome" data-id="1"> ───────── */
const actions = new Map();
export function onAction(map) { for (const [k, fn] of Object.entries(map)) actions.set(k, fn); }
export function offAction(names) { for (const n of names) actions.delete(n); }
document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return;
  const fn = actions.get(el.dataset.act);
  if (fn) { ev.preventDefault(); fn(el, ev); }
});
const forms = new Map();
export function onForm(map) { for (const [k, fn] of Object.entries(map)) forms.set(k, fn); }
document.addEventListener('submit', (ev) => {
  const form = ev.target.closest('form[data-form]');
  if (!form) return;
  ev.preventDefault();
  forms.get(form.dataset.form)?.(form, ev);
});

/* ───────── Formatação ───────── */
const nf1 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
const nf0 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });
export const fmtNum = (n, d = 0) => (d ? nf1 : nf0).format(n);
export function fmtDist(m) {
  if (m == null || Number.isNaN(m)) return '—';
  if (m < 950) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
  return `${nf1.format(m / 1000)} km`;
}
export function fmtDur(s) {
  if (s == null || Number.isNaN(s)) return '—';
  const min = Math.round(s / 60);
  if (min < 1) return s < 45 ? `${Math.round(s)} s` : '1 min';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return `${h} h${min % 60 ? ` ${String(min % 60).padStart(2, '0')}` : ''}`;
}
const dtf = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const dtfFull = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const tf = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
export const fmtDateTime = (ms) => (ms ? dtf.format(ms).replace(',', ' ·') : '—');
export const fmtDateTimeFull = (ms) => (ms ? dtfFull.format(ms) : '—');
export const fmtTime = (ms) => (ms ? tf.format(ms) : '—');
export function fmtDay(ms) {
  const d = new Date(ms), t = new Date();
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  if (sameDay(d, t)) return 'Hoje';
  const y = new Date(t); y.setDate(t.getDate() - 1);
  if (sameDay(d, y)) return 'Ontem';
  return new Intl.DateTimeFormat('pt-BR', { weekday: 'short', day: '2-digit', month: 'short' }).format(d).replace('.', '');
}
export const initials = (name = '') => name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('') || '?';
export const firstName = (name = '') => name.trim().split(/\s+/)[0] || '';
export const ROLE_LABEL = { admin: 'Administrador', nurse: 'Enfermagem', driver: 'Motorista' };

export const STATUS = {
  searching: { label: 'Procurando', cls: 'badge-info', icon: 'search' },
  accepted: { label: 'Motorista a caminho', cls: 'badge-info', icon: 'car' },
  in_progress: { label: 'Em andamento', cls: 'badge-accent', icon: 'navigation' },
  completed: { label: 'Concluída', cls: 'badge-ok', icon: 'circle-check' },
  cancelled: { label: 'Cancelada', cls: 'badge-muted', icon: 'x' },
  no_driver: { label: 'Sem motorista', cls: 'badge-warn', icon: 'triangle-alert' },
};
// Status = ícone + texto (nunca só cor).
export const statusBadge = (s) => { const x = STATUS[s] || { label: s, cls: '', icon: 'info' }; return html`<span class="badge ${x.cls}">${raw(icon(x.icon, 13))}${x.label}</span>`; };

export const debounce = (fn, ms = 300) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const telHref = (p) => `tel:${String(p || '').replace(/[^\d+]/g, '')}`;
export const mapsLink = (lat, lng) => `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;

/* ───────── Anúncios para leitores de tela ───────── */
export function announce(msg, assertive = false) {
  const el = document.getElementById(assertive ? 'alert-live' : 'live');
  if (!el) return;
  el.textContent = '';
  setTimeout(() => { el.textContent = msg; }, 50);
}

/* ───────── Toasts ───────── */
export function toast(message, { type = 'info', action, onAction: cb, timeout = 4500 } = {}) {
  const host = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'error' : ''}`;
  el.append(Object.assign(document.createElement('span'), { textContent: message }));
  if (action) {
    const b = Object.assign(document.createElement('button'), { className: 'btn', type: 'button', textContent: action });
    b.addEventListener('click', () => { cb?.(); dismiss(); });
    el.append(b);
  }
  host.append(el);
  announce(message, type === 'error');
  const dismiss = () => { el.classList.add('out'); setTimeout(() => el.remove(), 260); };
  if (timeout) setTimeout(dismiss, timeout);
  return dismiss;
}

/* ───────── Diálogos (<dialog> nativo: foco preso, Esc e foco de retorno automáticos) ───────── */
export function openDialog({ title, body, footer, cls = '', onClose, dismissible = true, labelledBy = true }) {
  const dlg = document.createElement('dialog');
  dlg.className = `dlg ${cls}`;
  const id = `dlg-${Math.random().toString(36).slice(2, 8)}`;
  if (labelledBy && title) dlg.setAttribute('aria-labelledby', id);
  mount(dlg, html`
    ${title ? html`<div class="dlg-head"><h2 id="${id}">${title}</h2>${dismissible ? html`<button class="btn btn-ghost btn-icon" type="button" data-close aria-label="Fechar">${raw(icon('x', 20))}</button>` : ''}</div>` : ''}
    <div class="dlg-body">${body}</div>
    ${footer ? html`<div class="dlg-foot">${footer}</div>` : ''}`);
  document.body.append(dlg);
  const opener = document.activeElement;
  const api = {
    el: dlg,
    close(result) { if (dlg.open) dlg.close(); api.result = result; },
    result: undefined,
  };
  dlg.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) api.close(); if (e.target === dlg && dismissible) api.close(); });
  dlg.addEventListener('cancel', (e) => { if (!dismissible) e.preventDefault(); });
  dlg.addEventListener('close', () => {
    dlg.remove();
    if (opener && document.contains(opener)) opener.focus?.();
    onClose?.(api.result);
  });
  dlg.showModal();
  const first = dlg.querySelector('[autofocus], input:not([type=hidden]), select, textarea');
  if (first) first.focus();
  return api;
}

/** Confirmação que diz a consequência (nada de "Tem certeza?"). Resolve true/false. */
export function confirmDialog({ title, message, confirmLabel, cancelLabel = 'Voltar', danger = false }) {
  return new Promise((resolve) => {
    const d = openDialog({
      title,
      cls: 'bottom',
      body: html`<p class="muted">${message}</p>`,
      footer: html`<button class="btn btn-secondary" type="button" data-close>${cancelLabel}</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" type="button" data-ok>${confirmLabel}</button>`,
      onClose: (r) => resolve(r === true),
    });
    d.el.querySelector('[data-ok]').addEventListener('click', () => d.close(true));
  });
}

/* ───────── Blocos de estado ───────── */
export const emptyState = ({ iconName = 'info', title, text = '', action }) => html`
  <div class="empty"><div class="ring-icon">${raw(icon(iconName, 28))}</div><h3>${title}</h3>${text ? html`<p>${text}</p>` : ''}${action || ''}</div>`;
export const errorState = (message, retryAct = 'retry') => emptyState({
  iconName: 'wifi-off', title: 'Não foi possível carregar', text: message,
  action: html`<button class="btn btn-secondary" type="button" data-act="${retryAct}">${raw(icon('refresh-cw', 18))}Tentar de novo</button>`,
});
export const skeletonRows = (n = 3) => html`<div class="stack" aria-hidden="true">${Array.from({ length: n }, () => html`<div class="skeleton sk-row"></div>`)}</div>`;
export const spinner = () => html`<span class="spinner" aria-hidden="true"></span>`;

/** Bloqueia um botão durante uma operação assíncrona, mostrando o spinner e restaurando ao fim. */
export async function withBusy(btn, fn) {
  if (!btn || btn.disabled) return;
  const prev = btn.innerHTML;
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  btn.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>${btn.dataset.busy || 'Aguarde'}</span>`;
  try { return await fn(); } finally {
    if (btn.isConnected) { btn.disabled = false; btn.removeAttribute('aria-busy'); btn.innerHTML = prev; }
  }
}
