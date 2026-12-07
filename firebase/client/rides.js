// Ciclo de vida da corrida (porta de server/rides.js): enfermagem, motorista e administração.
// Cada ação é uma transação/lote; as regras do Firestore (firestore.rules) validam as transições.
import {
  runTransaction, writeBatch, getDoc, getDocs, setDoc, updateDoc, query, where, orderBy, limit, collection, doc,
  serverTimestamp, arrayUnion,
} from 'firebase/firestore';
import { cleanText, haversine, isNum, parsePoint } from '../../server/util.js';
import { ACTIVE, FINAL, data, getSettings, ms, translate } from './context.js';
import { locOf, offerView, rideView } from './views.js';

const notFound = (ctx, what = 'Corrida') => ctx.fail(404, 'not_found', `${what} não encontrada.`);
const closed = (ctx) => ctx.fail(410, 'offer_closed', 'Esta solicitação não está mais disponível.');
const FINAL_NOW = (r) => FINAL.includes(r.status);
export const ARRIVAL_FRESH_MS = 120_000;
/** Tolerância de precisão do GPS usada tanto pelo app quanto pelas regras para liberar "Concluir corrida". */
export const arrivalTolerance = (accuracy) => Math.min(Math.max(accuracy || 0, 0), 100);

/* ───────────── rastro de GPS ───────────── */

const pointsRef = (ctx, rideId, t) => doc(ctx.db, 'rides', String(rideId), 'points', String(Math.floor(t / 1_800_000)));
const pointDoc = (loc, ts, ph) => ({ lat: loc.lat, lng: loc.lng, acc: loc.accuracy ?? null, ts, ph });

// O motorista não pode ler os pontos (só a administração), então a distância da viagem é calculada aqui,
// com o rastro guardado no próprio aparelho.
const tripKey = (id) => `ntvs.trip.${id}`;
function tripLoad(ctx, rideId) {
  if (ctx.cache.trip?.id === rideId) return ctx.cache.trip.pts;
  let pts = [];
  try { pts = JSON.parse(globalThis.localStorage?.getItem(tripKey(rideId)) || '[]'); } catch { /* sem armazenamento */ }
  ctx.cache.trip = { id: rideId, pts };
  return pts;
}
function tripAdd(ctx, rideId, p) {
  const pts = tripLoad(ctx, rideId);
  pts.push(p);
  if (pts.length > 3000) pts.splice(0, pts.length - 3000);
  try { globalThis.localStorage?.setItem(tripKey(rideId), JSON.stringify(pts)); } catch { /* cheio ou indisponível */ }
}
function tripForget(ctx, rideId) {
  if (ctx.cache.trip?.id === rideId) ctx.cache.trip = null;
  try { globalThis.localStorage?.removeItem(tripKey(rideId)); } catch { /* ok */ }
}

/** Distância percorrida a partir do rastro da fase "trip" (ignora jitter e saltos de sinal). */
export function tripDistance(points) {
  let total = 0, prev = null, used = 0;
  for (const p of points) {
    if (p.ph !== 'trip') continue;
    if (p.acc != null && p.acc > 150) continue;
    if (!prev) { prev = p; used++; continue; }
    const seg = haversine(prev.lat, prev.lng, p.lat, p.lng);
    if (seg < 5) continue;
    if (seg <= 3000) total += seg;
    prev = p; used++;
  }
  return { meters: Math.round(total), used };
}

const estimateMeters = (r) => r.est_distance_m ?? Math.round(haversine(r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng) * 1.3);

/* ───────────── consultas ───────────── */

export const getRideDoc = async (ctx, id) => data(await getDoc(ctx.ref.ride(id)));

async function driverLocOf(ctx, driverId) {
  try { return locOf(data(await getDoc(ctx.ref.driver(driverId)))); } catch { return null; }
}
/** rideView + posição do motorista quando a corrida está em andamento (1 leitura extra). */
export async function viewRide(ctx, r, viewer = ctx.user) {
  const live = r && r.driver_id && (r.status === 'accepted' || r.status === 'in_progress');
  return rideView(r, viewer, live && viewer.role !== 'driver' ? await driverLocOf(ctx, r.driver_id) : null);
}

export async function activeRide(ctx) {
  const na = data(await getDoc(ctx.ref.nurseActive(ctx.user.id)));
  if (!na) return { ride: null };
  const r = await getRideDoc(ctx, na.ride_id);
  return { ride: r && ACTIVE.includes(r.status) ? await viewRide(ctx, r) : null };
}

/** Histórico: enfermagem (as suas) ou motorista (as que atendeu). */
export async function history(ctx, q) {
  const lim = Math.min(100, Math.max(1, Number.parseInt(q.limit, 10) || 30));
  const before = Number.parseInt(q.before, 10);
  const col = ctx.user.role === 'nurse' ? 'nurse_id' : 'driver_id';
  const cons = [where(col, '==', ctx.user.id), where('status', 'in', FINAL), orderBy('id', 'desc')];
  if (Number.isFinite(before)) cons.push(where('id', '<', before));
  cons.push(limit(lim + 1));
  const qs = await getDocs(query(collection(ctx.db, 'rides'), ...cons));
  const rows = qs.docs.map((d) => data(d));
  return { rides: rows.slice(0, lim).map((r) => rideView(r, ctx.user)), more: rows.length > lim };
}

export async function getRideById(ctx, id) {
  let r = null;
  try { r = await getRideDoc(ctx, id); } catch (e) { if (e?.code !== 'permission-denied') throw e; }
  if (!r) throw notFound(ctx);
  return { ride: await viewRide(ctx, r) };
}

/* ───────────── enfermagem ───────────── */

export async function createRide(ctx, body) {
  const origin = parsePoint(body?.origin, 'origem');
  const destination = parsePoint(body?.destination, 'destino');
  if (!origin.address) origin.address = 'Minha localização';
  if (!destination.address) destination.address = 'Destino no mapa';
  const note = cleanText(body?.note, 280);
  const est = (v, max) => (isNum(v) && v >= 0 && v <= max ? Math.round(v) : null);
  const s = await getSettings(ctx);
  const isNtvs = s.ntvs_lat != null && haversine(destination.lat, destination.lng, s.ntvs_lat, s.ntvs_lng) < 60;
  const nurseId = ctx.user.id;
  let id;
  await runTransaction(ctx.db, async (tx) => {
    const [c, act, me] = await Promise.all([tx.get(ctx.ref.counter('rides')), tx.get(ctx.ref.nurseActive(nurseId)), tx.get(ctx.ref.user(nurseId))]);
    if (act.exists()) {
      const prev = await tx.get(ctx.ref.ride(act.data().ride_id));
      if (prev.exists() && ACTIVE.includes(prev.data().status)) throw ctx.fail(409, 'ride_in_progress', 'Você já tem uma corrida em andamento.');
    }
    id = (c.exists() ? c.data().n : 0) + 1;
    const u = me.data();
    tx.set(ctx.ref.counter('rides'), { n: id });
    tx.set(ctx.ref.ride(id), {
      id, nurse_id: nurseId, nurse_name: u.name, nurse_phone: u.phone, driver_id: null, driver: null, offer_id: null,
      status: 'searching', round: 1,
      origin_lat: origin.lat, origin_lng: origin.lng, origin_address: origin.address,
      dest_lat: destination.lat, dest_lng: destination.lng, dest_address: destination.address, dest_is_ntvs: isNtvs,
      note, est_distance_m: est(body?.est_distance_m, 500_000), est_duration_s: est(body?.est_duration_s, 86_400),
      distance_m: null, distance_source: null,
      requested_at: serverTimestamp(), search_started_at: serverTimestamp(), search_ms: s.search_timeout_sec * 1000,
      accepted_at: null, started_at: null, completed_at: null, cancelled_at: null, cancel_reason: '', cancelled_by: '', completed_by: '',
      attempts: 0, offered_to: [], current_offer: null,
    });
    tx.set(ctx.ref.nurseActive(nurseId), { ride_id: id });
  });
  ctx.dispatcher?.ensure(id);
  const r = await getRideDoc(ctx, id);
  return { ride: rideView(r, ctx.user) };
}

export async function retryRide(ctx, rideId) {
  const s = await getSettings(ctx);
  await runTransaction(ctx.db, async (tx) => {
    const rs = await tx.get(ctx.ref.ride(rideId));
    const r = rs.data();
    if (!r || r.nurse_id !== ctx.user.id) throw notFound(ctx);
    if (r.status !== 'no_driver') throw ctx.fail(409, 'invalid_state', 'Esta corrida não pode ser reenviada.');
    const act = await tx.get(ctx.ref.nurseActive(ctx.user.id));
    if (act.exists() && act.data().ride_id !== rideId) {
      const prev = await tx.get(ctx.ref.ride(act.data().ride_id));
      if (prev.exists() && ACTIVE.includes(prev.data().status)) throw ctx.fail(409, 'ride_in_progress', 'Você já tem uma corrida em andamento.');
    }
    tx.update(ctx.ref.ride(rideId), {
      status: 'searching', round: r.round + 1, search_started_at: serverTimestamp(), search_ms: s.search_timeout_sec * 1000,
      attempts: 0, offered_to: [], current_offer: null,
    });
    tx.set(ctx.ref.nurseActive(ctx.user.id), { ride_id: rideId });
  });
  ctx.dispatcher?.ensure(rideId);
  return { ride: rideView(await getRideDoc(ctx, rideId), ctx.user) };
}

/** Cancelamento. `by`: 'nurse' | 'admin'. A enfermagem só cancela antes de a corrida iniciar. */
export async function cancelRide(ctx, by, rideId, reason = '') {
  const why = cleanText(reason, 200);
  await runTransaction(ctx.db, async (tx) => {
    const rs = await tx.get(ctx.ref.ride(rideId));
    const r = rs.data();
    if (!r) throw notFound(ctx);
    if (by === 'nurse' && r.nurse_id !== ctx.user.id) throw notFound(ctx);
    if (FINAL_NOW(r)) throw ctx.fail(409, 'invalid_state', 'Esta corrida já foi encerrada.');
    if (by === 'nurse' && r.status === 'in_progress') {
      throw ctx.fail(409, 'invalid_state', 'A corrida já começou. Peça ao motorista para concluir ou fale com o administrador.');
    }
    const off = r.current_offer;
    const [os, ds, na] = await Promise.all([
      off ? tx.get(ctx.ref.offer(off.id)) : null,
      off ? tx.get(ctx.ref.driver(off.driver_id)) : r.driver_id ? tx.get(ctx.ref.driver(r.driver_id)) : null,
      tx.get(ctx.ref.nurseActive(r.nurse_id)),
    ]);
    tx.update(ctx.ref.ride(rideId), { status: 'cancelled', cancelled_at: serverTimestamp(), cancelled_by: by, cancel_reason: why, current_offer: null });
    if (off) {
      if (os?.exists() && os.data().status === 'pending') tx.update(ctx.ref.offer(off.id), { status: 'cancelled', responded_at: serverTimestamp() });
      if (ds?.exists() && ds.data().pending_offer === off.id) tx.update(ctx.ref.driver(off.driver_id), { pending_offer: null });
    } else if (r.driver_id && ds?.exists() && ds.data().ride_id === rideId) {
      tx.update(ctx.ref.driver(r.driver_id), { ride_id: null });
    }
    if (na.exists() && na.data().ride_id === rideId) tx.delete(ctx.ref.nurseActive(r.nurse_id));
  });
  ctx.dispatcher?.forget(rideId);
  return { ride: await viewRide(ctx, await getRideDoc(ctx, rideId)) };
}

/* ───────────── motorista ───────────── */

/** Foto do estado do motorista: disponibilidade, posição, corrida em andamento e oferta pendente. */
export async function driverSnapshot(ctx) {
  const me = ctx.user;
  let ds = data(await getDoc(ctx.ref.driver(me.id)));
  if (!ds) { ds = { available: false, lat: null, lng: null, accuracy: null, loc_at: null, ride_id: null, pending_offer: null }; }
  let ride = null, offer = null;
  if (ds.ride_id) {
    const r = await getRideDoc(ctx, ds.ride_id).catch(() => null);
    if (r && r.driver_id === me.id && (r.status === 'accepted' || r.status === 'in_progress')) ride = r;
    else await updateDoc(ctx.ref.driver(me.id), { ride_id: null }).catch(() => {}); // trava antiga: limpa sozinho
  }
  if (ds.pending_offer && !ride) {
    const o = data(await getDoc(ctx.ref.offer(ds.pending_offer)).catch(() => null));
    if (o && o.status === 'pending' && ms(o.offered_at) + o.duration_ms > ctx.now()) offer = { ...o, id: ds.pending_offer };
    else if (o && o.status !== 'pending') await updateDoc(ctx.ref.driver(me.id), { pending_offer: null }).catch(() => {});
  }
  ctx.cache.drv = ds;
  return {
    available: !!ds.available,
    location: ds.lat != null ? { lat: ds.lat, lng: ds.lng, accuracy: ds.accuracy, at: ms(ds.loc_at) } : null,
    ride: ride ? rideView(ride, me) : null,
    offer: offer ? offerView(offer, ctx.now()) : null,
  };
}

const locFields = (loc) => ({
  lat: loc.lat, lng: loc.lng, accuracy: loc.accuracy ?? null, heading: loc.heading ?? null, speed: loc.speed ?? null,
  loc_at: serverTimestamp(), updated_at: serverTimestamp(),
});

export async function setAvailability(ctx, available, loc) {
  const me = ctx.user;
  if (available) {
    if (!loc) throw ctx.fail(400, 'location_required', 'Permita a localização para ficar disponível.');
    let cur = data(await getDoc(ctx.ref.driver(me.id)));
    if (!cur) {
      await setDoc(ctx.ref.driver(me.id), {
        available: false, lat: null, lng: null, accuracy: null, heading: null, speed: null, loc_at: null, updated_at: serverTimestamp(),
        ride_id: null, pending_offer: null, name: me.name, vehicle_model: me.vehicle_model, vehicle_plate: me.vehicle_plate,
      });
      cur = {};
    }
    await updateDoc(ctx.ref.driver(me.id), { available: true, ...locFields(loc) });
  } else {
    // Oferta pendente é considerada recusada quando o motorista fica indisponível.
    await runTransaction(ctx.db, async (tx) => {
      const ds = await tx.get(ctx.ref.driver(me.id));
      const d = ds.data();
      if (!d) return;
      const up = { available: false, updated_at: serverTimestamp() };
      if (d.pending_offer) {
        const os = await tx.get(ctx.ref.offer(d.pending_offer));
        if (os.exists() && os.data().status === 'pending') {
          tx.update(ctx.ref.offer(d.pending_offer), { status: 'declined', responded_at: serverTimestamp() });
          tx.update(ctx.ref.ride(os.data().ride_id), { current_offer: null });
        }
        up.pending_offer = null;
      }
      tx.update(ctx.ref.driver(me.id), up);
    });
  }
  ctx.cache.drv = null;
  return driverSnapshot(ctx);
}

export async function updateLocation(ctx, loc) {
  const me = ctx.user;
  let st = ctx.cache.drv;
  if (!st) { st = data(await getDoc(ctx.ref.driver(me.id))); ctx.cache.drv = st; }
  if (!st?.available && !st?.ride_id) throw ctx.fail(409, 'not_available', 'Você está indisponível; a localização não é compartilhada.');
  const t = Date.now();
  const rideId = st.ride_id;
  const phase = ctx.cache.ride?.id === rideId ? ctx.cache.ride.status : null;
  const write = async (withPoints) => {
    const b = writeBatch(ctx.db);
    b.update(ctx.ref.driver(me.id), locFields(loc));
    if (withPoints) {
      const ph = phase === 'in_progress' ? 'trip' : 'pickup';
      b.set(pointsRef(ctx, rideId, t), { pts: arrayUnion(pointDoc(loc, t, ph)) }, { merge: true });
    }
    await b.commit();
  };
  try {
    await write(!!rideId);
  } catch (e) {
    if (e?.code !== 'permission-denied' || !rideId) throw e;
    // trava de corrida antiga (corrida já encerrada): limpa e envia só a posição
    const r = await getRideDoc(ctx, rideId).catch(() => null);
    if (!r || r.driver_id !== me.id || !ACTIVE.includes(r.status)) {
      await updateDoc(ctx.ref.driver(me.id), { ride_id: null });
      ctx.cache.drv = { ...st, ride_id: null };
      await write(false);
    } else throw e;
  }
  if (rideId && phase === 'in_progress') tripAdd(ctx, rideId, pointDoc(loc, t, 'trip'));
  ctx.cache.drv = { ...st, lat: loc.lat, lng: loc.lng, accuracy: loc.accuracy ?? null, loc_at: t };
  return { ok: true, at: ctx.now() };
}

export async function acceptOffer(ctx, offerId) {
  const me = ctx.user;
  let rideId;
  try {
    await runTransaction(ctx.db, async (tx) => {
      const [os, ds, us] = await Promise.all([tx.get(ctx.ref.offer(offerId)), tx.get(ctx.ref.driver(me.id)), tx.get(ctx.ref.user(me.id))]);
      const o = os.data();
      if (!o || o.driver_id !== me.id) throw notFound(ctx, 'Solicitação');
      if (o.status !== 'pending') throw closed(ctx);
      if (ds.data()?.ride_id) throw ctx.fail(409, 'ride_in_progress', 'Você já tem uma corrida em andamento.');
      const u = us.data();
      rideId = o.ride_id;
      tx.update(ctx.ref.offer(offerId), { status: 'accepted', responded_at: serverTimestamp() });
      tx.update(ctx.ref.ride(rideId), {
        status: 'accepted', driver_id: me.id, accepted_at: serverTimestamp(), current_offer: null, offer_id: offerId,
        driver: { id: me.id, name: u.name, phone: u.phone, vehicle_model: u.vehicle_model, vehicle_plate: u.vehicle_plate },
      });
      tx.update(ctx.ref.driver(me.id), { pending_offer: null, ride_id: rideId });
    });
  } catch (e) {
    // a corrida mudou (cancelada, oferta vencida…) enquanto o motorista decidia
    throw translate(ctx, e, closed(ctx));
  }
  const r = await getRideDoc(ctx, rideId);
  ctx.cache.drv = null;
  ctx.cache.ride = { id: rideId, status: 'accepted' };
  return { ride: rideView(r, me) };
}

/** Recusa (ou deixa vencer) a oferta. A enfermagem, ao ver a corrida livre de novo, passa ao próximo motorista. */
export async function declineOffer(ctx, offerId, reason = 'declined') {
  const me = ctx.user;
  try {
    await runTransaction(ctx.db, async (tx) => {
      const [os, ds] = await Promise.all([tx.get(ctx.ref.offer(offerId)), tx.get(ctx.ref.driver(me.id))]);
      const o = os.data();
      if (!o || o.driver_id !== me.id) throw notFound(ctx, 'Solicitação');
      if (o.status !== 'pending') throw closed(ctx);
      const lapsedNow = ms(o.offered_at) + o.duration_ms <= ctx.now();
      tx.update(ctx.ref.offer(offerId), { status: reason === 'expired' && lapsedNow ? 'expired' : 'declined', responded_at: serverTimestamp() });
      tx.update(ctx.ref.ride(o.ride_id), { current_offer: null });
      if (ds.data()?.pending_offer === offerId) tx.update(ctx.ref.driver(me.id), { pending_offer: null });
    });
  } catch (e) { throw translate(ctx, e, closed(ctx)); }
  ctx.cache.drv = null;
  return { ok: true };
}

export async function startRide(ctx, rideId) {
  const me = ctx.user;
  const b = writeBatch(ctx.db);
  const r = await getRideDoc(ctx, rideId).catch(() => null);
  if (!r || r.driver_id !== me.id) throw notFound(ctx);
  if (r.status !== 'accepted') throw ctx.fail(409, 'invalid_state', 'Esta corrida não pode ser iniciada agora.');
  b.update(ctx.ref.ride(rideId), { status: 'in_progress', started_at: serverTimestamp() });
  const ds = data(await getDoc(ctx.ref.driver(me.id)));
  const t = Date.now();
  if (ds?.lat != null) b.set(pointsRef(ctx, rideId, t), { pts: arrayUnion(pointDoc({ lat: ds.lat, lng: ds.lng, accuracy: ds.accuracy }, t, 'trip')) }, { merge: true });
  try { await b.commit(); } catch (e) { throw translate(ctx, e, ctx.fail(409, 'invalid_state', 'Esta corrida não pode ser iniciada agora.')); }
  tripForget(ctx, rideId);
  if (ds?.lat != null) tripAdd(ctx, rideId, pointDoc({ lat: ds.lat, lng: ds.lng, accuracy: ds.accuracy }, t, 'trip'));
  ctx.cache.ride = { id: rideId, status: 'in_progress' };
  return { ride: rideView(await getRideDoc(ctx, rideId), me) };
}

export async function completeRide(ctx, rideId) {
  const me = ctx.user;
  const s = await getSettings(ctx);
  await runTransaction(ctx.db, async (tx) => {
    const rs = await tx.get(ctx.ref.ride(rideId)).catch(() => null);
    const r = rs?.data();
    if (!r || r.driver_id !== me.id) throw notFound(ctx);
    if (r.status !== 'in_progress') throw ctx.fail(409, 'invalid_state', 'Esta corrida não está em andamento.');
    const [ds, na] = await Promise.all([tx.get(ctx.ref.driver(me.id)), tx.get(ctx.ref.nurseActive(r.nurse_id))]);
    const d = ds.data();
    const at = d && ms(d.loc_at);
    if (!at || ctx.now() - at > ARRIVAL_FRESH_MS) {
      throw ctx.fail(409, 'location_stale', 'Não recebemos sua localização agora. Mantenha o app aberto e tente de novo.');
    }
    if (haversine(d.lat, d.lng, r.dest_lat, r.dest_lng) > s.arrival_radius_m + arrivalTolerance(d.accuracy)) {
      throw ctx.fail(409, 'not_at_destination', 'Você ainda não chegou ao destino.');
    }
    const t = Date.now();
    const pts = [...tripLoad(ctx, rideId), pointDoc({ lat: d.lat, lng: d.lng, accuracy: d.accuracy }, t, 'trip')];
    const trip = tripDistance(pts);
    const meters = trip.used >= 2 ? trip.meters : estimateMeters(r);
    tx.set(pointsRef(ctx, rideId, t), { pts: arrayUnion(pointDoc({ lat: d.lat, lng: d.lng, accuracy: d.accuracy }, t, 'trip')) }, { merge: true });
    tx.update(ctx.ref.ride(rideId), {
      status: 'completed', completed_at: serverTimestamp(), completed_by: 'driver', distance_m: meters, distance_source: trip.used >= 2 ? 'gps' : 'estimate',
    });
    tx.update(ctx.ref.driver(me.id), { ride_id: null });
    if (na.exists() && na.data().ride_id === rideId) tx.delete(ctx.ref.nurseActive(r.nurse_id));
  }).catch((e) => { throw translate(ctx, e, ctx.fail(409, 'not_at_destination', 'Você ainda não chegou ao destino.')); });
  tripForget(ctx, rideId);
  ctx.cache.drv = null; ctx.cache.ride = null;
  return { ride: rideView(await getRideDoc(ctx, rideId), me) };
}

/** O motorista desiste depois de aceitar: a corrida volta para a fila e segue para o próximo. */
export async function releaseRide(ctx, rideId) {
  const me = ctx.user;
  const s = await getSettings(ctx);
  await runTransaction(ctx.db, async (tx) => {
    const rs = await tx.get(ctx.ref.ride(rideId)).catch(() => null);
    const r = rs?.data();
    if (!r || r.driver_id !== me.id) throw notFound(ctx);
    if (r.status !== 'accepted') throw ctx.fail(409, 'invalid_state', 'Só é possível desistir antes de iniciar a corrida.');
    if (r.offer_id) tx.update(ctx.ref.offer(r.offer_id), { status: 'released', responded_at: serverTimestamp() });
    tx.update(ctx.ref.ride(rideId), {
      status: 'searching', driver_id: null, driver: null, accepted_at: null, offer_id: null,
      search_started_at: serverTimestamp(), search_ms: s.search_timeout_sec * 1000,
    });
    tx.update(ctx.ref.driver(me.id), { ride_id: null });
  }).catch((e) => { throw translate(ctx, e, ctx.fail(409, 'invalid_state', 'Só é possível desistir antes de iniciar a corrida.')); });
  ctx.cache.drv = null; ctx.cache.ride = null;
  return { ok: true };
}

export async function driverRide(ctx, rideId) {
  const r = await getRideDoc(ctx, rideId).catch(() => null);
  if (!r || r.driver_id !== ctx.user.id) throw notFound(ctx);
  return { ride: rideView(r, ctx.user) };
}

/* ───────────── administração ───────────── */

/** Administração conclui manualmente uma corrida (ex.: GPS falhou no destino). */
export async function adminCompleteRide(ctx, rideId) {
  const pts = (await getDocs(collection(ctx.db, 'rides', String(rideId), 'points')).catch(() => ({ docs: [] }))).docs
    .flatMap((d) => d.data().pts || []).sort((a, b) => a.ts - b.ts);
  await runTransaction(ctx.db, async (tx) => {
    const rs = await tx.get(ctx.ref.ride(rideId));
    const r = rs.data();
    if (!r) throw notFound(ctx);
    if (r.status !== 'in_progress') throw ctx.fail(409, 'invalid_state', 'Só corridas em andamento podem ser concluídas manualmente.');
    const [ds, na] = await Promise.all([r.driver_id ? tx.get(ctx.ref.driver(r.driver_id)) : null, tx.get(ctx.ref.nurseActive(r.nurse_id))]);
    const trip = tripDistance(pts);
    tx.update(ctx.ref.ride(rideId), {
      status: 'completed', completed_at: serverTimestamp(), completed_by: 'admin',
      distance_m: trip.used >= 2 ? trip.meters : estimateMeters(r), distance_source: trip.used >= 2 ? 'gps' : 'estimate',
    });
    if (ds?.exists() && ds.data().ride_id === rideId) tx.update(ctx.ref.driver(r.driver_id), { ride_id: null });
    if (na.exists() && na.data().ride_id === rideId) tx.delete(ctx.ref.nurseActive(r.nurse_id));
  });
  return { ride: await viewRide(ctx, await getRideDoc(ctx, rideId)) };
}
