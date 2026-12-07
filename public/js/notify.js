// Notificações: permissão + inscrição Web Push + alerta sonoro/vibração dentro do app.
import { api } from './api.js';
import { prefs } from './prefs.js';

export const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
export const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

export async function pushStatus() {
  const s = { supported: pushSupported(), permission: 'Notification' in window ? Notification.permission : 'denied', subscribed: false, needsInstall: false };
  // No iPhone, o push só existe para o app instalado na Tela de Início (iOS 16.4+).
  if (!s.supported) { s.needsInstall = isIOS() && !isStandalone(); return s; }
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    s.subscribed = !!sub && s.permission === 'granted';
  } catch { /* ignora */ }
  return s;
}

const b64ToBytes = (b64) => {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};

export async function enablePush(vapidKey) {
  if (!pushSupported()) throw new Error('unsupported');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw Object.assign(new Error('denied'), { code: 'denied' });
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(vapidKey) });
  await api.post('/push/subscribe', { subscription: sub.toJSON() });
  return true;
}

export async function disablePush() {
  const reg = await navigator.serviceWorker?.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (sub) {
    await api.post('/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
}

/** Reenvia a inscrição existente ao servidor (ex.: depois de novo login). */
export async function syncPush() {
  if (!pushSupported() || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) await api.post('/push/subscribe', { subscription: sub.toJSON() });
  } catch { /* melhor esforço */ }
}

/* ── Som e vibração (WebAudio: sem arquivos de áudio) ── */
let ctx;
function audio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  ctx ||= new AC();
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}
// Navegadores só liberam áudio após um gesto do usuário: destrava no primeiro toque.
['pointerdown', 'keydown'].forEach((ev) => window.addEventListener(ev, () => audio(), { once: true, passive: true }));

export function beep(kind = 'soft') {
  if (!prefs.get('sound')) return;
  const c = audio();
  if (!c) return;
  const notes = kind === 'offer' ? [[880, 0], [1175, 0.16], [880, 0.32]] : kind === 'error' ? [[330, 0]] : [[784, 0], [988, 0.12]];
  for (const [freq, at] of notes) {
    const o = c.createOscillator(), g = c.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    const t = c.currentTime + at;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.15);
    o.connect(g).connect(c.destination);
    o.start(t); o.stop(t + 0.18);
  }
}
export function buzz(pattern = [120]) {
  if (prefs.get('vibrate') && navigator.vibrate) navigator.vibrate(pattern);
}
