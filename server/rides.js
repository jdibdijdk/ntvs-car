// Núcleo do negócio: ciclo de vida da corrida e despacho do motorista mais próximo.
//
//   searching ──(motorista aceita)──▶ accepted ──(inicia)──▶ in_progress ──(chega ao destino)──▶ completed
//       │  ▲                            │
//       │  └──── motorista desiste ─────┘
//       ├──(ninguém aceita no prazo)──▶ no_driver ──(enfermagem tenta de novo)──▶ searching (nova rodada)
//       └──(enfermagem/admin cancela)─▶ cancelled
//
// Ofertas são sequenciais: o motorista disponível mais próximo recebe a oferta; se recusar ou deixar
// expirar, a próxima mais próxima recebe, e assim por diante. Tudo roda em transações síncronas
// (SQLite + Node single-thread), então aceitar/expirar nunca disputam entre si.
import { db, tx, getSettings } from './db.js';
import { haversine, HttpError } from './util.js';
import * as hub from './events.js';
import { pushTo } from './push.js';

const now = () => Date.now();
export const ACTIVE_STATUSES = ['searching', 'accepted', 'in_progress'];
const FINAL = ['completed', 'cancelled', 'no_driver'];

/* ───────────────────────────── consultas ───────────────────────────── */

export const getRide = (id) => db.prepare('SELECT * FROM rides WHERE id=?').get(id);
export const activeRideForNurse = (nurseId) =>
  db.prepare(`SELECT * FROM rides WHERE nurse_id=? AND status IN ('searching','accepted','in_progress') ORDER BY id DESC LIMIT 1`).get(nurseId);
export const activeRideForDriver = (driverId) =>
  db.prepare(`SELECT * FROM rides WHERE driver_id=? AND status IN ('accepted','in_progress') ORDER BY id DESC LIMIT 1`).get(driverId);
export const pendingOfferForDriver = (driverId) =>
  db.prepare(`SELECT * FROM ride_offers WHERE driver_id=? AND status='pending' ORDER BY id DESC LIMIT 1`).get(driverId);
const getOffer = (id) => db.prepare('SELECT * FROM ride_offers WHERE id=?').get(id);
const getDriverState = (id) => db.prepare('SELECT * FROM driver_state WHERE user_id=?').get(id);
const brief = (id) => (id ? db.prepare('SELECT id,name,phone,vehicle_model,vehicle_plate FROM users WHERE id=?').get(id) : null);

/* ───────────────────────────── serialização ───────────────────────────── */

/** Visão JSON da corrida para um observador {id, role}. Dados sensíveis só quando fazem sentido. */
export function rideView(r, viewer) {
  if (!r) return null;
  const isAdmin = viewer.role === 'admin';
  const driverCommitted = r.status === 'accepted' || r.status === 'in_progress' || r.status === 'completed';
  const nurse = brief(r.nurse_id);
  const driver = brief(r.driver_id);
  let driverView = null;
  if (driver) {
    driverView = { id: driver.id, name: driver.name, vehicle_model: driver.vehicle_model, vehicle_plate: driver.vehicle_plate };
    if (isAdmin || viewer.id === driver.id || driverCommitted) driverView.phone = driver.phone;
    if (r.status === 'accepted' || r.status === 'in_progress') {
      const ds = getDriverState(driver.id);
      if (ds?.lat != null) driverView.location = { lat: ds.lat, lng: ds.lng, at: ds.loc_at, heading: ds.heading };
    }
  }
  const attempts = db.prepare('SELECT COUNT(*) c FROM ride_offers WHERE ride_id=? AND round=?').get(r.id, r.round).c;
  return {
    id: r.id,
    status: r.status,
    round: r.round,
    attempts,
    requested_at: r.requested_at,
    search_deadline: r.search_deadline,
    accepted_at: r.accepted_at,
    started_at: r.started_at,
    completed_at: r.completed_at,
    cancelled_at: r.cancelled_at,
    cancelled_by: r.cancelled_by,
    cancel_reason: r.cancel_reason,
    completed_by: r.completed_by,
    origin: { lat: r.origin_lat, lng: r.origin_lng, address: r.origin_address },
    destination: { lat: r.dest_lat, lng: r.dest_lng, address: r.dest_address, is_ntvs: !!r.dest_is_ntvs },
    note: r.note,
    est_distance_m: r.est_distance_m,
    est_duration_s: r.est_duration_s,
    distance_m: r.distance_m,
    distance_source: r.distance_source,
    nurse: nurse && {
      id: nurse.id, name: nurse.name,
      ...(isAdmin || viewer.id === nurse.id || (viewer.role === 'driver' && viewer.id === r.driver_id && driverCommitted) ? { phone: nurse.phone } : {}),
    },
    driver: driverView,
  };
}

function offerView(offer, ride) {
  const nurse = brief(ride.nurse_id);
  return {
    id: offer.id,
    ride_id: ride.id,
    expires_in_ms: Math.max(0, offer.expires_at - now()),
    duration_ms: offer.expires_at - offer.offered_at,
    pickup_distance_m: offer.distance_m,
    trip_distance_m: Math.round(haversine(ride.origin_lat, ride.origin_lng, ride.dest_lat, ride.dest_lng)),
    est_distance_m: ride.est_distance_m,
    est_duration_s: ride.est_duration_s,
    origin: { lat: ride.origin_lat, lng: ride.origin_lng, address: ride.origin_address },
    destination: { lat: ride.dest_lat, lng: ride.dest_lng, address: ride.dest_address, is_ntvs: !!ride.dest_is_ntvs },
    nurse_name: nurse?.name || '',
    note: ride.note,
  };
}

export function driverSnapshot(driverId) {
  const ds = getDriverState(driverId);
  const ride = activeRideForDriver(driverId);
  const offer = pendingOfferForDriver(driverId);
  const offerRide = offer && getRide(offer.ride_id);
  return {
    available: !!ds?.available,
    location: ds?.lat != null ? { lat: ds.lat, lng: ds.lng, accuracy: ds.accuracy, at: ds.loc_at } : null,
    ride: ride ? rideView(ride, { id: driverId, role: 'driver' }) : null,
    offer: offer && offerRide ? offerView(offer, offerRide) : null,
  };
}

/** Empurra o estado atual da corrida a todos os interessados (enfermeiro, motorista, admins). */
export function broadcastRide(rideId, extraUserIds = []) {
  const r = getRide(rideId);
  if (!r) return;
  hub.emit(r.nurse_id, 'ride', { ride: rideView(r, { id: r.nurse_id, role: 'nurse' }) });
  const drivers = new Set(extraUserIds);
  if (r.driver_id) drivers.add(r.driver_id);
  for (const id of drivers) hub.emit(id, 'ride', { ride: rideView(r, { id, role: 'driver' }) });
  hub.emitRole('admin', 'ride', { ride: rideView(r, { role: 'admin' }) });
}

function broadcastDriver(driverId) {
  const u = db.prepare('SELECT id,name FROM users WHERE id=?').get(driverId);
  const ds = getDriverState(driverId);
  if (!u) return;
  hub.emitRole('admin', 'driver', {
    id: u.id, name: u.name, available: !!ds?.available, busy: !!activeRideForDriver(driverId),
    lat: ds?.lat ?? null, lng: ds?.lng ?? null, loc_at: ds?.loc_at ?? null, heading: ds?.heading ?? null,
  });
}

/* ───────────────────────────── despacho ───────────────────────────── */

/** Motoristas elegíveis para a corrida, do mais próximo da origem para o mais distante. */
export function eligibleDrivers(ride) {
  const s = getSettings();
  const minLocAt = now() - s.location_max_age_sec * 1000;
  const rows = db.prepare(`
    SELECT u.id, u.name, ds.lat, ds.lng
    FROM users u JOIN driver_state ds ON ds.user_id = u.id
    WHERE u.role='driver' AND u.active=1 AND ds.available=1 AND ds.lat IS NOT NULL AND ds.loc_at >= ?
      AND NOT EXISTS (SELECT 1 FROM rides r WHERE r.driver_id=u.id AND r.status IN ('accepted','in_progress'))
      AND NOT EXISTS (SELECT 1 FROM ride_offers o WHERE o.driver_id=u.id AND o.status='pending')
      AND u.id NOT IN (SELECT driver_id FROM ride_offers WHERE ride_id=? AND round=?)
  `).all(minLocAt, ride.id, ride.round);
  return rows
    .map((d) => ({ ...d, distance: haversine(d.lat, d.lng, ride.origin_lat, ride.origin_lng) }))
    .sort((a, b) => a.distance - b.distance);
}

/** Tenta oferecer a corrida ao próximo motorista. Idempotente: não faz nada se já há oferta pendente. */
export function dispatchRide(rideId) {
  let outcome = null;
  tx(() => {
    const ride = getRide(rideId);
    if (!ride || ride.status !== 'searching') return;
    if (db.prepare("SELECT 1 FROM ride_offers WHERE ride_id=? AND status='pending'").get(rideId)) return;
    const [best] = eligibleDrivers(ride);
    if (best) {
      const s = getSettings();
      const t = now();
      const info = db.prepare(`INSERT INTO ride_offers(ride_id,driver_id,round,status,distance_m,offered_at,expires_at) VALUES (?,?,?,?,?,?,?)`)
        .run(ride.id, best.id, ride.round, 'pending', Math.round(best.distance), t, t + s.offer_timeout_sec * 1000);
      outcome = { type: 'offer', offerId: Number(info.lastInsertRowid), driverId: best.id };
    } else if (now() >= ride.search_deadline) {
      db.prepare("UPDATE rides SET status='no_driver' WHERE id=?").run(rideId);
      outcome = { type: 'no_driver' };
    }
  });
  if (!outcome) return;

  if (outcome.type === 'offer') {
    const offer = getOffer(outcome.offerId);
    const ride = getRide(rideId);
    const view = offerView(offer, ride);
    hub.emit(outcome.driverId, 'offer', { offer: view });
    const km = (view.pickup_distance_m / 1000).toFixed(1).replace('.', ',');
    pushTo(outcome.driverId, {
      title: 'Nova solicitação de corrida',
      body: `${ride.origin_address || 'Embarque'} · a ${km} km de você`,
      tag: `offer-${offer.id}`,
      urgent: true,
      ttl: Math.max(5, Math.round((offer.expires_at - now()) / 1000)),
      kind: 'offer',
    });
    broadcastRide(rideId);
  } else {
    broadcastRide(rideId);
    const r = getRide(rideId);
    pushTo(r.nurse_id, { title: 'Nenhum motorista disponível', body: 'Ninguém aceitou a corrida agora. Toque para tentar novamente.', tag: `ride-${rideId}`, urgent: true, kind: 'ride' });
  }
}

/** Fecha ofertas vencidas e segue para o próximo motorista; também tenta despachar corridas aguardando. */
export function sweep() {
  const t = now();
  const expired = db.prepare("SELECT * FROM ride_offers WHERE status='pending' AND expires_at <= ?").all(t);
  for (const o of expired) {
    const changed = db.prepare("UPDATE ride_offers SET status='expired', responded_at=? WHERE id=? AND status='pending'").run(t, o.id).changes;
    if (!changed) continue;
    hub.emit(o.driver_id, 'offer_closed', { offer_id: o.id, reason: 'expired' });
  }
  for (const r of db.prepare("SELECT id FROM rides WHERE status='searching'").all()) dispatchRide(r.id);
}

/** Há corrida procurando motorista ou oferta aguardando resposta? (o Durable Object usa isto para agendar o próximo "alarm") */
export function hasSweepWork() {
  return !!db.prepare("SELECT 1 AS x FROM rides WHERE status='searching' LIMIT 1").get()
    || !!db.prepare("SELECT 1 AS x FROM ride_offers WHERE status='pending' LIMIT 1").get();
}

let timer = null;
export function startSweeper() {
  if (timer) return;
  timer = setInterval(() => {
    try { sweep(); } catch (e) { console.error('[sweep]', e); }
  }, 2000);
}
export function stopSweeper() { clearInterval(timer); timer = null; }

/* ───────────────────────────── ações: enfermagem ───────────────────────────── */

export function createRide(nurse, { origin, destination, note, est_distance_m, est_duration_s }) {
  const s = getSettings();
  let id;
  tx(() => {
    if (activeRideForNurse(nurse.id)) throw new HttpError(409, 'ride_in_progress', 'Você já tem uma corrida em andamento.');
    const t = now();
    const isNtvs = s.ntvs_lat != null && haversine(destination.lat, destination.lng, s.ntvs_lat, s.ntvs_lng) < 60 ? 1 : 0;
    const info = db.prepare(`INSERT INTO rides(nurse_id,status,origin_lat,origin_lng,origin_address,dest_lat,dest_lng,dest_address,dest_is_ntvs,note,
        est_distance_m,est_duration_s,requested_at,search_deadline) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(nurse.id, 'searching', origin.lat, origin.lng, origin.address, destination.lat, destination.lng, destination.address, isNtvs, note,
        est_distance_m ?? null, est_duration_s ?? null, t, t + s.search_timeout_sec * 1000);
    id = Number(info.lastInsertRowid);
  });
  broadcastRide(id);
  dispatchRide(id);
  return getRide(id);
}

export function retryRide(nurse, rideId) {
  const s = getSettings();
  tx(() => {
    const r = getRide(rideId);
    if (!r || r.nurse_id !== nurse.id) throw new HttpError(404, 'not_found', 'Corrida não encontrada.');
    if (r.status !== 'no_driver') throw new HttpError(409, 'invalid_state', 'Esta corrida não pode ser reenviada.');
    if (activeRideForNurse(nurse.id)) throw new HttpError(409, 'ride_in_progress', 'Você já tem uma corrida em andamento.');
    db.prepare("UPDATE rides SET status='searching', round=round+1, search_deadline=? WHERE id=?").run(now() + s.search_timeout_sec * 1000, rideId);
  });
  broadcastRide(rideId);
  dispatchRide(rideId);
  return getRide(rideId);
}

/**
 * Cancelamento. `by`: 'nurse' | 'admin'. A enfermagem só cancela antes de a corrida iniciar;
 * o administrador pode encerrar qualquer corrida ativa.
 */
export function cancelRide(by, user, rideId, reason = '') {
  let notify = { driverId: null, offerDrivers: [], nurseId: null };
  tx(() => {
    const r = getRide(rideId);
    if (!r) throw new HttpError(404, 'not_found', 'Corrida não encontrada.');
    if (by === 'nurse' && r.nurse_id !== user.id) throw new HttpError(404, 'not_found', 'Corrida não encontrada.');
    if (FINAL.includes(r.status)) throw new HttpError(409, 'invalid_state', 'Esta corrida já foi encerrada.');
    if (by === 'nurse' && r.status === 'in_progress') {
      throw new HttpError(409, 'invalid_state', 'A corrida já começou. Peça ao motorista para concluir ou fale com o administrador.');
    }
    const pending = db.prepare("SELECT id, driver_id FROM ride_offers WHERE ride_id=? AND status='pending'").all(rideId);
    db.prepare("UPDATE ride_offers SET status='cancelled', responded_at=? WHERE ride_id=? AND status='pending'").run(now(), rideId);
    db.prepare("UPDATE rides SET status='cancelled', cancelled_at=?, cancelled_by=?, cancel_reason=? WHERE id=?").run(now(), by, String(reason).slice(0, 200), rideId);
    notify = { driverId: r.driver_id, offerDrivers: pending, nurseId: r.nurse_id };
  });
  for (const o of notify.offerDrivers) hub.emit(o.driver_id, 'offer_closed', { offer_id: o.id, reason: 'cancelled' });
  broadcastRide(rideId);
  if (notify.driverId) {
    pushTo(notify.driverId, { title: 'Corrida cancelada', body: by === 'admin' ? 'Cancelada pela administração.' : 'A enfermagem cancelou a solicitação.', tag: `ride-${rideId}`, urgent: true, kind: 'ride' });
    broadcastDriver(notify.driverId);
  }
  if (by === 'admin') pushTo(notify.nurseId, { title: 'Corrida cancelada', body: 'A administração encerrou sua corrida.', tag: `ride-${rideId}`, kind: 'ride' });
  return getRide(rideId);
}

/* ───────────────────────────── ações: motorista ───────────────────────────── */

export function setAvailability(driver, available, loc) {
  tx(() => {
    const t = now();
    db.prepare('INSERT OR IGNORE INTO driver_state(user_id, available, updated_at) VALUES (?,0,?)').run(driver.id, t);
    if (available) {
      if (!loc) throw new HttpError(400, 'location_required', 'Permita a localização para ficar disponível.');
      db.prepare('UPDATE driver_state SET available=1, lat=?, lng=?, accuracy=?, heading=?, speed=?, loc_at=?, updated_at=? WHERE user_id=?')
        .run(loc.lat, loc.lng, loc.accuracy ?? null, loc.heading ?? null, loc.speed ?? null, t, t, driver.id);
    } else {
      db.prepare('UPDATE driver_state SET available=0, updated_at=? WHERE user_id=?').run(t, driver.id);
    }
  });
  if (!available) {
    // Oferta pendente é considerada recusada quando o motorista fica indisponível.
    const o = pendingOfferForDriver(driver.id);
    if (o) declineOffer(driver, o.id, 'unavailable');
  }
  broadcastDriver(driver.id);
  if (available) sweep();
  return driverSnapshot(driver.id);
}

export function updateLocation(driver, loc) {
  const ds = getDriverState(driver.id);
  const ride = activeRideForDriver(driver.id);
  if (!ds?.available && !ride) throw new HttpError(409, 'not_available', 'Você está indisponível; a localização não é compartilhada.');
  const t = now();
  const wasStale = !ds?.loc_at || t - ds.loc_at > getSettings().location_max_age_sec * 1000;
  db.prepare('UPDATE driver_state SET lat=?, lng=?, accuracy=?, heading=?, speed=?, loc_at=?, updated_at=? WHERE user_id=?')
    .run(loc.lat, loc.lng, loc.accuracy ?? null, loc.heading ?? null, loc.speed ?? null, t, t, driver.id);
  if (ride) {
    const last = db.prepare('SELECT ts FROM ride_points WHERE ride_id=? ORDER BY id DESC LIMIT 1').get(ride.id);
    if (!last || t - last.ts >= 3000) {
      db.prepare('INSERT INTO ride_points(ride_id,lat,lng,accuracy,speed,phase,ts) VALUES (?,?,?,?,?,?,?)')
        .run(ride.id, loc.lat, loc.lng, loc.accuracy ?? null, loc.speed ?? null, ride.status === 'accepted' ? 'pickup' : 'trip', t);
    }
    hub.emit(ride.nurse_id, 'driver_location', { ride_id: ride.id, lat: loc.lat, lng: loc.lng, heading: loc.heading ?? null, at: t });
  }
  broadcastDriver(driver.id);
  if (wasStale) sweep();
  return { ok: true, at: t };
}

export function acceptOffer(driver, offerId) {
  let rideId;
  tx(() => {
    const offer = getOffer(offerId);
    if (!offer || offer.driver_id !== driver.id) throw new HttpError(404, 'not_found', 'Solicitação não encontrada.');
    if (offer.status !== 'pending') throw new HttpError(410, 'offer_closed', 'Esta solicitação não está mais disponível.');
    const ride = getRide(offer.ride_id);
    if (!ride || ride.status !== 'searching') throw new HttpError(410, 'offer_closed', 'Esta solicitação não está mais disponível.');
    if (activeRideForDriver(driver.id)) throw new HttpError(409, 'ride_in_progress', 'Você já tem uma corrida em andamento.');
    const t = now();
    db.prepare("UPDATE ride_offers SET status='accepted', responded_at=? WHERE id=?").run(t, offerId);
    db.prepare("UPDATE rides SET status='accepted', driver_id=?, accepted_at=? WHERE id=?").run(driver.id, t, ride.id);
    rideId = ride.id;
  });
  const r = getRide(rideId);
  broadcastRide(rideId);
  broadcastDriver(driver.id);
  pushTo(r.nurse_id, {
    title: 'Motorista a caminho',
    body: `${driver.name}${driver.vehicle_model ? ` · ${driver.vehicle_model}` : ''}${driver.vehicle_plate ? ` · ${driver.vehicle_plate}` : ''}`,
    tag: `ride-${rideId}`, urgent: true, kind: 'ride',
  });
  return r;
}

export function declineOffer(driver, offerId, reason = 'declined') {
  let rideId;
  tx(() => {
    const offer = getOffer(offerId);
    if (!offer || offer.driver_id !== driver.id) throw new HttpError(404, 'not_found', 'Solicitação não encontrada.');
    if (offer.status !== 'pending') throw new HttpError(410, 'offer_closed', 'Esta solicitação não está mais disponível.');
    db.prepare("UPDATE ride_offers SET status='declined', responded_at=? WHERE id=?").run(now(), offerId);
    rideId = offer.ride_id;
  });
  hub.emit(driver.id, 'offer_closed', { offer_id: offerId, reason });
  broadcastRide(rideId);
  dispatchRide(rideId); // passa imediatamente para o próximo mais próximo
  return { ok: true };
}

export function startRide(driver, rideId) {
  tx(() => {
    const r = getRide(rideId);
    if (!r || r.driver_id !== driver.id) throw new HttpError(404, 'not_found', 'Corrida não encontrada.');
    if (r.status !== 'accepted') throw new HttpError(409, 'invalid_state', 'Esta corrida não pode ser iniciada agora.');
    const t = now();
    db.prepare("UPDATE rides SET status='in_progress', started_at=? WHERE id=?").run(t, rideId);
    const ds = getDriverState(driver.id);
    if (ds?.lat != null) {
      db.prepare("INSERT INTO ride_points(ride_id,lat,lng,accuracy,speed,phase,ts) VALUES (?,?,?,?,?,'trip',?)").run(rideId, ds.lat, ds.lng, ds.accuracy, ds.speed, t);
    }
  });
  const r = getRide(rideId);
  broadcastRide(rideId);
  broadcastDriver(driver.id);
  pushTo(r.nurse_id, { title: 'Corrida iniciada', body: 'Boa viagem! Acompanhe o trajeto no mapa.', tag: `ride-${rideId}`, kind: 'ride' });
  return r;
}

/** Distância percorrida a partir do rastro de GPS da fase "trip" (ignora jitter e saltos de sinal). */
function tripDistance(rideId) {
  const pts = db.prepare("SELECT lat,lng,accuracy FROM ride_points WHERE ride_id=? AND phase='trip' ORDER BY ts, id").all(rideId);
  let total = 0, prev = null, used = 0;
  for (const p of pts) {
    if (p.accuracy != null && p.accuracy > 150) continue;
    if (!prev) { prev = p; used++; continue; }
    const seg = haversine(prev.lat, prev.lng, p.lat, p.lng);
    if (seg < 5) continue;
    if (seg <= 3000) total += seg;
    prev = p; used++;
  }
  return { meters: Math.round(total), used };
}

export const ARRIVAL_FRESH_MS = 120_000;
/** Tolerância de precisão do GPS usada tanto pelo servidor quanto pelo app para liberar "Concluir corrida". */
export const arrivalTolerance = (accuracy) => Math.min(Math.max(accuracy || 0, 0), 100);

export function completeRide(driver, rideId) {
  tx(() => {
    const r = getRide(rideId);
    if (!r || r.driver_id !== driver.id) throw new HttpError(404, 'not_found', 'Corrida não encontrada.');
    if (r.status !== 'in_progress') throw new HttpError(409, 'invalid_state', 'Esta corrida não está em andamento.');
    const ds = getDriverState(driver.id);
    const s = getSettings();
    if (!ds?.loc_at || now() - ds.loc_at > ARRIVAL_FRESH_MS) {
      throw new HttpError(409, 'location_stale', 'Não recebemos sua localização agora. Mantenha o app aberto e tente de novo.');
    }
    const dist = haversine(ds.lat, ds.lng, r.dest_lat, r.dest_lng);
    if (dist > s.arrival_radius_m + arrivalTolerance(ds.accuracy)) {
      throw new HttpError(409, 'not_at_destination', 'Você ainda não chegou ao destino.');
    }
    const t = now();
    db.prepare("INSERT INTO ride_points(ride_id,lat,lng,accuracy,speed,phase,ts) VALUES (?,?,?,?,?,'trip',?)").run(rideId, ds.lat, ds.lng, ds.accuracy, ds.speed, t);
    const trip = tripDistance(rideId);
    let meters = trip.meters, source = 'gps';
    if (trip.used < 2) {
      meters = r.est_distance_m ?? Math.round(haversine(r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng) * 1.3);
      source = 'estimate';
    }
    db.prepare("UPDATE rides SET status='completed', completed_at=?, completed_by='driver', distance_m=?, distance_source=? WHERE id=?").run(t, meters, source, rideId);
  });
  const r = getRide(rideId);
  broadcastRide(rideId);
  broadcastDriver(driver.id);
  pushTo(r.nurse_id, { title: 'Corrida concluída', body: 'Você chegou ao destino.', tag: `ride-${rideId}`, kind: 'ride' });
  sweep(); // o motorista voltou a ficar elegível
  return r;
}

/** O motorista desiste depois de aceitar: a corrida volta para a fila e segue para o próximo. */
export function releaseRide(driver, rideId) {
  const s = getSettings();
  tx(() => {
    const r = getRide(rideId);
    if (!r || r.driver_id !== driver.id) throw new HttpError(404, 'not_found', 'Corrida não encontrada.');
    if (r.status !== 'accepted') throw new HttpError(409, 'invalid_state', 'Só é possível desistir antes de iniciar a corrida.');
    db.prepare("UPDATE ride_offers SET status='released', responded_at=? WHERE ride_id=? AND driver_id=? AND status='accepted'").run(now(), rideId, driver.id);
    db.prepare("UPDATE rides SET status='searching', driver_id=NULL, accepted_at=NULL, search_deadline=? WHERE id=?").run(now() + s.search_timeout_sec * 1000, rideId);
  });
  const r = getRide(rideId);
  broadcastRide(rideId, [driver.id]);
  broadcastDriver(driver.id);
  pushTo(r.nurse_id, { title: 'Motorista indisponível', body: 'O motorista desistiu. Já estamos chamando o próximo mais próximo.', tag: `ride-${rideId}`, urgent: true, kind: 'ride' });
  dispatchRide(rideId);
  return { ok: true };
}

/** Administração conclui manualmente uma corrida (ex.: GPS falhou no destino). */
export function adminCompleteRide(rideId) {
  tx(() => {
    const r = getRide(rideId);
    if (!r) throw new HttpError(404, 'not_found', 'Corrida não encontrada.');
    if (r.status !== 'in_progress') throw new HttpError(409, 'invalid_state', 'Só corridas em andamento podem ser concluídas manualmente.');
    const trip = tripDistance(rideId);
    const meters = trip.used >= 2 ? trip.meters : r.est_distance_m ?? Math.round(haversine(r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng) * 1.3);
    db.prepare("UPDATE rides SET status='completed', completed_at=?, completed_by='admin', distance_m=?, distance_source=? WHERE id=?")
      .run(now(), meters, trip.used >= 2 ? 'gps' : 'estimate', rideId);
  });
  const r = getRide(rideId);
  broadcastRide(rideId);
  if (r.driver_id) { broadcastDriver(r.driver_id); sweep(); }
  pushTo(r.nurse_id, { title: 'Corrida concluída', body: 'Encerrada pela administração.', tag: `ride-${rideId}`, kind: 'ride' });
  return r;
}
