// Despacho sequencial sem servidor: o app da enfermagem dona da corrida (ou de qualquer administrador) que estiver
// aberto "empurra" a corrida: oferece ao motorista disponível mais próximo, fecha ofertas vencidas, passa ao próximo
// e, esgotado o prazo, marca "sem motorista". Cada passo é uma transação; as regras do Firestore conferem prazos
// (relógio do servidor), travas de motorista e papéis, então dois despachantes ao mesmo tempo nunca se atropelam.
import { runTransaction, getDoc, getDocs, query, where, collection, serverTimestamp, arrayUnion } from 'firebase/firestore';
import { haversine } from '../../server/util.js';
import { data, getSettings, ms, offerLeft } from './context.js';
import { offerSnapshot, searchDeadline } from './views.js';

const POLL_MS = 4000;

class Skip extends Error { constructor(kind) { super(kind); this.kind = kind; } }
const denied = (ctx, what, e) => {
  const yes = e?.code === 'permission-denied' || e?.code === 'aborted' || e?.code === 'failed-precondition';
  if (yes && ctx.config.debug) console.warn(`[despacho] ${what} negado:`, e.code, String(e.message).slice(0, 300));
  return yes;
};

/** Motoristas elegíveis, do mais próximo da origem para o mais distante. */
export async function eligibleDrivers(ctx, r, s) {
  const qs = await getDocs(query(collection(ctx.db, 'driver_state'), where('available', '==', true)));
  const minLocAt = ctx.now() - s.location_max_age_sec * 1000;
  const offered = r.offered_to || [];
  return qs.docs
    .map((d) => ({ id: Number(d.id), ...data(d) }))
    .filter((d) => d.lat != null && ms(d.loc_at) >= minLocAt && !d.ride_id && !d.pending_offer && !offered.includes(d.id))
    .map((d) => ({ ...d, distance: haversine(d.lat, d.lng, r.origin_lat, r.origin_lng) }))
    .sort((a, b) => a.distance - b.distance);
}

/** Reserva o motorista e cria a oferta, tudo ou nada. Devolve 'ok' | 'driver' (próximo) | 'ride' (a corrida mudou). */
async function tryOffer(ctx, rideId, cand, s) {
  try {
    await runTransaction(ctx.db, async (tx) => {
      const [rs, ds] = await Promise.all([tx.get(ctx.ref.ride(rideId)), tx.get(ctx.ref.driver(cand.id))]);
      const r = rs.data();
      if (!r || r.status !== 'searching' || r.current_offer) throw new Skip('ride');
      const d = ds.data();
      if (!d || !d.available || d.pending_offer || d.ride_id) throw new Skip('driver');
      const attempt = r.attempts + 1;
      const id = `r${r.id}_${r.round}_${attempt}`;
      const duration_ms = s.offer_timeout_sec * 1000;
      tx.set(ctx.ref.offer(id), {
        ride_id: r.id, driver_id: cand.id, nurse_id: r.nurse_id, round: r.round, attempt, status: 'pending',
        distance_m: Math.round(cand.distance), offered_at: serverTimestamp(), duration_ms, responded_at: null,
        driver_name: d.name || cand.name || '', ...offerSnapshot(r),
      });
      tx.update(ctx.ref.ride(rideId), {
        current_offer: { id, driver_id: cand.id, offered_at: serverTimestamp(), duration_ms },
        attempts: attempt,
        offered_to: arrayUnion(cand.id),
      });
      tx.update(ctx.ref.driver(cand.id), { pending_offer: id });
    });
    return 'ok';
  } catch (e) {
    if (e instanceof Skip) return e.kind;
    if (denied(ctx, 'oferta', e)) return 'driver';
    throw e;
  }
}

/** Fecha a oferta vencida (para a corrida seguir ao próximo motorista). Devolve false se o servidor ainda não a considera vencida. */
export async function expireOffer(ctx, rideId, offerId, driverId) {
  try {
    await runTransaction(ctx.db, async (tx) => {
      const rs = await tx.get(ctx.ref.ride(rideId));
      const r = rs.data();
      if (!r || r.status !== 'searching' || r.current_offer?.id !== offerId) return;
      const [os, ds] = await Promise.all([tx.get(ctx.ref.offer(offerId)), tx.get(ctx.ref.driver(driverId))]);
      tx.update(ctx.ref.ride(rideId), { current_offer: null });
      if (os.exists() && os.data().status === 'pending') tx.update(ctx.ref.offer(offerId), { status: 'expired', responded_at: serverTimestamp() });
      if (ds.exists() && ds.data().pending_offer === offerId) tx.update(ctx.ref.driver(driverId), { pending_offer: null });
    });
    return true;
  } catch (e) {
    if (denied(ctx, 'expirar oferta', e)) return false;
    throw e;
  }
}

/** Prazo total da busca esgotado: encerra como "sem motorista" e libera a trava do enfermeiro. */
async function markNoDriver(ctx, rideId) {
  try {
    await runTransaction(ctx.db, async (tx) => {
      const rs = await tx.get(ctx.ref.ride(rideId));
      const r = rs.data();
      if (!r || r.status !== 'searching' || r.current_offer) return;
      const na = await tx.get(ctx.ref.nurseActive(r.nurse_id));
      tx.update(ctx.ref.ride(rideId), { status: 'no_driver' });
      if (na.exists() && na.data().ride_id === rideId) tx.delete(ctx.ref.nurseActive(r.nurse_id));
    });
    return true;
  } catch (e) {
    if (denied(ctx, 'sem motorista', e)) return false;
    throw e;
  }
}

/** Um passo do despacho. Devolve { done } quando não há mais o que fazer, ou { wait } com o tempo até o próximo passo. */
export async function step(ctx, rideId, known, grace = 0) {
  const r = known || data(await getDoc(ctx.ref.ride(rideId)));
  if (!r || r.status !== 'searching') return { done: true };
  const s = await getSettings(ctx);

  if (r.current_offer) {
    const left = offerLeft(ctx, r.current_offer);
    if (left > 0) return { wait: Math.min(left + 200 + grace, 15_000) };
    const ok = await expireOffer(ctx, rideId, r.current_offer.id, r.current_offer.driver_id);
    return { wait: ok ? 100 : 700 };
  }

  if (ctx.now() < searchDeadline(r)) {
    for (const cand of await eligibleDrivers(ctx, r, s)) {
      const out = await tryOffer(ctx, rideId, cand, s);
      if (out === 'ok') return { wait: 2000 };
      if (out === 'ride') return { wait: 400 };
    }
    return { wait: Math.min(POLL_MS, Math.max(300, searchDeadline(r) - ctx.now() + 100)) };
  }
  const ok = await markNoDriver(ctx, rideId);
  return { wait: ok ? 100 : 700 };
}

/** Mantém um laço de despacho por corrida enquanto ela estiver "procurando". */
/** `grace`: espera extra antes de agir (o app da administração só assume se a enfermagem não agir primeiro). */
export function createDispatcher(ctx, { grace = 0 } = {}) {
  const jobs = new Map(); // rideId -> { timer, busy, data }

  function schedule(id, delay) {
    const j = jobs.get(id);
    if (!j) return;
    clearTimeout(j.timer);
    j.timer = setTimeout(() => run(id), delay);
  }
  async function run(id) {
    const j = jobs.get(id);
    if (!j || j.busy) return;
    j.busy = true;
    let next = POLL_MS;
    try {
      const res = await step(ctx, id, j.data, grace);
      if (ctx.config.debug) console.warn(`[despacho] ${ctx.user?.login} ride ${id}:`, JSON.stringify(res));
      if (res.done) { jobs.delete(id); return; }
      next = res.wait;
      j.data = null; // a próxima volta lê o estado novo (do ouvinte ou do servidor)
    } catch (e) {
      console.warn('[despacho]', id, e?.code || e);
      next = POLL_MS;
      j.data = null;
    } finally {
      j.busy = false;
    }
    if (jobs.has(id)) schedule(id, next);
  }
  return {
    /** Chame a cada novidade da corrida (com os dados do ouvinte, se houver). */
    ensure(id, rideData = null) {
      if (rideData && rideData.status !== 'searching') { this.forget(id); return; }
      let j = jobs.get(id);
      if (!j) jobs.set(id, (j = { timer: null, busy: false, data: null }));
      j.data = rideData;
      schedule(id, grace);
    },
    forget(id) { const j = jobs.get(id); if (j) { clearTimeout(j.timer); jobs.delete(id); } },
    stop() { for (const j of jobs.values()) clearTimeout(j.timer); jobs.clear(); },
    get size() { return jobs.size; },
  };
}
