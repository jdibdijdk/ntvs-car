// Motorista: disponibilidade + envio de localização, ofertas de corrida e andamento (embarque → destino → concluir).
import { api } from '../api.js';
import { createMap, toLatLng } from '../map.js';
import { getPosition, watchPosition, keepAwake, geoErrorMessage } from '../geo.js';
import { getRoute, haversine, etaSeconds } from '../geoapi.js';
import { beep, buzz } from '../notify.js';
import {
  html, mount, raw, icon, onAction, offAction, toast, announce, confirmDialog, openDialog, withBusy, $,
  fmtDist, fmtDur, fmtTime, firstName, initials, telHref, mapsLink,
} from '../ui.js';
import { mobileShell } from './shell.js';
import { createHistory } from './history.js';
import { createSettings } from './settings.js';

const shortAddr = (a = '') => a.split(',').slice(0, 2).join(',').trim();
const RING = 175.9;

export function create({ session, logout }) {
  const user = session.user;
  const cfg = session.config;
  let shell, map, hist, settings, sheet;
  let alive = false;
  let stopWatch = null, heartbeat = null, ticker = null;
  let offerDlg = null, offerTimer = null, offerSound = null;

  const S = {
    available: false, loc: null, lastSent: 0, lastSentAt: 0,
    gps: 'idle', gpsMsg: '',
    ride: null, offer: null, done: null,
    route: null, routeFor: '',
    arrived: false, awake: false,
  };
  let viewKey = '';

  /* ───────── Localização ───────── */
  // Intervalos vêm da configuração: o modo Firebase gratuito grava a posição com menos frequência para poupar a cota.
  const interval = () => (S.ride ? (session.config.loc_ride_ms ?? 5000) : (session.config.loc_idle_ms ?? 15000));

  function onPosition(p) {
    S.loc = p; S.gps = 'ok'; S.gpsMsg = '';
    sendIfDue(p);
    checkArrival();
    if (S.ride) ensureRoute();
    drawMap();
    followIfNeeded();
    if (viewKey === 'accepted' || viewKey === 'in_progress' || viewKey === 'idle') updateLive();
  }

  async function sendIfDue(p, force = false) {
    const now = Date.now();
    if (!force && now - S.lastSentAt < interval()) return;
    if (!S.available && !S.ride) return;
    S.lastSentAt = now;
    try {
      await api.post('/driver/location', { lat: p.lat, lng: p.lng, accuracy: p.accuracy, heading: p.heading, speed: p.speed });
      S.lastSent = now;
      updateLive();
    } catch (e) {
      if (e.code === 'not_available') { S.available = false; stopTracking(); render(); }
    }
  }

  function startTracking() {
    if (stopWatch) return;
    stopWatch = watchPosition(onPosition, (err) => {
      S.gps = err.code === 1 ? 'denied' : 'error'; S.gpsMsg = geoErrorMessage(err);
      if (err.code === 1 && S.available) goOffline({ silent: true });
      render();
    });
    // Reenvia a última posição conhecida periodicamente: parado, o GPS pode não emitir novos eventos.
    heartbeat = setInterval(() => { if (S.loc && Date.now() - S.loc.at < 90_000) sendIfDue(S.loc); }, 5000);
    keepAwake(true).then((ok) => { S.awake = ok; render(); });
  }
  function stopTracking() {
    stopWatch?.(); stopWatch = null;
    clearInterval(heartbeat); heartbeat = null;
    keepAwake(false); S.awake = false;
  }

  async function goOnline(btn) {
    try {
      const p = await withBusy(btn, () => getPosition({ timeout: 20000 }));
      S.loc = p;
      const snap = await api.put('/driver/availability', { available: true, location: { lat: p.lat, lng: p.lng, accuracy: p.accuracy, heading: p.heading, speed: p.speed } });
      S.available = snap.available; S.lastSent = Date.now(); S.lastSentAt = Date.now(); S.gps = 'ok';
      startTracking();
      toast('Você está disponível. Mantenha o app aberto para receber corridas.');
      beep('soft');
    } catch (e) {
      S.gps = e.code === 1 ? 'denied' : 'error';
      S.gpsMsg = e.status ? e.message : geoErrorMessage(e);
      toast(S.gpsMsg, { type: 'error' });
    }
    render(); drawMap(); fitView();
  }

  async function goOffline({ silent = false } = {}) {
    try { await api.put('/driver/availability', { available: false }); } catch (e) { if (!silent) toast(e.message, { type: 'error' }); return; }
    S.available = false;
    if (!S.ride) stopTracking();
    if (!silent) toast('Você está indisponível. A localização não é mais compartilhada.');
    render();
  }

  /* ───────── Oferta ───────── */
  function showOffer(o) {
    if (S.ride) return; // já em corrida
    S.offer = { ...o, deadline: Date.now() + o.expires_in_ms };
    closeOfferDialog(false);
    const body = html`
      <div class="row-flex" style="margin-bottom:14px">
        <div class="countdown" id="cd" role="timer" aria-live="off">
          <svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true"><circle class="bg" cx="32" cy="32" r="28" fill="none" stroke-width="5"/><circle class="fg" id="cd-fg" cx="32" cy="32" r="28" fill="none" stroke-width="5" stroke-linecap="round" stroke-dasharray="${RING}" stroke-dashoffset="0"/></svg>
          <b id="cd-n">${Math.ceil(o.expires_in_ms / 1000)}</b>
        </div>
        <div class="grow"><div class="strong" style="font-size:1.25rem;line-height:1.25">Nova solicitação de corrida</div><div class="small muted">${o.nurse_name ? `Solicitada por ${o.nurse_name}` : ''}</div></div>
      </div>
      <div class="route">
        <div class="route-stop"><span class="pin"><i></i></span><span class="txt"><span class="lbl">Embarque</span><span class="addr">${shortAddr(o.origin.address)}</span></span></div>
        <div class="route-stop dest"><span class="pin"><i></i></span><span class="txt"><span class="lbl">Destino${o.destination.is_ntvs ? ' · NTVS' : ''}</span><span class="addr">${shortAddr(o.destination.address)}</span></span></div>
      </div>
      <div class="metrics mt">
        <div class="metric"><span class="v">${fmtDist(o.pickup_distance_m)}</span><span class="k">Até o embarque</span></div>
        <div class="metric"><span class="v">${fmtDist(o.est_distance_m ?? o.trip_distance_m)}</span><span class="k">${o.est_distance_m ? 'Viagem' : 'Viagem (linha reta)'}</span></div>
      </div>
      ${o.note ? html`<p class="small muted mt">${raw(icon('message-square-text', 14))} ${o.note}</p>` : ''}`;
    offerDlg = openDialog({
      title: '', body, cls: 'bottom', dismissible: false, labelledBy: false,
      footer: html`<button class="btn btn-secondary btn-lg" type="button" data-act="d-decline" data-busy="Recusando">Recusar</button><button class="btn btn-primary btn-lg" type="button" data-act="d-accept" data-busy="Aceitando" autofocus>${raw(icon('check', 20))}Aceitar corrida</button>`,
    });
    offerDlg.el.setAttribute('aria-label', 'Nova solicitação de corrida');
    announce('Nova solicitação de corrida. Você tem ' + Math.ceil(o.expires_in_ms / 1000) + ' segundos para responder.', true);
    const tickOffer = () => {
      const left = S.offer ? S.offer.deadline - Date.now() : 0;
      const n = Math.max(0, Math.ceil(left / 1000));
      $('#cd-n')?.replaceChildren(String(n));
      $('#cd-fg')?.setAttribute('stroke-dashoffset', String(RING * (1 - Math.max(0, left) / (o.duration_ms || 30000))));
      $('#cd')?.classList.toggle('low', n <= 8);
      if (left <= 0) { closeOfferDialog(true); toast('O tempo para responder acabou.'); }
    };
    offerTimer = setInterval(tickOffer, 250);
    const ring = () => { beep('offer'); buzz([300, 120, 300]); };
    ring(); offerSound = setInterval(ring, 2600);
    shell.setBadge('home', true);
  }

  function closeOfferDialog(clear = true) {
    clearInterval(offerTimer); clearInterval(offerSound);
    offerTimer = offerSound = null;
    const d = offerDlg; offerDlg = null;
    if (clear) S.offer = null;
    d?.close();
    shell?.setBadge('home', false);
  }

  /* ───────── Corrida ───────── */
  const distTo = (pt) => (S.loc && pt ? haversine(S.loc, pt) : null);
  const arrivalRadius = () => cfg.arrival_radius_m + Math.min(Math.max(S.loc?.accuracy || 0, 0), 100); // mesma regra do servidor

  function canComplete() {
    const r = S.ride;
    if (!r || r.status !== 'in_progress' || !S.loc) return false;
    return haversine(S.loc, r.destination) <= arrivalRadius();
  }

  function checkArrival() {
    const ok = canComplete();
    if (ok && !S.arrived) {
      S.arrived = true;
      sendIfDue(S.loc, true); // o servidor só libera "Concluir" com a posição de chegada: não espera o próximo ciclo de 5 s
      beep('soft'); buzz([200, 80, 200]); announce('Você chegou ao destino. O botão Concluir corrida está disponível.', true);
      render();
    } else if (!ok && S.arrived) { S.arrived = false; render(); }
  }

  const TOASTS = {
    'accepted>cancelled': 'A corrida foi cancelada.',
    'in_progress>cancelled': 'A administração encerrou a corrida.',
    'in_progress>completed': 'Corrida concluída pela administração.',
  };

  function applyRide(r) {
    const prev = S.ride;
    // Corrida que não é (mais) minha: vem da liberação ou de cancelamento
    if (r.driver?.id !== user.id || r.status === 'searching') {
      if (prev && prev.id === r.id) { S.ride = null; S.route = null; S.routeFor = ''; S.arrived = false; render(); }
      return;
    }
    S.ride = r;
    if (r.status === 'accepted' || r.status === 'in_progress') { S.done = null; closeOfferDialog(); ensureRoute(); startTracking(); }
    if (['cancelled', 'completed', 'no_driver'].includes(r.status)) {
      const msg = prev && TOASTS[`${prev.status}>${r.status}`];
      if (msg) { toast(msg, { type: r.status === 'cancelled' ? 'error' : 'info' }); beep('error'); }
      S.ride = null; S.route = null; S.routeFor = ''; S.arrived = false;
      if (r.status === 'completed') S.done = r;
      if (!S.available) stopTracking();
    }
    render(); fitView();
  }

  async function ensureRoute() {
    const r = S.ride;
    if (!r || !S.loc) return;
    const target = r.status === 'accepted' ? r.origin : r.destination;
    const key = `${r.status}|${S.loc.lat.toFixed(3)},${S.loc.lng.toFixed(3)}`;
    if (S.routeFor === key) return;
    S.routeFor = key;
    const route = await getRoute(S.loc, target);
    if (S.routeFor !== key || !alive) return;
    S.route = route;
    drawMap(); updateLive();
  }

  /* ───────── Renderização ───────── */
  function currentKey() {
    if (S.done && !S.ride) return 'done';
    if (S.ride?.status === 'accepted') return 'accepted';
    if (S.ride?.status === 'in_progress') return 'in_progress';
    return S.available ? 'online' : 'offline';
  }

  const gpsBanner = () => {
    if (S.gps === 'denied') return html`<div class="banner banner-danger" role="alert">${raw(icon('ban', 18))}<div><strong>Localização bloqueada.</strong> Sem ela você não recebe corridas. Libere nos ajustes do navegador ou do aparelho e tente de novo.</div></div>`;
    if (S.gps === 'error') return html`<div class="banner banner-warn" role="status">${raw(icon('triangle-alert', 18))}<div>${S.gpsMsg}</div></div>`;
    return '';
  };

  function viewOffline() {
    return html`
      <div class="sheet-greet">Olá, ${firstName(user.name)}</div>
      <div class="avail-card"><div class="lead">${raw(icon('power', 26))}</div><div class="grow"><div class="t">Você está indisponível</div><div class="s">Fique disponível para receber corridas.</div></div></div>
      <div class="stack mt">
        ${gpsBanner()}
        <button class="btn btn-primary btn-lg btn-block big-toggle" type="button" data-act="d-online" data-busy="Obtendo localização">${raw(icon('locate-fixed', 22))}Ficar disponível</button>
        <p class="xs muted center">Ao ficar disponível, o app pede acesso à sua localização e a envia ao NTVS enquanto estiver aberto. Ao ficar indisponível, o envio para.</p>
      </div>`;
  }

  function viewOnline() {
    const age = S.lastSent ? fmtTime(S.lastSent) : '—';
    return html`
      <div class="sheet-greet">Olá, ${firstName(user.name)}</div>
      <div class="avail-card on"><div class="lead" style="display:grid;place-items:center">${raw(icon('circle-check', 28))}</div><div class="grow"><div class="t">Você está disponível</div><div class="s" role="status">Aguardando solicitações…</div></div></div>
      <div class="stack mt">
        ${gpsBanner()}
        <div class="metrics">
          <div class="metric"><span class="v" id="live-sent">${age}</span><span class="k">Última localização enviada</span></div>
          <div class="metric"><span class="v" id="live-acc">${S.loc ? fmtDist(S.loc.accuracy) : '—'}</span><span class="k">Precisão do GPS</span></div>
        </div>
        <div class="banner">${raw(icon('smartphone', 18))}<div>Mantenha o app <strong>aberto</strong>${S.awake ? ' (a tela fica ligada automaticamente)' : ' e a tela ligada'} para receber corridas. Você também será avisado por notificação.</div></div>
        <button class="btn btn-secondary btn-lg btn-block big-toggle" type="button" data-act="d-offline" data-busy="Aguarde">${raw(icon('power', 22))}Ficar indisponível</button>
      </div>`;
  }

  const nurseCard = (r) => html`
    <div class="driver-card">
      <div class="avatar avatar-lg" aria-hidden="true">${initials(r.nurse?.name)}</div>
      <div class="grow"><div class="small muted">Passageiro(a)</div><div class="strong truncate">${r.nurse?.name}</div></div>
      ${r.nurse?.phone ? html`<a class="btn btn-soft btn-icon" href="${telHref(r.nurse.phone)}" aria-label="Ligar para ${r.nurse.name}">${raw(icon('phone', 20))}</a>` : ''}
    </div>`;

  function viewAccepted() {
    const r = S.ride;
    const d = distTo(r.origin);
    const dist = S.route ? S.route.distance_m : d != null ? d * 1.35 : null;
    const eta = S.route ? S.route.duration_s : d != null ? etaSeconds(d) : null;
    return html`
      <div class="steps" aria-hidden="true"><i class="on"></i><i></i><i></i></div>
      <div class="row-flex mt" style="align-items:flex-end;justify-content:space-between">
        <div><h2 class="sheet-title">Vá até o embarque</h2><p class="sheet-sub" id="live-dist">${dist != null ? `A ${fmtDist(dist)}` : 'Obtendo sua localização…'}</p></div>
        ${eta != null ? html`<div class="eta"><b id="live-eta">${fmtDur(eta)}</b></div>` : ''}
      </div>
      <div class="stack mt">
        ${nurseCard(r)}
        <div class="route">
          <div class="route-stop"><span class="pin"><i></i></span><span class="txt"><span class="lbl">Embarque</span><span class="addr">${shortAddr(r.origin.address)}</span></span></div>
          <div class="route-stop dest"><span class="pin"><i></i></span><span class="txt"><span class="lbl">Destino${r.destination.is_ntvs ? ' · NTVS' : ''}</span><span class="addr">${shortAddr(r.destination.address)}</span></span></div>
        </div>
        ${r.note ? html`<p class="small muted">${raw(icon('message-square-text', 14))} ${r.note}</p>` : ''}
        <a class="btn btn-secondary btn-block" href="${mapsLink(r.origin.lat, r.origin.lng)}" target="_blank" rel="noopener">${raw(icon('navigation', 18))}Abrir rota no app de mapas</a>
        <button class="btn btn-primary btn-lg btn-block" type="button" data-act="d-start" data-busy="Iniciando">${raw(icon('car', 20))}Iniciar corrida</button>
        <button class="btn btn-danger-ghost btn-block" type="button" data-act="d-release">Desistir da corrida</button>
      </div>`;
  }

  function viewTrip() {
    const r = S.ride;
    const d = distTo(r.destination);
    const dist = S.route ? S.route.distance_m : d != null ? d * 1.35 : null;
    const total = haversine(r.origin, r.destination);
    const pct = d != null && total > 0 ? Math.max(4, Math.min(100, Math.round((1 - d / total) * 100))) : 8;
    const arrived = canComplete();
    return html`
      <div class="steps" aria-hidden="true"><i class="on"></i><i class="on"></i><i class="${arrived ? 'on' : ''}"></i></div>
      <div class="mt"><h2 class="sheet-title">${arrived ? 'Você chegou ao destino' : 'Rumo ao destino'}</h2>
        <p class="sheet-sub" id="live-dist">${arrived ? shortAddr(r.destination.address) : dist != null ? `Faltam ${fmtDist(dist)} · ${shortAddr(r.destination.address)}` : shortAddr(r.destination.address)}</p></div>
      ${arrived ? '' : html`<div class="progress mt" role="progressbar" aria-label="Progresso até o destino" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>`}
      <div class="stack mt">
        ${nurseCard(r)}
        ${arrived
          ? html`<button class="btn btn-primary btn-lg btn-block big-toggle" type="button" data-act="d-complete" data-busy="Concluindo">${raw(icon('flag', 22))}Concluir corrida</button>`
          : html`<div class="banner">${raw(icon('info', 18))}<div>O botão <strong>Concluir corrida</strong> aparece quando você chegar ao destino (a até ${fmtDist(cfg.arrival_radius_m)}).</div></div>`}
        <a class="btn btn-secondary btn-block" href="${mapsLink(r.destination.lat, r.destination.lng)}" target="_blank" rel="noopener">${raw(icon('navigation', 18))}Abrir rota no app de mapas</a>
      </div>`;
  }

  function viewDone() {
    const r = S.done;
    const dur = r.completed_at && r.started_at ? (r.completed_at - r.started_at) / 1000 : null;
    return html`
      <div class="empty" style="padding:8px"><div class="ring-icon" style="background:var(--ok-soft);color:var(--ok-ink)">${raw(icon('circle-check', 32))}</div>
        <h2 class="sheet-title">Corrida concluída</h2><p>Os dados do trajeto foram enviados à administração.</p></div>
      <div class="metrics mt"><div class="metric"><span class="v">${fmtDist(r.distance_m)}</span><span class="k">Distância</span></div><div class="metric"><span class="v">${fmtDur(dur)}</span><span class="k">Duração</span></div></div>
      <button class="btn btn-primary btn-lg btn-block mt-lg" type="button" data-act="d-done">${S.available ? 'Continuar disponível' : 'Voltar ao início'}</button>`;
  }

  const VIEWS = { offline: viewOffline, online: viewOnline, accepted: viewAccepted, in_progress: viewTrip, done: viewDone };

  function render() {
    if (!alive || !sheet) return;
    const key = currentKey();
    mount(sheet, VIEWS[key]());
    if (key !== viewKey) {
      sheet.classList.remove('enter'); void sheet.offsetWidth; sheet.classList.add('enter'); sheet.scrollTop = 0;
      viewKey = key;
      requestAnimationFrame(fitView);
      if (key === 'accepted') announce('Corrida aceita. Vá até o embarque.');
    }
    const pill = $('#pill');
    if (pill) {
      pill.classList.toggle('is-on', S.available);
      pill.querySelector('span:last-child').textContent = S.ride ? 'Em corrida' : S.available ? 'Disponível' : 'Indisponível';
    }
    drawMap();
  }

  /** Atualiza só os números que mudam a cada posição, sem recriar a sheet. */
  function updateLive() {
    if (!alive) return;
    if (viewKey === 'online') {
      $('#live-sent')?.replaceChildren(S.lastSent ? fmtTime(S.lastSent) : '—');
      $('#live-acc')?.replaceChildren(S.loc ? fmtDist(S.loc.accuracy) : '—');
    } else if (viewKey === 'accepted' || viewKey === 'in_progress') {
      const r = S.ride; if (!r) return;
      const d = distTo(viewKey === 'accepted' ? r.origin : r.destination);
      const dist = S.route ? S.route.distance_m : d != null ? d * 1.35 : null;
      if (viewKey === 'accepted') {
        $('#live-dist')?.replaceChildren(dist != null ? `A ${fmtDist(dist)}` : 'Obtendo sua localização…');
        const eta = S.route ? S.route.duration_s : d != null ? etaSeconds(d) : null;
        if (eta != null) $('#live-eta')?.replaceChildren(fmtDur(eta));
      } else if (!canComplete() && dist != null) {
        $('#live-dist')?.replaceChildren(`Faltam ${fmtDist(dist)} · ${shortAddr(r.destination.address)}`);
        const total = haversine(r.origin, r.destination);
        if (d != null && total > 0) $('.progress > i')?.setAttribute('style', `width:${Math.max(4, Math.min(100, Math.round((1 - d / total) * 100)))}%`);
      }
    }
  }

  /* ───────── Mapa ───────── */
  const insets = () => (window.innerWidth >= 720 ? { left: 432, bottom: 32, top: 70 } : { left: 24, bottom: Math.min(sheet?.offsetHeight || 0, window.innerHeight * 0.8) + 24, top: 70 });
  function fitView() {
    if (!map || shell?.current !== 'home') return;
    const r = S.ride;
    const pts = [];
    if (r?.status === 'accepted') pts.push(toLatLng(S.loc), toLatLng(r.origin));
    else if (r?.status === 'in_progress') pts.push(toLatLng(S.loc), toLatLng(r.destination));
    else pts.push(toLatLng(S.loc));
    if (!pts.filter(Boolean).length && cfg.ntvs.configured) pts.push(toLatLng(cfg.ntvs));
    map.fit(pts, insets());
  }
  /** Durante a corrida, reenquadra o mapa quando o carro sai da área visível (acima da sheet). */
  function followIfNeeded() {
    if (!map || shell?.current !== 'home' || !S.ride || !S.loc) return;
    const pt = map.map.latLngToContainerPoint([S.loc.lat, S.loc.lng]);
    const size = map.map.getSize(); const ins = insets();
    if (pt.x < 40 || pt.x > size.x - 40 || pt.y < ins.top || pt.y > size.y - ins.bottom) fitView();
  }
  function drawMap() {
    if (!map) return;
    const r = S.ride;
    if (S.loc) map.marker('me', toLatLng(S.loc), { kind: 'car', state: S.available || r ? '' : 'off' }); else map.removeMarker('me');
    if (r && r.status === 'accepted') { map.marker('origin', toLatLng(r.origin), { kind: 'origin' }); map.removeMarker('dest'); }
    else if (r) { map.removeMarker('origin'); map.marker('dest', toLatLng(r.destination), { kind: 'dest' }); }
    else { map.removeMarker('origin'); map.removeMarker('dest'); }
    map.removeRoute('r');
    if (r && S.route) map.route('r', S.route.coords, { dashed: !!S.route.estimated });
  }

  /* ───────── Eventos e ações ───────── */
  function onEvent(type, data) {
    if (type === 'offer') showOffer(data.offer);
    else if (type === 'offer_closed') {
      if (S.offer?.id === data.offer_id) {
        closeOfferDialog();
        if (data.reason === 'expired') toast('A solicitação expirou.');
        else if (data.reason === 'cancelled') toast('A enfermagem cancelou a solicitação.', { type: 'error' });
      }
    } else if (type === 'ride') applyRide(data.ride);
  }

  function applySnapshot(snap) {
    S.available = snap.available;
    if (snap.location && !S.loc) S.loc = { lat: snap.location.lat, lng: snap.location.lng, accuracy: snap.location.accuracy, at: snap.location.at };
    if (snap.ride) { S.ride = snap.ride; S.done = null; ensureRoute(); } else if (S.ride) { S.ride = null; S.route = null; S.routeFor = ''; }
    if (snap.offer && !S.ride) { if (S.offer?.id !== snap.offer.id) showOffer(snap.offer); } else if (S.offer && !snap.offer) closeOfferDialog();
    if (S.available || S.ride) startTracking(); else stopTracking();
    render();
  }

  async function refresh() {
    try { applySnapshot(await api.get('/driver/state')); } catch { /* offline */ }
  }

  const act = {
    'd-online': (btn) => goOnline(btn),
    'd-offline': (btn) => withBusy(btn, () => goOffline()),
    'd-accept': async (btn) => {
      const o = S.offer; if (!o) return;
      try {
        const { ride } = await withBusy(btn, () => api.post(`/offers/${o.id}/accept`));
        closeOfferDialog(); S.ride = ride; S.done = null; applyRide(ride); beep('soft'); buzz([80]);
      } catch (e) { closeOfferDialog(); toast(e.message, { type: 'error' }); refresh(); }
    },
    'd-decline': async (btn) => {
      const o = S.offer; if (!o) return;
      try { await withBusy(btn, () => api.post(`/offers/${o.id}/decline`)); toast('Solicitação recusada. Passamos para o próximo motorista.'); } catch (e) { toast(e.message, { type: 'error' }); }
      closeOfferDialog();
    },
    'd-start': async (btn) => {
      try { const { ride } = await withBusy(btn, () => api.post(`/driver/rides/${S.ride.id}/start`)); S.ride = ride; S.route = null; S.routeFor = ''; ensureRoute(); render(); fitView(); toast('Corrida iniciada. Boa viagem!'); } catch (e) { toast(e.message, { type: 'error' }); }
    },
    'd-complete': async (btn) => {
      try {
        const { ride } = await withBusy(btn, async () => {
          if (S.loc) await sendIfDue(S.loc, true); // garante que o servidor tem a posição atual antes de validar a chegada
          return api.post(`/driver/rides/${S.ride.id}/complete`);
        });
        S.ride = null; S.done = ride; S.route = null; S.routeFor = ''; S.arrived = false;
        if (!S.available) stopTracking();
        render(); toast('Corrida concluída.'); beep('soft'); buzz([100, 60, 100]);
      } catch (e) { toast(e.message, { type: 'error' }); if (e.code === 'not_at_destination') { S.arrived = false; render(); } }
    },
    'd-release': async () => {
      const r = S.ride; if (!r) return;
      const ok = await confirmDialog({ title: 'Desistir desta corrida?', message: 'A solicitação volta para a fila e será oferecida ao próximo motorista mais próximo. A enfermagem será avisada.', confirmLabel: 'Desistir da corrida', cancelLabel: 'Continuar corrida', danger: true });
      if (!ok) return;
      try { await api.post(`/driver/rides/${r.id}/release`); S.ride = null; S.route = null; S.routeFor = ''; render(); toast('Você desistiu da corrida.'); } catch (e) { toast(e.message, { type: 'error' }); }
    },
    'd-done': () => { S.done = null; render(); fitView(); },
  };

  function mountView(root) {
    alive = true;
    shell = mobileShell(root, {
      tabs: [
        { id: 'home', label: 'Início', icon: 'map', map: true },
        { id: 'corridas', label: 'Corridas', icon: 'history' },
        { id: 'ajustes', label: 'Ajustes', icon: 'settings' },
      ],
      onShow: (id) => {
        if (id === 'home') requestAnimationFrame(() => { map?.invalidate(); fitView(); });
        if (id === 'corridas') hist.load();
        if (id === 'ajustes') settings.refresh();
      },
    });
    const home = shell.sections.home;
    mount(home, html`
      <div id="map" class="map" role="application" aria-label="Mapa"></div>
      <div class="map-top"><div class="status-pill" id="pill"><span class="dot" aria-hidden="true"></span><span>Indisponível</span></div></div>
      <div class="map-fabs"><button class="btn btn-fab" type="button" data-act="d-locate" aria-label="Centralizar na minha localização">${raw(icon('locate-fixed', 20))}</button></div>
      <div class="sheet" id="sheet" role="region" aria-label="Disponibilidade e corrida"></div>`);
    sheet = $('#sheet', home);
    map = createMap($('#map', home), { tileUrl: cfg.tileUrl, attribution: cfg.tileAttribution });
    if (cfg.ntvs.configured) map.map.setView([cfg.ntvs.lat, cfg.ntvs.lng], 13);
    hist = createHistory(shell.sections.corridas, { role: 'driver' });
    settings = createSettings(shell.sections.ajustes, { session, logout });
    onAction({ ...act, 'd-locate': async () => { try { S.loc = await getPosition({ timeout: 10000 }); drawMap(); fitView(); } catch (e) { toast(geoErrorMessage(e), { type: 'error' }); } } });
    window.addEventListener('resize', onResize);
    ticker = setInterval(() => { if (S.offer && !offerDlg) closeOfferDialog(); }, 2000);
    render();
    if (session.driver) applySnapshot(session.driver); else refresh();
    // Se a página foi recarregada com disponibilidade ativa, o servidor ainda mostra "disponível": retoma o GPS.
  }
  const onResize = () => { map?.invalidate(); fitView(); };

  return {
    mount: mountView,
    unmount() { alive = false; stopTracking(); closeOfferDialog(); clearInterval(ticker); window.removeEventListener('resize', onResize); offAction([...Object.keys(act), 'd-locate']); shell?.destroy(); hist?.destroy(); settings?.destroy(); map?.destroy(); },
    onEvent, refresh,
  };
}
