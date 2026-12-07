// Tempo real: no lugar do SSE do servidor, ouvintes do Firestore (onSnapshot) emitem os MESMOS eventos
// que o front-end já trata: ride, offer, offer_closed, driver_location e driver.
//
//   enfermagem → nurse_active/{eu} → a corrida ativa + a posição do motorista; também "empurra" o despacho
//   motorista  → driver_state/{eu} → oferta pendente (offers/{id}) e corrida em andamento (rides/{id})
//   admin      → corridas das últimas 36 h + todos os motoristas; também assume o despacho de corridas paradas
import { onSnapshot, getDoc, query, where, collection } from 'firebase/firestore';
import { data, ms, offerLeft, syncClock } from './context.js';
import { declineOffer } from './rides.js';
import { locOf, offerView, rideView } from './views.js';

const ADMIN_VIEW = { role: 'admin', id: 0 };
const CLOCK_EVERY_MS = 15 * 60_000;
const CLOSE_REASON = { expired: 'expired', cancelled: 'cancelled', declined: 'declined' };

export function createEvents(ctx, emit) {
  const unsubs = [];
  let timers = [];
  let stopped = false;
  const sub = (u) => { unsubs.push(u); return u; };
  const onErr = (e) => {
    if (stopped) return;
    if (e?.code === 'permission-denied') ctx.handlers?.denied?.();
    else console.warn('[tempo real]', e?.code || e);
  };

  /* ───────── enfermagem ───────── */
  function startNurse() {
    const me = ctx.user;
    let curId = null, rideUnsub = null, drvUnsub = null;
    function watchRide(id) {
      if (curId === id) return;
      rideUnsub?.(); drvUnsub?.();
      curId = id;
      let driverId = null, loc = null;
      rideUnsub = onSnapshot(ctx.ref.ride(id), (snap) => {
        const r = data(snap);
        if (!r || stopped) return;
        if (r.status === 'searching') ctx.dispatcher.ensure(id, r); else ctx.dispatcher.forget(id);
        const want = (r.status === 'accepted' || r.status === 'in_progress') ? r.driver_id : null;
        if (want !== driverId) {
          drvUnsub?.(); drvUnsub = null; driverId = want; loc = null;
          if (want) {
            drvUnsub = onSnapshot(ctx.ref.driver(want), (ds) => {
              const d = data(ds);
              if (!d || d.lat == null || stopped) return;
              loc = locOf(d);
              emit('driver_location', { ride_id: id, lat: d.lat, lng: d.lng, heading: d.heading ?? null, at: ms(d.loc_at) });
            }, onErr);
          }
        }
        emit('ride', { ride: rideView(r, me, loc) });
      }, onErr);
    }
    sub(onSnapshot(ctx.ref.nurseActive(me.id), (snap) => { const na = data(snap); if (na) watchRide(na.ride_id); }, onErr));
    sub(() => { rideUnsub?.(); drvUnsub?.(); });
  }

  /* ───────── motorista ───────── */
  function startDriver() {
    const me = ctx.user;
    let curRide = null, rideUnsub = null;
    // Um ouvinte por oferta, mantido até ela fechar: o aviso de "reserva limpa" (driver_state) chega ANTES do status final
    // da oferta, então não dá para encerrar o ouvinte quando pending_offer volta a ficar vazio.
    const offers = new Map(); // id -> { unsub, timer, shown }

    function closeOwnExpired(o, id, rec) {
      clearTimeout(rec.timer);
      rec.timer = setTimeout(async () => {
        for (let i = 0; i < 3; i++) {
          try { await declineOffer(ctx, id, 'expired'); return; } catch (e) {
            if (ctx.config.debug) console.warn('[oferta] fechar a própria oferta vencida:', e.code, e.message);
            if (e.code === 'offer_closed' || stopped) return;
            await new Promise((r) => setTimeout(r, 1200));
          }
        }
      }, Math.max(0, offerLeft(ctx, o)) + 400);
    }

    function watchOffer(id) {
      if (!id || offers.has(id)) return;
      const rec = { unsub: null, timer: null, shown: false };
      offers.set(id, rec);
      rec.unsub = onSnapshot(ctx.ref.offer(id), (snap) => {
        const o = data(snap);
        if (!o || stopped) return;
        if (o.status === 'pending') {
          const view = offerView({ ...o, id }, ctx.now());
          if (view.expires_in_ms > 0 && !rec.shown) { rec.shown = true; emit('offer', { offer: view }); }
          closeOwnExpired(o, id, rec);
        } else {
          clearTimeout(rec.timer);
          if (rec.shown) emit('offer_closed', { offer_id: id, reason: CLOSE_REASON[o.status] || 'closed' });
          rec.unsub?.();
          offers.delete(id);
        }
      }, onErr);
    }

    async function finalRide(id) {
      try {
        const r = data(await getDoc(ctx.ref.ride(id)));
        if (r && r.driver_id === me.id) emit('ride', { ride: rideView(r, me) });
      } catch { /* a corrida deixou de ser do motorista (desistência): nada a mostrar */ }
    }
    function watchRide(id) {
      const prev = curRide;
      rideUnsub?.(); rideUnsub = null;
      curRide = id;
      if (prev && !id) finalRide(prev);
      if (!id) { ctx.cache.ride = null; return; }
      rideUnsub = onSnapshot(ctx.ref.ride(id), (snap) => {
        const r = data(snap);
        if (!r || stopped) return;
        ctx.cache.ride = { id, status: r.status };
        emit('ride', { ride: rideView(r, me) });
      }, onErr);
    }

    sub(onSnapshot(ctx.ref.driver(me.id), (snap) => {
      const ds = data(snap);
      if (!ds || stopped) return;
      ctx.cache.drv = ds;
      watchOffer(ds.pending_offer || null);
      if ((ds.ride_id || null) !== curRide) watchRide(ds.ride_id || null);
    }, onErr));
    sub(() => {
      rideUnsub?.();
      for (const rec of offers.values()) { rec.unsub?.(); clearTimeout(rec.timer); }
      offers.clear();
    });
  }

  /* ───────── administração ───────── */
  function startAdmin() {
    let firstRides = true, firstDrivers = true;
    const since = new Date(Date.now() - 36 * 3600_000);
    sub(onSnapshot(query(collection(ctx.db, 'rides'), where('requested_at', '>=', since)), (qs) => {
      if (stopped) return;
      for (const ch of qs.docChanges()) {
        if (ch.type === 'removed') continue;
        const r = data(ch.doc);
        if (!firstRides) emit('ride', { ride: rideView(r, ADMIN_VIEW) });
        if (r.status === 'searching') ctx.dispatcher.ensure(r.id, r); else ctx.dispatcher.forget(r.id);
      }
      firstRides = false;
    }, onErr));
    sub(onSnapshot(collection(ctx.db, 'driver_state'), (qs) => {
      if (stopped) return;
      for (const ch of qs.docChanges()) {
        if (ch.type === 'removed' || firstDrivers) continue;
        const d = data(ch.doc);
        emit('driver', {
          id: Number(ch.doc.id), name: d.name, available: !!d.available, busy: !!d.ride_id,
          lat: d.lat ?? null, lng: d.lng ?? null, loc_at: ms(d.loc_at), heading: d.heading ?? null,
        });
      }
      firstDrivers = false;
    }, onErr));
  }

  return {
    start() {
      stopped = false;
      const role = ctx.user.role;
      if (role === 'nurse') startNurse();
      else if (role === 'driver') startDriver();
      else if (role === 'admin') startAdmin();
      const t = setInterval(() => syncClock(ctx), CLOCK_EVERY_MS);
      timers.push(t);
    },
    stop() {
      stopped = true;
      for (const u of unsubs.splice(0)) { try { u(); } catch { /* já encerrado */ } }
      for (const t of timers.splice(0)) { clearInterval(t); clearTimeout(t); }
      ctx.dispatcher?.stop();
    },
  };
}
