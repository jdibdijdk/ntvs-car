import { Router } from 'express';
import { db, getSettings, setSettings, tx } from '../db.js';
import { requireRole, hashPassword, generateTempPassword, destroyUserSessions, publicUser } from '../auth.js';
import { HttpError, cleanText, intParam, isLat, isLng, isNum } from '../util.js';
import { adminCompleteRide, cancelRide, declineOffer, getRide, pendingOfferForDriver, rideView } from '../rides.js';
import { publicConfig } from './auth.js';

export const router = Router();
router.use('/admin', requireRole('admin'));

const ROLES = ['admin', 'nurse', 'driver'];
const LOGIN_RE = /^[a-z0-9][a-z0-9._@+-]{2,59}$/;

/* ───────────── Usuários ───────────── */

router.get('/admin/users', (req, res) => {
  const where = [], args = [];
  if (ROLES.includes(req.query.role)) { where.push('u.role=?'); args.push(req.query.role); }
  if (req.query.active === '0' || req.query.active === '1') { where.push('u.active=?'); args.push(Number(req.query.active)); }
  const q = cleanText(String(req.query.q || ''), 60);
  if (q) { where.push("(u.name LIKE ? ESCAPE '\\' OR u.login LIKE ? ESCAPE '\\')"); const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`; args.push(like, like); }
  const rows = db.prepare(`
    SELECT u.*, ds.available AS d_available, ds.loc_at AS d_loc_at,
      (SELECT COUNT(*) FROM rides r WHERE r.nurse_id=u.id OR r.driver_id=u.id) AS rides_count
    FROM users u LEFT JOIN driver_state ds ON ds.user_id=u.id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY u.active DESC, u.name COLLATE NOCASE LIMIT 500`).all(...args);
  res.json({
    users: rows.map((u) => ({ ...publicUser(u), rides_count: u.rides_count, available: !!u.d_available, loc_at: u.d_loc_at })),
  });
});

function userFields(b, { partial = false } = {}) {
  const out = {};
  if (!partial || b.name !== undefined) {
    out.name = cleanText(b.name, 80);
    if (out.name.length < 2) throw new HttpError(400, 'invalid_name', 'Informe o nome completo.');
  }
  if (!partial || b.phone !== undefined) out.phone = cleanText(b.phone, 30);
  if (!partial || b.vehicle_model !== undefined) out.vehicle_model = cleanText(b.vehicle_model, 60);
  if (!partial || b.vehicle_plate !== undefined) out.vehicle_plate = cleanText(b.vehicle_plate, 12).toUpperCase();
  return out;
}

router.post('/admin/users', async (req, res) => {
  const b = req.body || {};
  const login = cleanText(b.login, 60).toLowerCase();
  if (!LOGIN_RE.test(login)) throw new HttpError(400, 'invalid_login', 'Usuário inválido. Use de 3 a 60 caracteres: letras, números, ponto, hífen ou @.');
  if (!ROLES.includes(b.role)) throw new HttpError(400, 'invalid_role', 'Escolha o perfil do usuário.');
  const f = userFields(b);
  if (b.role === 'driver' && !f.vehicle_plate) throw new HttpError(400, 'invalid_plate', 'Informe a placa do veículo do motorista.');
  if (b.role !== 'driver') { f.vehicle_model = ''; f.vehicle_plate = ''; }
  if (db.prepare('SELECT 1 FROM users WHERE login=?').get(login)) throw new HttpError(409, 'login_taken', 'Já existe um usuário com este login.');
  const temp = typeof b.password === 'string' && b.password.length >= 8 ? b.password : generateTempPassword();
  const info = db.prepare(`INSERT INTO users(login,name,role,phone,vehicle_model,vehicle_plate,password_hash,must_change_password,active,created_at) VALUES (?,?,?,?,?,?,?,1,1,?)`)
    .run(login, f.name, b.role, f.phone, f.vehicle_model, f.vehicle_plate, await hashPassword(temp), Date.now());
  const id = Number(info.lastInsertRowid);
  if (b.role === 'driver') db.prepare('INSERT OR IGNORE INTO driver_state(user_id, available, updated_at) VALUES (?,0,?)').run(id, Date.now());
  res.status(201).json({ user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(id)), temp_password: temp });
});

router.patch('/admin/users/:id', (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!u) throw new HttpError(404, 'not_found', 'Usuário não encontrado.');
  const b = req.body || {};
  const f = userFields(b, { partial: true });
  if (u.role !== 'driver') { delete f.vehicle_model; delete f.vehicle_plate; }
  if (u.role === 'driver' && f.vehicle_plate !== undefined && !f.vehicle_plate) throw new HttpError(400, 'invalid_plate', 'Informe a placa do veículo.');
  if (b.active !== undefined) {
    const active = b.active ? 1 : 0;
    if (!active) {
      if (id === req.user.id) throw new HttpError(400, 'self_deactivate', 'Você não pode desativar a própria conta.');
      if (u.role === 'admin' && db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin' AND active=1 AND id<>?").get(id).c === 0) {
        throw new HttpError(400, 'last_admin', 'Mantenha ao menos um administrador ativo.');
      }
      if (db.prepare("SELECT 1 FROM rides WHERE (nurse_id=? OR driver_id=?) AND status IN ('accepted','in_progress')").get(id, id)) {
        throw new HttpError(409, 'has_active_ride', 'Este usuário tem uma corrida em andamento. Conclua ou cancele a corrida antes de desativar.');
      }
    }
    f.active = active;
  }
  const keys = Object.keys(f);
  if (keys.length) {
    tx(() => {
      db.prepare(`UPDATE users SET ${keys.map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...keys.map((k) => f[k]), id);
      if (f.active === 0) {
        destroyUserSessions(id);
        db.prepare('UPDATE driver_state SET available=0 WHERE user_id=?').run(id);
        db.prepare("UPDATE rides SET status='cancelled', cancelled_at=?, cancelled_by='admin', cancel_reason='Usuário desativado' WHERE nurse_id=? AND status='searching'").run(Date.now(), id);
      }
    });
    if (f.active === 0 && u.role === 'driver') {
      const o = pendingOfferForDriver(id);
      if (o) declineOffer(u, o.id, 'unavailable');
    }
  }
  res.json({ user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(id)) });
});

router.post('/admin/users/:id/reset-password', async (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!u) throw new HttpError(404, 'not_found', 'Usuário não encontrado.');
  const temp = generateTempPassword();
  db.prepare('UPDATE users SET password_hash=?, must_change_password=1 WHERE id=?').run(await hashPassword(temp), id);
  destroyUserSessions(id);
  res.json({ temp_password: temp });
});

/* ───────────── Corridas ───────────── */

const STATUSES = ['searching', 'accepted', 'in_progress', 'completed', 'cancelled', 'no_driver'];

function rideFilters(q) {
  const where = [], args = [];
  const from = Number(q.from), to = Number(q.to);
  if (isNum(from) && from > 0) { where.push('r.requested_at >= ?'); args.push(from); }
  if (isNum(to) && to > 0) { where.push('r.requested_at < ?'); args.push(to); }
  if (STATUSES.includes(q.status)) { where.push('r.status=?'); args.push(q.status); }
  if (Number(q.driver_id) > 0) { where.push('r.driver_id=?'); args.push(Number(q.driver_id)); }
  if (Number(q.nurse_id) > 0) { where.push('r.nurse_id=?'); args.push(Number(q.nurse_id)); }
  const text = cleanText(String(q.q || ''), 60);
  if (text) {
    const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
    where.push(`(n.name LIKE ? ESCAPE '\\' OR d.name LIKE ? ESCAPE '\\' OR r.origin_address LIKE ? ESCAPE '\\' OR r.dest_address LIKE ? ESCAPE '\\' OR d.vehicle_plate LIKE ? ESCAPE '\\')`);
    args.push(like, like, like, like, like);
  }
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

const RIDE_SELECT = `SELECT r.*, n.name AS nurse_name, d.name AS driver_name, d.vehicle_model, d.vehicle_plate
  FROM rides r JOIN users n ON n.id=r.nurse_id LEFT JOIN users d ON d.id=r.driver_id`;

const listRow = (r) => ({
  id: r.id, status: r.status, requested_at: r.requested_at, accepted_at: r.accepted_at, started_at: r.started_at, completed_at: r.completed_at,
  nurse_id: r.nurse_id, nurse_name: r.nurse_name, driver_id: r.driver_id, driver_name: r.driver_name,
  vehicle_model: r.vehicle_model, vehicle_plate: r.vehicle_plate,
  origin_address: r.origin_address, dest_address: r.dest_address, dest_is_ntvs: !!r.dest_is_ntvs,
  distance_m: r.distance_m, distance_source: r.distance_source, est_distance_m: r.est_distance_m,
  duration_s: r.completed_at && r.started_at ? Math.round((r.completed_at - r.started_at) / 1000) : null,
  response_s: r.accepted_at ? Math.round((r.accepted_at - r.requested_at) / 1000) : null,
  cancelled_by: r.cancelled_by, completed_by: r.completed_by,
});

router.get('/admin/rides', (req, res) => {
  const { sql, args } = rideFilters(req.query);
  const limit = intParam(req.query.limit, 25, 1, 100);
  const offset = intParam(req.query.offset, 0, 0, 1_000_000);
  const total = db.prepare(`SELECT COUNT(*) c FROM rides r JOIN users n ON n.id=r.nurse_id LEFT JOIN users d ON d.id=r.driver_id ${sql}`).get(...args).c;
  const rows = db.prepare(`${RIDE_SELECT} ${sql} ORDER BY r.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  res.json({ total, rides: rows.map(listRow) });
});

router.get('/admin/rides.csv', (req, res) => {
  const { sql, args } = rideFilters(req.query);
  const tz = intParam(req.query.tz, 0, -840, 840) * 60_000;
  const rows = db.prepare(`${RIDE_SELECT} ${sql} ORDER BY r.id DESC LIMIT 20000`).all(...args).map(listRow);
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (ms) => { if (!ms) return ''; const d = new Date(ms + tz); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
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
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="corridas-ntvs-car.csv"' });
  res.send('﻿' + lines.join('\r\n'));
});

router.get('/admin/rides/:id', (req, res) => {
  const r = getRide(Number(req.params.id));
  if (!r) throw new HttpError(404, 'not_found', 'Corrida não encontrada.');
  let points = db.prepare('SELECT lat,lng,phase,ts FROM ride_points WHERE ride_id=? ORDER BY ts, id').all(r.id);
  if (points.length > 1500) { const step = Math.ceil(points.length / 1500); points = points.filter((_, i) => i % step === 0 || i === points.length - 1); }
  const offers = db.prepare(`SELECT o.id, o.driver_id, u.name AS driver_name, o.status, o.distance_m, o.offered_at, o.responded_at, o.round
    FROM ride_offers o JOIN users u ON u.id=o.driver_id WHERE o.ride_id=? ORDER BY o.id`).all(r.id);
  res.json({ ride: rideView(r, req.user), points, offers });
});

router.post('/admin/rides/:id/cancel', (req, res) => {
  res.json({ ride: rideView(cancelRide('admin', req.user, Number(req.params.id), cleanText(req.body?.reason, 200)), req.user) });
});
router.post('/admin/rides/:id/complete', (req, res) => {
  res.json({ ride: rideView(adminCompleteRide(Number(req.params.id)), req.user) });
});

/* ───────────── Painel ───────────── */

router.get('/admin/stats', (req, res) => {
  const from = Number(req.query.from) || 0;
  const to = Number(req.query.to) || Date.now() + 86400_000;
  const tzSec = intParam(req.query.tz, 0, -840, 840) * 60;
  const range = 'r.requested_at >= ? AND r.requested_at < ?';
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const row of db.prepare(`SELECT status, COUNT(*) c FROM rides r WHERE ${range} GROUP BY status`).all(from, to)) byStatus[row.status] = row.c;
  const agg = db.prepare(`SELECT
      AVG(CASE WHEN accepted_at IS NOT NULL THEN accepted_at - requested_at END) AS avg_response_ms,
      AVG(CASE WHEN status='completed' AND started_at IS NOT NULL THEN completed_at - started_at END) AS avg_duration_ms,
      SUM(CASE WHEN status='completed' THEN distance_m ELSE 0 END) AS total_distance_m
    FROM rides r WHERE ${range}`).get(from, to);
  const offers = db.prepare(`SELECT
      SUM(CASE WHEN o.status='accepted' THEN 1 ELSE 0 END) AS accepted,
      SUM(CASE WHEN o.status IN ('accepted','declined','expired','released') THEN 1 ELSE 0 END) AS answered
    FROM ride_offers o WHERE o.offered_at >= ? AND o.offered_at < ?`).get(from, to);
  const daily = db.prepare(`SELECT strftime('%Y-%m-%d', r.requested_at/1000 + ?, 'unixepoch') AS day,
      COUNT(*) AS total, SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed
    FROM rides r WHERE ${range} GROUP BY day ORDER BY day`).all(tzSec, from, to);
  const drivers = db.prepare(`SELECT d.id, d.name, d.vehicle_plate,
      SUM(CASE WHEN r.status='completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN r.status='completed' THEN COALESCE(r.distance_m,0) ELSE 0 END) AS distance_m,
      AVG(CASE WHEN r.status='completed' AND r.started_at IS NOT NULL THEN r.completed_at - r.started_at END) AS avg_duration_ms
    FROM rides r JOIN users d ON d.id=r.driver_id WHERE ${range} GROUP BY d.id ORDER BY completed DESC, d.name LIMIT 50`).all(from, to);
  const nurses = db.prepare(`SELECT n.id, n.name, COUNT(*) AS total,
      SUM(CASE WHEN r.status='completed' THEN 1 ELSE 0 END) AS completed
    FROM rides r JOIN users n ON n.id=r.nurse_id WHERE ${range} GROUP BY n.id ORDER BY total DESC, n.name LIMIT 50`).all(from, to);
  const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
  res.json({
    total, by_status: byStatus,
    avg_response_s: agg.avg_response_ms != null ? Math.round(agg.avg_response_ms / 1000) : null,
    avg_duration_s: agg.avg_duration_ms != null ? Math.round(agg.avg_duration_ms / 1000) : null,
    total_distance_m: Math.round(agg.total_distance_m || 0),
    acceptance_rate: offers.answered ? offers.accepted / offers.answered : null,
    daily, drivers, nurses,
    ntvs_configured: publicConfig().ntvs.configured,
  });
});

router.get('/admin/live', (_req, res) => {
  const drivers = db.prepare(`SELECT u.id, u.name, u.vehicle_model, u.vehicle_plate, ds.available, ds.lat, ds.lng, ds.loc_at, ds.heading,
      EXISTS (SELECT 1 FROM rides r WHERE r.driver_id=u.id AND r.status IN ('accepted','in_progress')) AS busy
    FROM users u LEFT JOIN driver_state ds ON ds.user_id=u.id WHERE u.role='driver' AND u.active=1 ORDER BY u.name COLLATE NOCASE`).all();
  const rides = db.prepare("SELECT * FROM rides WHERE status IN ('searching','accepted','in_progress') ORDER BY id DESC").all();
  res.json({
    drivers: drivers.map((d) => ({ ...d, available: !!d.available, busy: !!d.busy })),
    rides: rides.map((r) => rideView(r, req_admin)),
  });
});
const req_admin = { role: 'admin', id: 0 };

/* ───────────── Ajustes do sistema ───────────── */

router.get('/admin/settings', (_req, res) => res.json({ settings: getSettings() }));

router.put('/admin/settings', (req, res) => {
  const b = req.body || {};
  const patch = {};
  const range = (k, min, max, label) => {
    if (b[k] === undefined) return;
    const n = Number(b[k]);
    if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, 'invalid_setting', `${label}: informe um valor entre ${min} e ${max}.`);
    patch[k] = Math.round(n);
  };
  range('offer_timeout_sec', 10, 120, 'Tempo para o motorista responder');
  range('search_timeout_sec', 30, 900, 'Tempo total de busca');
  range('arrival_radius_m', 30, 2000, 'Raio de chegada');
  range('location_max_age_sec', 60, 3600, 'Idade máxima da localização');
  if (b.ntvs_name !== undefined) { patch.ntvs_name = cleanText(b.ntvs_name, 120); if (patch.ntvs_name.length < 3) throw new HttpError(400, 'invalid_setting', 'Informe o nome do local.'); }
  if (b.ntvs_short !== undefined) patch.ntvs_short = cleanText(b.ntvs_short, 12) || 'NTVS';
  if (b.ntvs_address !== undefined) patch.ntvs_address = cleanText(b.ntvs_address, 240);
  if (b.ntvs_lat !== undefined || b.ntvs_lng !== undefined) {
    if (b.ntvs_lat === null && b.ntvs_lng === null) { patch.ntvs_lat = null; patch.ntvs_lng = null; }
    else if (isLat(b.ntvs_lat) && isLng(b.ntvs_lng)) { patch.ntvs_lat = b.ntvs_lat; patch.ntvs_lng = b.ntvs_lng; }
    else throw new HttpError(400, 'invalid_setting', 'Localização do NTVS inválida. Marque o ponto no mapa.');
  }
  if (Object.keys(patch).length) setSettings(patch);
  res.json({ settings: getSettings() });
});
