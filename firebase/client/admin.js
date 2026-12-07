// Administração (porta de server/routes/admin.js): usuários, corridas, painel, mapa ao vivo e ajustes.
// Sem servidor não há SQL: listas e estatísticas são calculadas aqui, a partir de uma janela de corridas
// (por data) lida do Firestore e guardada em memória por alguns segundos.
import {
  runTransaction, writeBatch, getDoc, getDocs, setDoc, query, where, orderBy, limit, collection, getCountFromServer, serverTimestamp,
} from 'firebase/firestore';
import { cleanText, isLat, isLng, isNum } from '../../server/util.js';
import { LOGIN_RE, createAuthAccount, generateTempPassword, makeEmail } from './auth.js';
import { ACTIVE, data, dropSettingsCache, getSettings, ms } from './context.js';
import { cancelRide, getRideDoc, viewRide } from './rides.js';
import { listRow, publicUser, rideView } from './views.js';

const ROLES = ['admin', 'nurse', 'driver'];
const STATUSES = ['searching', 'accepted', 'in_progress', 'completed', 'cancelled', 'no_driver'];
const ADMIN_VIEW = { role: 'admin', id: 0 };
const WINDOW_CAP = 1000;

const intParam = (v, def, min, max) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const nameCmp = (a, b) => String(a.name).localeCompare(String(b.name), 'pt-BR', { sensitivity: 'base' });

/* ───────────── usuários ───────────── */

function userFields(ctx, b, { partial = false } = {}) {
  const out = {};
  if (!partial || b.name !== undefined) {
    out.name = cleanText(b.name, 80);
    if (out.name.length < 2) throw ctx.fail(400, 'invalid_name', 'Informe o nome completo.');
  }
  if (!partial || b.phone !== undefined) out.phone = cleanText(b.phone, 30);
  if (!partial || b.vehicle_model !== undefined) out.vehicle_model = cleanText(b.vehicle_model, 60);
  if (!partial || b.vehicle_plate !== undefined) out.vehicle_plate = cleanText(b.vehicle_plate, 12).toUpperCase();
  return out;
}

async function countRides(ctx, col, id) {
  try { return (await getCountFromServer(query(collection(ctx.db, 'rides'), where(col, '==', id)))).data().count; } catch { return 0; }
}

export async function listUsers(ctx, q) {
  const [us, ds] = await Promise.all([getDocs(collection(ctx.db, 'users')), getDocs(collection(ctx.db, 'driver_state'))]);
  const dstate = new Map(ds.docs.map((d) => [Number(d.id), data(d)]));
  let rows = us.docs.map((d) => data(d));
  if (ROLES.includes(q.role)) rows = rows.filter((u) => u.role === q.role);
  if (q.active === '0' || q.active === '1') rows = rows.filter((u) => !!u.active === (q.active === '1'));
  const text = cleanText(String(q.q || ''), 60).toLowerCase();
  if (text) rows = rows.filter((u) => u.name.toLowerCase().includes(text) || u.login.toLowerCase().includes(text));
  rows.sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || nameCmp(a, b));
  rows = rows.slice(0, 500);
  const counts = await Promise.all(rows.map((u) => (u.role === 'nurse' ? countRides(ctx, 'nurse_id', u.id) : u.role === 'driver' ? countRides(ctx, 'driver_id', u.id) : 0)));
  return {
    users: rows.map((u, i) => ({
      ...publicUser(u), rides_count: counts[i], available: !!dstate.get(u.id)?.available, loc_at: ms(dstate.get(u.id)?.loc_at),
    })),
  };
}

export async function createUser(ctx, b = {}) {
  const login = cleanText(b.login, 60).toLowerCase();
  if (!LOGIN_RE.test(login)) throw ctx.fail(400, 'invalid_login', 'Usuário inválido. Use de 3 a 60 caracteres: letras, números, ponto, hífen ou @.');
  if (!ROLES.includes(b.role)) throw ctx.fail(400, 'invalid_role', 'Escolha o perfil do usuário.');
  const f = userFields(ctx, b);
  if (b.role === 'driver' && !f.vehicle_plate) throw ctx.fail(400, 'invalid_plate', 'Informe a placa do veículo do motorista.');
  if (b.role !== 'driver') { f.vehicle_model = ''; f.vehicle_plate = ''; }
  if ((await getDoc(ctx.ref.login(login))).exists()) throw ctx.fail(409, 'login_taken', 'Já existe um usuário com este login.');
  const temp = typeof b.password === 'string' && b.password.length >= 8 ? b.password : generateTempPassword();
  const email = makeEmail(ctx);
  const uid = await createAuthAccount(ctx, email, temp);
  let id;
  await runTransaction(ctx.db, async (tx) => {
    const [c, taken] = await Promise.all([tx.get(ctx.ref.counter('users')), tx.get(ctx.ref.login(login))]);
    if (taken.exists()) {
      // O SDK repete a transação se a resposta da confirmação se perde (rede instável) mesmo com a gravação feita: se o
      // login aponta para o e-mail sorteado nesta chamada, a tentativa anterior valeu — não é um conflito de verdade.
      if (taken.data().email === email) { id = taken.data().userId; return; }
      throw ctx.fail(409, 'login_taken', 'Já existe um usuário com este login.');
    }
    id = (c.exists() ? c.data().n : 1) + 1;
    tx.set(ctx.ref.counter('users'), { n: id });
    tx.set(ctx.ref.user(id), {
      id, login, name: f.name, role: b.role, phone: f.phone, vehicle_model: f.vehicle_model, vehicle_plate: f.vehicle_plate,
      must_change_password: true, active: true, created_at: serverTimestamp(), last_login_at: null, auth_uid: uid, email,
    });
    tx.set(ctx.ref.uid(uid), { userId: id, role: b.role, active: true });
    tx.set(ctx.ref.login(login), { userId: id, email });
    if (b.role === 'driver') {
      tx.set(ctx.ref.driver(id), {
        available: false, lat: null, lng: null, accuracy: null, heading: null, speed: null, loc_at: null, updated_at: serverTimestamp(),
        ride_id: null, pending_offer: null, name: f.name, vehicle_model: f.vehicle_model, vehicle_plate: f.vehicle_plate,
      });
    }
  });
  const u = data(await getDoc(ctx.ref.user(id)));
  return { user: publicUser(u), temp_password: temp };
}

export async function patchUser(ctx, id, b = {}) {
  const us = await getDoc(ctx.ref.user(id));
  if (!us.exists()) throw ctx.fail(404, 'not_found', 'Usuário não encontrado.');
  const u = data(us);
  const f = userFields(ctx, b, { partial: true });
  if (u.role !== 'driver') { delete f.vehicle_model; delete f.vehicle_plate; }
  if (u.role === 'driver' && f.vehicle_plate !== undefined && !f.vehicle_plate) throw ctx.fail(400, 'invalid_plate', 'Informe a placa do veículo.');
  let deactivating = false;
  if (b.active !== undefined) {
    const active = !!b.active;
    if (!active) {
      if (id === ctx.user.id) throw ctx.fail(400, 'self_deactivate', 'Você não pode desativar a própria conta.');
      if (u.role === 'admin' && u.active) {
        const admins = await getDocs(query(collection(ctx.db, 'users'), where('role', '==', 'admin'), where('active', '==', true)));
        if (!admins.docs.some((d) => Number(d.id) !== id)) throw ctx.fail(400, 'last_admin', 'Mantenha ao menos um administrador ativo.');
      }
      const col = u.role === 'driver' ? 'driver_id' : 'nurse_id';
      const busy = await getDocs(query(collection(ctx.db, 'rides'), where(col, '==', id), where('status', 'in', ['accepted', 'in_progress']), limit(1)));
      if (!busy.empty) throw ctx.fail(409, 'has_active_ride', 'Este usuário tem uma corrida em andamento. Conclua ou cancele a corrida antes de desativar.');
      deactivating = u.active;
    }
    f.active = active;
  }
  if (!Object.keys(f).length) return { user: publicUser(u) };

  if (deactivating) {
    // Corridas ainda "procurando" da enfermagem e oferta pendente do motorista são encerradas antes de desativar.
    if (u.role === 'nurse') {
      const open = await getDocs(query(collection(ctx.db, 'rides'), where('nurse_id', '==', id), where('status', '==', 'searching')));
      for (const d of open.docs) await cancelRide(ctx, 'admin', Number(d.id), 'Usuário desativado').catch(() => {});
    }
    if (u.role === 'driver') {
      const ds = data(await getDoc(ctx.ref.driver(id)));
      if (ds?.pending_offer) await closeDriverOffer(ctx, id, ds.pending_offer).catch(() => {});
    }
  }

  const b2 = writeBatch(ctx.db);
  b2.update(ctx.ref.user(id), f);
  if (f.active !== undefined && u.auth_uid) b2.update(ctx.ref.uid(u.auth_uid), { active: f.active });
  if (u.role === 'driver') {
    const ds = await getDoc(ctx.ref.driver(id));
    if (ds.exists()) {
      const up = {};
      if (f.name !== undefined) up.name = f.name;
      if (f.vehicle_model !== undefined) up.vehicle_model = f.vehicle_model;
      if (f.vehicle_plate !== undefined) up.vehicle_plate = f.vehicle_plate;
      if (f.active === false) up.available = false;
      if (Object.keys(up).length) b2.update(ctx.ref.driver(id), up);
    }
  }
  await b2.commit();
  return { user: publicUser(data(await getDoc(ctx.ref.user(id)))) };
}

/** Recusa, em nome do motorista, a oferta pendente dele (usado ao desativar a conta). */
async function closeDriverOffer(ctx, driverId, offerId) {
  await runTransaction(ctx.db, async (tx) => {
    const os = await tx.get(ctx.ref.offer(offerId));
    const o = os.data();
    if (!o || o.status !== 'pending') return;
    const rs = await tx.get(ctx.ref.ride(o.ride_id));
    tx.update(ctx.ref.offer(offerId), { status: 'declined', responded_at: serverTimestamp() });
    if (rs.data()?.current_offer?.id === offerId) tx.update(ctx.ref.ride(o.ride_id), { current_offer: null });
    tx.update(ctx.ref.driver(driverId), { pending_offer: null });
  });
}

/**
 * Redefinir senha: o Firebase não deixa o administrador trocar a senha de outra conta sem servidor.
 * Então a pessoa ganha uma NOVA conta de autenticação (mesmo usuário), a antiga perde o acesso e a senha provisória vale uma vez.
 */
export async function resetPassword(ctx, id) {
  if (id === ctx.user.id) throw ctx.fail(400, 'self_reset', 'Para trocar a própria senha, use Ajustes › Alterar senha.');
  const us = await getDoc(ctx.ref.user(id));
  if (!us.exists()) throw ctx.fail(404, 'not_found', 'Usuário não encontrado.');
  const u = data(us);
  const temp = generateTempPassword();
  const email = makeEmail(ctx);
  const uid = await createAuthAccount(ctx, email, temp);
  const b = writeBatch(ctx.db);
  b.set(ctx.ref.uid(uid), { userId: id, role: u.role, active: !!u.active });
  if (u.auth_uid) b.delete(ctx.ref.uid(u.auth_uid));
  b.set(ctx.ref.login(u.login), { userId: id, email });
  b.update(ctx.ref.user(id), { must_change_password: true, auth_uid: uid, email });
  await b.commit();
  return { temp_password: temp };
}

/* ───────────── corridas ───────────── */

/** Janela de corridas por data (até `cap`), em memória por 20 s: filtros e páginas não leem o Firestore de novo. */
async function ridesWindow(ctx, from, to, cap = WINDOW_CAP) {
  const key = `${from || 0}|${to || 0}|${cap}`;
  const c = ctx.cache.window;
  if (c && c.key === key && Date.now() - c.at < 20_000) return c.rows;
  const cons = [];
  if (isNum(from) && from > 0) cons.push(where('requested_at', '>=', new Date(from)));
  if (isNum(to) && to > 0) cons.push(where('requested_at', '<', new Date(to)));
  cons.push(orderBy('requested_at', 'desc'), limit(cap));
  const qs = await getDocs(query(collection(ctx.db, 'rides'), ...cons));
  const rows = qs.docs.map((d) => data(d));
  ctx.cache.window = { key, at: Date.now(), rows };
  return rows;
}

function filterRides(rows, q) {
  let out = rows;
  if (STATUSES.includes(q.status)) out = out.filter((r) => r.status === q.status);
  if (Number(q.driver_id) > 0) out = out.filter((r) => r.driver_id === Number(q.driver_id));
  if (Number(q.nurse_id) > 0) out = out.filter((r) => r.nurse_id === Number(q.nurse_id));
  const text = cleanText(String(q.q || ''), 60).toLowerCase();
  if (text) {
    out = out.filter((r) => [r.nurse_name, r.driver?.name, r.origin_address, r.dest_address, r.driver?.vehicle_plate]
      .some((v) => String(v || '').toLowerCase().includes(text)));
  }
  return out;
}

export async function adminRides(ctx, q) {
  const rows = filterRides(await ridesWindow(ctx, Number(q.from), Number(q.to)), q);
  const lim = intParam(q.limit, 25, 1, 100);
  const offset = intParam(q.offset, 0, 0, 1_000_000);
  return { total: rows.length, rides: rows.slice(offset, offset + lim).map(listRow) };
}

export async function ridesCsv(ctx, q) {
  const rows = filterRides(await ridesWindow(ctx, Number(q.from), Number(q.to), 20_000), q).map(listRow);
  const tz = intParam(q.tz, 0, -840, 840) * 60_000;
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (t) => { if (!t) return ''; const d = new Date(t + tz); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
  const label = { searching: 'Procurando', accepted: 'Aceita', in_progress: 'Em andamento', completed: 'Concluída', cancelled: 'Cancelada', no_driver: 'Sem motorista' };
  // Neutraliza fórmulas (=, +, -, @) para evitar injeção de CSV ao abrir no Excel/Sheets.
  const cell = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['ID', 'Status', 'Solicitada em', 'Aceita em', 'Iniciada em', 'Concluída em', 'Enfermagem', 'Motorista', 'Veículo', 'Placa', 'Origem', 'Destino',
    'Distância (km)', 'Origem da distância', 'Duração (min)', 'Tempo até aceite (s)', 'Encerrada por'];
  const lines = [head.join(';')];
  for (const r of rows) {
    lines.push([
      r.id, label[r.status], fmt(r.requested_at), fmt(r.accepted_at), fmt(r.started_at), fmt(r.completed_at), r.nurse_name, r.driver_name, r.vehicle_model, r.vehicle_plate,
      r.origin_address, r.dest_address, r.distance_m != null ? (r.distance_m / 1000).toFixed(2).replace('.', ',') : '',
      r.distance_source === 'gps' ? 'GPS' : r.distance_source === 'estimate' ? 'Estimativa' : '',
      r.duration_s != null ? (r.duration_s / 60).toFixed(1).replace('.', ',') : '', r.response_s ?? '',
      r.cancelled_by ? `Cancelada (${r.cancelled_by === 'nurse' ? 'enfermagem' : 'administração'})` : r.completed_by === 'admin' ? 'Administração' : r.completed_by ? 'Motorista' : '',
    ].map(cell).join(';'));
  }
  return { text: '﻿' + lines.join('\r\n'), filename: 'corridas-ntvs-car.csv', type: 'text/csv;charset=utf-8' };
}

export async function adminRideDetail(ctx, id) {
  const r = await getRideDoc(ctx, id);
  if (!r) throw ctx.fail(404, 'not_found', 'Corrida não encontrada.');
  const [ps, os] = await Promise.all([
    getDocs(collection(ctx.db, 'rides', String(id), 'points')),
    getDocs(query(collection(ctx.db, 'offers'), where('ride_id', '==', id))),
  ]);
  let points = ps.docs.flatMap((d) => d.data().pts || []).sort((a, b) => a.ts - b.ts).map((p) => ({ lat: p.lat, lng: p.lng, phase: p.ph, ts: p.ts }));
  if (points.length > 1500) { const step = Math.ceil(points.length / 1500); points = points.filter((_, i) => i % step === 0 || i === points.length - 1); }
  const offers = os.docs.map((d) => ({ id: d.id, ...data(d) }))
    .sort((a, b) => a.round - b.round || a.attempt - b.attempt)
    .map((o) => ({
      id: o.id, driver_id: o.driver_id, driver_name: o.driver_name, status: o.status, distance_m: o.distance_m,
      offered_at: ms(o.offered_at), responded_at: ms(o.responded_at), round: o.round,
    }));
  return { ride: await viewRide(ctx, r, ADMIN_VIEW), points, offers };
}

/* ───────────── painel ───────────── */

export async function adminStats(ctx, q) {
  const from = Number(q.from) || 0;
  const to = Number(q.to) || Date.now() + 86_400_000;
  const tzSec = intParam(q.tz, 0, -840, 840) * 60;
  const rows = await ridesWindow(ctx, from, to, 5000);
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const r of rows) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const resp = rows.filter((r) => r.accepted_at).map((r) => ms(r.accepted_at) - ms(r.requested_at));
  const completed = rows.filter((r) => r.status === 'completed');
  const dur = completed.filter((r) => r.started_at && r.completed_at).map((r) => ms(r.completed_at) - ms(r.started_at));
  const totalDistance = completed.reduce((a, r) => a + (r.distance_m || 0), 0);

  let accepted = 0, answered = 0;
  try {
    const os = await getDocs(query(collection(ctx.db, 'offers'), where('offered_at', '>=', new Date(from)), where('offered_at', '<', new Date(to))));
    for (const d of os.docs) {
      const st = d.data().status;
      if (st === 'accepted') accepted++;
      if (['accepted', 'declined', 'expired', 'released'].includes(st)) answered++;
    }
  } catch { /* taxa de aceite fica em branco */ }

  const days = new Map();
  for (const r of rows) {
    const day = new Date(ms(r.requested_at) + tzSec * 1000).toISOString().slice(0, 10);
    const e = days.get(day) || { day, total: 0, completed: 0 };
    e.total++; if (r.status === 'completed') e.completed++;
    days.set(day, e);
  }
  const drv = new Map();
  for (const r of rows) {
    if (!r.driver_id) continue;
    const e = drv.get(r.driver_id) || { id: r.driver_id, name: r.driver?.name || '', vehicle_plate: r.driver?.vehicle_plate || '', completed: 0, distance_m: 0, durs: [] };
    if (r.status === 'completed') {
      e.completed++; e.distance_m += r.distance_m || 0;
      if (r.started_at && r.completed_at) e.durs.push(ms(r.completed_at) - ms(r.started_at));
    }
    drv.set(r.driver_id, e);
  }
  const nur = new Map();
  for (const r of rows) {
    const e = nur.get(r.nurse_id) || { id: r.nurse_id, name: r.nurse_name, total: 0, completed: 0 };
    e.total++; if (r.status === 'completed') e.completed++;
    nur.set(r.nurse_id, e);
  }
  const s = await getSettings(ctx);
  return {
    total: rows.length, by_status: byStatus,
    avg_response_s: resp.length ? Math.round(avg(resp) / 1000) : null,
    avg_duration_s: dur.length ? Math.round(avg(dur) / 1000) : null,
    total_distance_m: Math.round(totalDistance),
    acceptance_rate: answered ? accepted / answered : null,
    daily: [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)),
    drivers: [...drv.values()].map(({ durs, ...d }) => ({ ...d, avg_duration_ms: durs.length ? avg(durs) : null }))
      .sort((a, b) => b.completed - a.completed || nameCmp(a, b)).slice(0, 50),
    nurses: [...nur.values()].sort((a, b) => b.total - a.total || nameCmp(a, b)).slice(0, 50),
    ntvs_configured: s.ntvs_lat != null && s.ntvs_lng != null,
  };
}

export async function adminLive(ctx) {
  const [us, ds, rs] = await Promise.all([
    getDocs(query(collection(ctx.db, 'users'), where('role', '==', 'driver'))),
    getDocs(collection(ctx.db, 'driver_state')),
    getDocs(query(collection(ctx.db, 'rides'), where('status', 'in', ACTIVE))),
  ]);
  const dstate = new Map(ds.docs.map((d) => [Number(d.id), data(d)]));
  const drivers = us.docs.map((d) => data(d)).filter((u) => u.active).sort(nameCmp).map((u) => {
    const s = dstate.get(u.id);
    return {
      id: u.id, name: u.name, vehicle_model: u.vehicle_model, vehicle_plate: u.vehicle_plate,
      available: !!s?.available, lat: s?.lat ?? null, lng: s?.lng ?? null, loc_at: ms(s?.loc_at), heading: s?.heading ?? null, busy: !!s?.ride_id,
    };
  });
  const rides = rs.docs.map((d) => data(d)).sort((a, b) => b.id - a.id).map((r) => rideView(r, ADMIN_VIEW));
  return { drivers, rides };
}

/* ───────────── ajustes ───────────── */

export async function getAdminSettings(ctx) { return { settings: await getSettings(ctx, { fresh: true }) }; }

export async function putAdminSettings(ctx, b = {}) {
  const patch = {};
  const range = (k, min, max, label) => {
    if (b[k] === undefined) return;
    const n = Number(b[k]);
    if (!Number.isFinite(n) || n < min || n > max) throw ctx.fail(400, 'invalid_setting', `${label}: informe um valor entre ${min} e ${max}.`);
    patch[k] = Math.round(n);
  };
  range('offer_timeout_sec', 10, 120, 'Tempo para o motorista responder');
  range('search_timeout_sec', 30, 900, 'Tempo total de busca');
  range('arrival_radius_m', 30, 2000, 'Raio de chegada');
  range('location_max_age_sec', 60, 3600, 'Idade máxima da localização');
  if (b.ntvs_name !== undefined) { patch.ntvs_name = cleanText(b.ntvs_name, 120); if (patch.ntvs_name.length < 3) throw ctx.fail(400, 'invalid_setting', 'Informe o nome do local.'); }
  if (b.ntvs_short !== undefined) patch.ntvs_short = cleanText(b.ntvs_short, 12) || 'NTVS';
  if (b.ntvs_address !== undefined) patch.ntvs_address = cleanText(b.ntvs_address, 240);
  if (b.ntvs_lat !== undefined || b.ntvs_lng !== undefined) {
    if (b.ntvs_lat === null && b.ntvs_lng === null) { patch.ntvs_lat = null; patch.ntvs_lng = null; }
    else if (isLat(b.ntvs_lat) && isLng(b.ntvs_lng)) { patch.ntvs_lat = b.ntvs_lat; patch.ntvs_lng = b.ntvs_lng; }
    else throw ctx.fail(400, 'invalid_setting', 'Localização do NTVS inválida. Marque o ponto no mapa.');
  }
  if (Object.keys(patch).length) { await setDoc(ctx.ref.settings(), patch, { merge: true }); dropSettingsCache(ctx); }
  return { settings: await getSettings(ctx, { fresh: true }) };
}
