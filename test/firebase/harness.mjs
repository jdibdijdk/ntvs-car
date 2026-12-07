// Utilitários dos testes com os emuladores do Firebase (Auth + Firestore). Cada "aparelho" é um backend com sessão
// própria (app Firebase separado), falando com o mesmo projeto — como celulares diferentes.
import { createBackend } from '../../firebase/client/index.js';
import { ApiError } from '../../public/js/api.js';

export const PROJECT = process.env.GCLOUD_PROJECT || 'demo-ntvs-car';
export const FS_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8081';
export const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const [fsHost, fsPort] = FS_HOST.split(':');
export const emulators = { auth: `http://${AUTH_HOST}`, firestore: [fsHost, Number(fsPort)] };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const FIREBASE_CONFIG = {
  firebase: { projectId: PROJECT, apiKey: 'fake-api-key', authDomain: `${PROJECT}.firebaseapp.com` },
  tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', tileAttribution: '© OpenStreetMap',
  geoDelayMs: 0,
  debug: !!process.env.NTVS_DEBUG,
};

let n = 0;
/** Um "aparelho": backend + eventos recebidos. */
export function device(label = 'dev') {
  const b = createBackend({ config: FIREBASE_CONFIG, ApiError, emulators, persist: false, name: `${label}-${++n}-${Date.now()}` });
  const events = [];
  const d = {
    b, events, label,
    get: (p) => b.request('GET', p),
    post: (p, body = {}) => b.request('POST', p, body),
    put: (p, body = {}) => b.request('PUT', p, body),
    patch: (p, body = {}) => b.request('PATCH', p, body),
    listen() { b.startEvents((type, data) => events.push({ type, data, at: Date.now() })); return d; },
    of: (type) => events.filter((e) => e.type === type),
    async waitEvent(pred, timeout = 15000, what = 'evento') {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        const hit = events.find(pred);
        if (hit) return hit;
        await sleep(100);
      }
      throw new Error(`timeout esperando ${what} em ${label}; recebidos: ${JSON.stringify(events.map((e) => [e.type, e.data.ride?.status ?? e.data.offer_id ?? '']))}`);
    },
    close: () => b.close(),
  };
  return d;
}

export async function waitFor(fn, timeout = 15000, what = 'condição') {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(150);
  }
  throw new Error(`timeout esperando ${what}${last ? ` (${last.message})` : ''}`);
}

const COLLECTIONS = ['meta', 'config', 'setup_claims', 'uids', 'users', 'logins', 'settings', 'clock', 'counters',
  'driver_state', 'rides', 'nurse_active', 'offers'];

async function firestoreEmpty() {
  for (const c of COLLECTIONS) {
    const r = await fetch(`http://${FS_HOST}/v1/projects/${PROJECT}/databases/(default)/documents/${c}?pageSize=1`, { headers: { Authorization: 'Bearer owner' } });
    if (r.ok && (await r.json()).documents?.length) return false;
  }
  return true;
}

/**
 * Limpa o Firestore e o Auth dos emuladores. O emulador pode responder 499 ("cancelado") ao apagar muita coisa de
 * uma vez e deixar o apagamento pela metade; por isso confere o resultado e repete até as coleções ficarem vazias.
 */
export async function resetEmulators() {
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`http://${FS_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
    if (r.ok && await firestoreEmpty()) break;
    if (i === 19) throw new Error(`não consegui limpar o emulador do Firestore (último status ${r.status})`);
    await sleep(300);
  }
  const a = await fetch(`http://${AUTH_HOST}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });
  if (!a.ok) throw new Error(`não consegui limpar o emulador do Auth (${a.status})`);
}

/** Grava um documento simples ignorando as regras (como o dono do projeto faria no console). */
export async function ownerWrite(path, obj) {
  const val = (v) => (typeof v === 'number' ? { integerValue: String(v) } : typeof v === 'boolean' ? { booleanValue: v } : { stringValue: String(v) });
  const fields = Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, val(v)]));
  const r = await fetch(`http://${FS_HOST}/v1/projects/${PROJECT}/databases/(default)/documents/${path}`, {
    method: 'PATCH', headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }, body: JSON.stringify({ fields }),
  });
  if (!r.ok) throw new Error(`ownerWrite ${path}: ${r.status} ${await r.text()}`);
}
