// Enfermagem: pede o motorista, acompanha a corrida no mapa, vê histórico e ajustes.
import { api } from '../api.js';
import { createMap, toLatLng } from '../map.js';
import { getPosition, geoErrorMessage, permissionState, keepAwake } from '../geo.js';
import { searchPlaces, reverseGeocode, getRoute, estimate, haversine, etaSeconds, addressOf } from '../geoapi.js';
import { beep, buzz } from '../notify.js';
import {
  html, mount, raw, icon, onAction, offAction, onForm, toast, announce, confirmDialog, withBusy, debounce, $, esc,
  fmtDist, fmtDur, fmtTime, firstName, initials, telHref,
} from '../ui.js';
import { mobileShell } from './shell.js';
import { createHistory } from './history.js';
import { createSettings } from './settings.js';
import { brandMark } from './auth.js';

const ACTIVE = ['searching', 'accepted', 'in_progress'];
const shortAddr = (a = '') => a.split(',').slice(0, 2).join(',').trim();

export function create({ session, logout }) {
  const user = session.user;
  const cfg = session.config;
  let shell, map, hist, settings, sheet, tick;
  let alive = false;

  const S = {
    origin: null,          // { lat, lng, address, label, source }
    dest: null,            // { lat, lng, address, ntvs }
    ride: null,            // corrida atual (ativa ou recém-finalizada)
    editing: null,         // 'origin' | 'dest' | null — qual campo está sendo buscado
    pick: null,            // 'origin' | 'dest' — escolhendo no mapa
    tentative: null,       // ponto tocado no mapa, aguardando confirmação
    route: null, routeFor: '',
    note: '',
    q: '', results: [], searchState: 'idle', searchMsg: '',
    gps: 'pending', gpsMsg: '', me: null,
    driverRoute: null, driverRouteFor: '',
    busy: false,
  };
  let viewKey = '';
  let searchAbort = null;

  /* ───────── Localização ───────── */
  async function locate({ recenter = false, silent = false } = {}) {
    S.gps = 'pending';
    try {
      const p = await getPosition({ timeout: 15000, maximumAge: 10000 });
      S.me = p; S.gps = 'ok'; S.gpsMsg = '';
      if (!S.origin || S.origin.source === 'gps') {
        S.origin = { lat: p.lat, lng: p.lng, address: '', label: 'Minha localização', source: 'gps' };
        reverseGeocode(p).then((r) => { if (S.origin?.source === 'gps' && r.title) { S.origin.address = addressOf(r); render(); } }).catch(() => {});
      }
      if (recenter) fitView();
    } catch (e) {
      S.gps = 'error'; S.gpsMsg = geoErrorMessage(e);
      if (!silent) toast(S.gpsMsg, { type: 'error' });
    }
    if (alive) { drawMap(); render(); if (!recenter) fitView(); }
  }

  /* ───────── Visões da sheet ───────── */
  function currentKey() {
    const r = S.ride;
    if (r) {
      if (r.status === 'searching') return 'searching';
      if (r.status === 'no_driver') return 'no_driver';
      if (r.status === 'accepted') return 'accepted';
      if (r.status === 'in_progress') return 'in_progress';
      if (r.status === 'completed') return 'completed';
    }
    if (S.pick) return 'pick';
    if (S.editing === 'origin' || (S.dest && !S.origin)) return 'origin';
    if (S.origin && S.dest && S.editing !== 'dest') return 'confirm';
    return 'idle';
  }

  const originBlock = () => html`
    <button class="route-stop" type="button" data-act="n-edit-origin">
      <span class="pin"><i></i></span>
      <span class="txt"><span class="lbl">Saindo de</span>
        <span class="addr">${S.origin ? html`${S.origin.label || shortAddr(S.origin.address)}${S.origin.label && S.origin.address ? html`<span class="muted small" style="display:block;font-weight:400">${shortAddr(S.origin.address)}</span>` : ''}` : S.gps === 'pending' ? 'Localizando…' : 'Defina o ponto de partida'}</span></span>
      <span class="edit">${raw(icon('pencil', 16))}<span class="sr-only"> Alterar ponto de partida</span></span>
    </button>`;

  const gpsBanner = () => (S.gps === 'error' && !S.origin ? html`
    <div class="banner banner-warn" role="status">${raw(icon('triangle-alert', 18))}<div>${S.gpsMsg}<br><button class="btn btn-secondary btn-sm" type="button" data-act="n-locate">${raw(icon('refresh-cw', 16))}Tentar de novo</button></div></div>` : '');

  function resultsBlock() {
    if (S.searchState === 'loading') return html`<div class="search-results" aria-hidden="true"><div class="list-row"><div class="body"><div class="skeleton sk-line" style="width:70%"></div></div></div><div class="list-row"><div class="body"><div class="skeleton sk-line" style="width:55%"></div></div></div></div>`;
    if (S.searchState === 'error') return html`<div class="banner banner-warn mt" role="status">${raw(icon('wifi-off', 18))}<div>${S.searchMsg}</div></div>`;
    if (S.searchState === 'empty') return html`<p class="small muted mt" role="status">Nada encontrado para “${S.q}”. Tente outro nome ou marque o ponto no mapa.</p>`;
    if (!S.results.length) return '';
    return html`<ul class="search-results" style="list-style:none;margin:8px 0 0;padding:0" aria-label="Resultados da busca">${S.results.map((r, i) => html`
      <li><button class="list-row" type="button" data-act="n-pick-result" data-i="${i}"><div class="lead">${raw(icon('map-pin', 18))}</div><div class="body"><div class="title">${r.title}</div><div class="sub">${r.subtitle}</div></div></button></li>`)}</ul>`;
  }

  function searchField(kind) {
    const isOrigin = kind === 'origin';
    return html`
      <div class="field">
        <label class="sr-only" for="q">${isOrigin ? 'Buscar ponto de partida' : 'Buscar destino'}</label>
        <div class="input-wrap has-icon ${S.q ? 'has-trail' : ''}">
          ${raw(icon('search', 18))}
          <input class="input" id="q" type="search" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="search" placeholder="${isOrigin ? 'Buscar ponto de partida' : 'Buscar endereço ou local'}" value="${S.q}" aria-controls="results">
          ${S.q ? html`<button class="btn btn-ghost btn-icon trail" type="button" data-act="n-clear-q" aria-label="Limpar busca">${raw(icon('x', 18))}</button>` : ''}
        </div>
      </div>
      <div id="results" aria-live="polite">${resultsBlock()}</div>`;
  }

  const ntvsQuick = () => {
    const n = cfg.ntvs;
    return html`
      <button class="quick-ntvs" type="button" data-act="n-ntvs" ${n.configured ? '' : 'disabled'} aria-describedby="${n.configured ? '' : 'ntvs-help'}">
        <span class="lead">${raw(icon('building-2', 22))}</span>
        <span><span class="t" style="display:block">${n.short} · ${n.name}</span>
          <span class="s" style="display:block" ${n.configured ? '' : 'id="ntvs-help"'}>${n.configured ? (n.address || 'Local pré-definido') : 'O administrador ainda não definiu este local.'}</span></span>
      </button>`;
  };

  function viewIdle() {
    return html`
      <div class="sheet-greet">Olá, ${firstName(user.name)}</div>
      <h1 class="sheet-title">Aonde você gostaria de ir hoje?</h1>
      <div class="stack mt">
        ${searchField('dest')}
        ${!S.q ? html`${originBlock()}${gpsBanner()}` : ''}
      </div>
      ${!S.q ? html`<div class="quick">${ntvsQuick()}
        <div class="chips"><button class="chip" type="button" data-act="n-pick-map" data-kind="dest">${raw(icon('map-pin', 18))}Marcar no mapa</button></div></div>` : ''}`;
  }

  function viewOrigin() {
    return html`
      <h2 class="sheet-title">De onde você sai?</h2>
      <p class="sheet-sub">${S.dest ? `Destino: ${shortAddr(S.dest.address)}` : 'Escolha o ponto de partida.'}</p>
      <div class="stack mt">
        ${searchField('origin')}
        ${!S.q ? html`<div class="chips">
          <button class="chip" type="button" data-act="n-use-gps">${raw(icon('locate-fixed', 18))}Usar minha localização</button>
          <button class="chip" type="button" data-act="n-pick-map" data-kind="origin">${raw(icon('map-pin', 18))}Marcar no mapa</button></div>
          ${gpsBanner()}
          <button class="btn btn-ghost btn-block" type="button" data-act="n-back">${S.origin ? 'Voltar' : 'Cancelar'}</button>` : ''}
      </div>`;
  }

  function viewPick() {
    const t = S.tentative;
    const what = S.pick === 'origin' ? 'ponto de partida' : 'destino';
    return html`
      <h2 class="sheet-title">${t ? 'Confirmar este ponto?' : `Toque no mapa para marcar o ${what}`}</h2>
      ${t ? html`<div class="route-stop ${S.pick === 'dest' ? 'dest' : ''}" style="margin-top:8px"><span class="pin"><i></i></span><span class="txt"><span class="lbl">${what}</span><span class="addr">${t.loading ? 'Buscando endereço…' : t.address || 'Ponto marcado no mapa'}</span></span></div>` : html`<p class="sheet-sub">Dê um toque longo ou arraste o mapa até encontrar o local.</p>`}
      <div class="btn-row mt-lg">
        <button class="btn btn-secondary" type="button" data-act="n-pick-cancel">Cancelar</button>
        <button class="btn btn-primary" type="button" data-act="n-pick-ok" ${t ? '' : 'disabled'}>Confirmar ponto</button>
      </div>`;
  }

  const metricsBlock = (r) => html`
    <div class="metrics" aria-live="polite">
      <div class="metric"><span class="v">${r ? fmtDist(r.distance_m) : html`<span class="skeleton sk-line" style="display:inline-block;width:56px"></span>`}</span><span class="k">${r?.estimated ? 'Distância (estimada)' : 'Distância'}</span></div>
      <div class="metric"><span class="v">${r ? fmtDur(r.duration_s) : html`<span class="skeleton sk-line" style="display:inline-block;width:56px"></span>`}</span><span class="k">${r?.estimated ? 'Tempo (estimado)' : 'Tempo estimado'}</span></div>
    </div>`;

  const routeBlock = (o, d, { editable = false } = {}) => html`
    <div class="route">
      ${editable ? html`<button class="route-stop" type="button" data-act="n-edit-origin"><span class="pin"><i></i></span><span class="txt"><span class="lbl">Saindo de</span><span class="addr">${o.label && o.label !== o.address ? `${o.label} · ` : ''}${shortAddr(o.address) || 'Minha localização'}</span></span><span class="edit">${raw(icon('pencil', 16))}</span></button>`
        : html`<div class="route-stop"><span class="pin"><i></i></span><span class="txt"><span class="lbl">Saindo de</span><span class="addr">${shortAddr(o.address) || 'Minha localização'}</span></span></div>`}
      ${editable ? html`<button class="route-stop dest" type="button" data-act="n-edit-dest"><span class="pin"><i></i></span><span class="txt"><span class="lbl">Indo para</span><span class="addr">${d.ntvs ? 'NTVS · ' : ''}${shortAddr(d.address)}</span></span><span class="edit">${raw(icon('pencil', 16))}</span></button>`
        : html`<div class="route-stop dest"><span class="pin"><i></i></span><span class="txt"><span class="lbl">Indo para</span><span class="addr">${d.is_ntvs || d.ntvs ? 'NTVS · ' : ''}${shortAddr(d.address)}</span></span></div>`}
    </div>`;

  function viewConfirm() {
    return html`
      <h2 class="sheet-title">Confirme sua corrida</h2>
      <div class="stack mt">
        ${routeBlock(S.origin, S.dest, { editable: true })}
        ${metricsBlock(S.route)}
        <div class="field">
          <label for="note">Observação para o motorista <span class="muted">(opcional)</span></label>
          <input class="input" id="note" maxlength="280" placeholder="Ex.: estou na portaria lateral" value="${S.note}" autocomplete="off">
        </div>
        <button class="btn btn-primary btn-lg btn-block" type="button" data-act="n-request" data-busy="Solicitando">${raw(icon('car', 20))}Solicitar motorista</button>
        <button class="btn btn-ghost btn-block" type="button" data-act="n-reset">Escolher outro destino</button>
      </div>`;
  }

  function viewSearching() {
    const r = S.ride;
    return html`
      <div class="radar" aria-hidden="true"><div class="core">${raw(icon('car', 26))}</div></div>
      <div class="center stack" style="gap:4px">
        <h2 class="sheet-title">Procurando o motorista mais próximo</h2>
        <p class="sheet-sub" role="status">${r.attempts ? `Aguardando resposta do motorista · tentativa ${r.attempts}` : 'Verificando quem está disponível agora…'}</p>
        <p class="xs muted">Se alguém não puder, chamamos o próximo automaticamente. <span id="search-left"></span></p>
      </div>
      <div class="mt-lg">${routeBlock(r.origin, r.destination)}</div>
      <button class="btn btn-ghost btn-block mt" type="button" data-act="n-cancel-search" data-busy="Cancelando">Cancelar solicitação</button>`;
  }

  function viewNoDriver() {
    return html`
      <div class="empty" style="padding:12px 8px 8px"><div class="ring-icon">${raw(icon('car', 28))}</div>
        <h2 class="sheet-title">Nenhum motorista disponível agora</h2>
        <p>Ninguém aceitou a corrida neste momento. Tente de novo em instantes ou fale com a coordenação do NTVS.</p></div>
      <div class="btn-row mt">
        <button class="btn btn-secondary" type="button" data-act="n-dismiss" data-busy="Aguarde">Fechar</button>
        <button class="btn btn-primary" type="button" data-act="n-retry" data-busy="Procurando">${raw(icon('refresh-cw', 18))}Tentar novamente</button>
      </div>`;
  }

  const driverCard = (d, extra = '') => html`
    <div class="driver-card">
      <div class="avatar avatar-lg" aria-hidden="true">${initials(d.name)}</div>
      <div class="grow"><div class="strong truncate">${d.name}</div>
        <div class="small muted truncate">${d.vehicle_model || 'Veículo'}</div>
        <span class="plate" aria-label="Placa ${d.vehicle_plate}">${d.vehicle_plate}</span></div>
      ${d.phone ? html`<a class="btn btn-soft btn-icon" href="${telHref(d.phone)}" aria-label="Ligar para ${d.name}">${raw(icon('phone', 20))}</a>` : ''}
    </div>${extra}`;

  function driverDistance() {
    const r = S.ride; const loc = r?.driver?.location;
    if (!loc) return null;
    const target = r.status === 'accepted' ? r.origin : r.destination;
    return haversine(loc, target);
  }

  function viewAccepted() {
    const r = S.ride;
    const straight = driverDistance();
    const dr = S.driverRoute;
    const eta = dr ? dr.duration_s : straight != null ? etaSeconds(straight) : null;
    const dist = dr ? dr.distance_m : straight != null ? Math.round(straight * 1.35) : null;
    return html`
      <div class="steps" aria-hidden="true"><i class="on"></i><i></i><i></i></div>
      <div class="row-flex mt" style="align-items:flex-end;justify-content:space-between">
        <div><h2 class="sheet-title">Motorista a caminho</h2><p class="sheet-sub">${dist != null ? `A ${fmtDist(dist)} de você` : 'Aguardando a localização do motorista…'}</p></div>
        ${eta != null ? html`<div class="eta" aria-label="Chega em aproximadamente ${fmtDur(eta)}"><b>${fmtDur(eta)}</b></div>` : ''}
      </div>
      <div class="stack mt">
        ${driverCard(r.driver)}
        ${routeBlock(r.origin, r.destination)}
        ${r.note ? html`<p class="small muted">${raw(icon('message-square-text', 14))} ${r.note}</p>` : ''}
        <button class="btn btn-danger-ghost btn-block" type="button" data-act="n-cancel-ride">Cancelar corrida</button>
      </div>`;
  }

  function viewTrip() {
    const r = S.ride;
    const total = haversine(r.origin, r.destination);
    const left = driverDistance();
    const pct = left != null && total > 0 ? Math.max(4, Math.min(100, Math.round((1 - left / total) * 100))) : 8;
    const dr = S.driverRoute;
    const eta = dr ? dr.duration_s : left != null ? etaSeconds(left) : null;
    return html`
      <div class="steps" aria-hidden="true"><i class="on"></i><i class="on"></i><i></i></div>
      <div class="row-flex mt" style="align-items:flex-end;justify-content:space-between">
        <div><h2 class="sheet-title">Em viagem</h2><p class="sheet-sub">${left != null ? `Faltam ${fmtDist(dr ? dr.distance_m : left * 1.35)} até o destino` : 'Acompanhe o trajeto no mapa'}</p></div>
        ${eta != null ? html`<div class="eta"><b>${fmtDur(eta)}</b></div>` : ''}
      </div>
      <div class="progress mt" role="progressbar" aria-label="Progresso da viagem" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>
      <div class="stack mt">
        ${driverCard(r.driver)}
        ${routeBlock(r.origin, r.destination)}
        <p class="xs muted center">Precisa cancelar? Fale com o motorista ou com a coordenação do NTVS.</p>
      </div>`;
  }

  function viewDone() {
    const r = S.ride;
    const dur = r.completed_at && r.started_at ? (r.completed_at - r.started_at) / 1000 : null;
    return html`
      <div class="empty" style="padding:8px"><div class="ring-icon" style="background:var(--ok-soft);color:var(--ok-ink)">${raw(icon('circle-check', 32))}</div>
        <h2 class="sheet-title">Corrida concluída</h2><p>Você chegou ao destino. Bom trabalho!</p></div>
      <div class="metrics mt">
        <div class="metric"><span class="v">${fmtDist(r.distance_m)}</span><span class="k">Distância</span></div>
        <div class="metric"><span class="v">${fmtDur(dur)}</span><span class="k">Duração</span></div>
      </div>
      ${r.driver ? html`<p class="small muted center mt">${r.driver.name} · ${r.driver.vehicle_model} · ${r.driver.vehicle_plate}</p>` : ''}
      <button class="btn btn-primary btn-lg btn-block mt-lg" type="button" data-act="n-dismiss">Nova corrida</button>`;
  }

  const VIEWS = { idle: viewIdle, origin: viewOrigin, pick: viewPick, confirm: viewConfirm, searching: viewSearching, no_driver: viewNoDriver, accepted: viewAccepted, in_progress: viewTrip, completed: viewDone };
  const ANNOUNCE = { searching: 'Procurando motorista', accepted: 'Motorista a caminho', in_progress: 'Corrida em andamento', completed: 'Corrida concluída', no_driver: 'Nenhum motorista disponível', confirm: 'Confirme sua corrida' };

  /* ───────── Renderização ───────── */
  function render() {
    if (!alive || !sheet) return;
    const key = currentKey();
    const active = document.activeElement;
    const keep = active && active.closest?.('#sheet') && active.id ? { id: active.id, s: active.selectionStart, e: active.selectionEnd } : null;
    mount(sheet, VIEWS[key]());
    if (key !== viewKey) {
      sheet.classList.remove('enter'); void sheet.offsetWidth; sheet.classList.add('enter');
      sheet.scrollTop = 0;
      if (ANNOUNCE[key]) announce(ANNOUNCE[key]);
      viewKey = key;
      onViewChange(key);
    }
    if (keep) { const el = document.getElementById(keep.id); if (el) { el.focus(); try { el.setSelectionRange(keep.s, keep.e); } catch { /* tipo sem seleção */ } } }
    updateCountdown();
    drawMap();
  }

  function onViewChange(key) {
    if (key === 'confirm') ensureRoute();
    requestAnimationFrame(fitView);
    if ((key === 'origin') || (key === 'idle' && false)) setTimeout(() => $('#q')?.focus(), 60);
  }

  function updateCountdown() {
    const el = $('#search-left');
    if (!el || !S.ride) return;
    const left = Math.max(0, Math.round((S.ride.search_deadline - Date.now()) / 1000));
    el.textContent = left > 0 ? `Continuamos procurando por até ${fmtDur(left)}.` : '';
  }

  /* ───────── Mapa ───────── */
  const insets = () => {
    const wide = window.innerWidth >= 720;
    const h = sheet ? sheet.offsetHeight : 0;
    return wide ? { left: 432, bottom: 32, top: 70 } : { left: 24, bottom: Math.min(h, window.innerHeight * 0.8) + 24, top: 70 };
  };

  function fitView() {
    if (!map || shell?.current !== 'home') return;
    const r = S.ride;
    const pts = [];
    const loc = r?.driver?.location && toLatLng(r.driver.location);
    if (r && r.status === 'accepted') pts.push(loc, toLatLng(r.origin));
    else if (r && r.status === 'in_progress') pts.push(loc, toLatLng(r.destination));
    else if (r) pts.push(toLatLng(r.origin), toLatLng(r.destination));
    else if (S.dest && S.origin) pts.push(toLatLng(S.origin), toLatLng(S.dest));
    else if (S.origin) pts.push(toLatLng(S.origin));
    else if (S.me) pts.push(toLatLng(S.me));
    else if (cfg.ntvs.configured) pts.push(toLatLng(cfg.ntvs));
    map.fit(pts, insets());
  }

  function followIfNeeded() {
    const loc = S.ride?.driver?.location;
    if (!map || shell?.current !== 'home' || !loc) return;
    const pt = map.map.latLngToContainerPoint([loc.lat, loc.lng]);
    const size = map.map.getSize(); const ins = insets();
    if (pt.x < 40 || pt.x > size.x - 40 || pt.y < ins.top || pt.y > size.y - ins.bottom) fitView();
  }

  function drawMap() {
    if (!map) return;
    const r = S.ride;
    if (S.me) map.marker('me', toLatLng(S.me), { kind: 'me' }); else map.removeMarker('me');
    const o = r?.origin || ((S.dest || S.editing === 'origin') ? S.origin : null);
    const d = r?.destination || S.dest;
    if (o && (d || r)) map.marker('origin', toLatLng(o), { kind: 'origin' }); else map.removeMarker('origin');
    if (d) map.marker('dest', toLatLng(d), { kind: 'dest' }); else map.removeMarker('dest');
    if (S.pick && S.tentative) map.marker('tent', [S.tentative.lat, S.tentative.lng], { kind: S.pick === 'origin' ? 'origin' : 'dest' }); else map.removeMarker('tent');
    const loc = r?.driver?.location;
    if (loc && (r.status === 'accepted' || r.status === 'in_progress')) map.marker('driver', [loc.lat, loc.lng], { kind: 'car', label: firstName(r.driver.name) }); else map.removeMarker('driver');

    // Linhas: origem→destino (confirmação / busca / concluída) ou motorista→alvo (em andamento)
    map.removeRoute('main'); map.removeRoute('driver');
    if (r && (r.status === 'accepted' || r.status === 'in_progress')) {
      if (S.driverRoute) map.route('driver', S.driverRoute.coords, { dashed: !!S.driverRoute.estimated });
      if (r.status === 'accepted' && S.route) map.route('main', S.route.coords, { dashed: true, color: '#8a9696' });
    } else if (S.route && (S.dest || r)) {
      map.route('main', S.route.coords, { dashed: !!S.route.estimated });
    }
  }

  async function ensureRoute() {
    const r = S.ride;
    const o = r?.origin || S.origin, d = r?.destination || S.dest;
    if (!o || !d) { S.route = null; S.routeFor = ''; return; }
    const key = `${o.lat.toFixed(4)},${o.lng.toFixed(4)}|${d.lat.toFixed(4)},${d.lng.toFixed(4)}`;
    if (S.routeFor === key && S.route) return;
    S.routeFor = key; S.route = null; render();
    const route = await getRoute(o, d);
    if (S.routeFor !== key || !alive) return;
    S.route = route;
    render(); fitView();
  }

  async function ensureDriverRoute() {
    const r = S.ride; const loc = r?.driver?.location;
    if (!r || !loc || !(r.status === 'accepted' || r.status === 'in_progress')) { S.driverRoute = null; S.driverRouteFor = ''; return; }
    const target = r.status === 'accepted' ? r.origin : r.destination;
    const key = `${r.status}|${loc.lat.toFixed(3)},${loc.lng.toFixed(3)}`;
    if (S.driverRouteFor === key) return;
    S.driverRouteFor = key;
    const route = await getRoute(loc, target);
    if (S.driverRouteFor !== key || !alive) return;
    S.driverRoute = route;
    render();
  }

  /* ───────── Busca ───────── */
  const runSearch = debounce(async () => {
    const q = S.q.trim();
    searchAbort?.abort();
    if (q.length < 3) { S.results = []; S.searchState = 'idle'; updateResults(); return; }
    searchAbort = new AbortController();
    S.searchState = 'loading'; updateResults();
    try {
      const res = await searchPlaces(q, S.me || S.origin, { signal: searchAbort.signal });
      S.results = res.results; S.searchState = res.results.length ? 'ready' : 'empty';
    } catch (e) {
      if (e.name === 'AbortError') return;
      S.results = []; S.searchState = 'error'; S.searchMsg = e.message;
    }
    updateResults();
  }, 380);
  function updateResults() { const el = $('#results'); if (el) mount(el, resultsBlock()); }

  function chooseResult(i) {
    const r = S.results[i]; if (!r) return;
    const p = { lat: r.lat, lng: r.lng, address: addressOf(r) };
    if (S.editing === 'origin') S.origin = { ...p, label: '', source: 'manual' };
    else S.dest = { ...p, ntvs: false };
    clearSearch(); S.editing = null; S.route = null; S.routeFor = '';
    render();
  }
  function clearSearch() { S.q = ''; S.results = []; S.searchState = 'idle'; searchAbort?.abort(); }

  /* ───────── Eventos do servidor ───────── */
  const T = {
    'searching>accepted': (r) => ['Motorista a caminho', `${r.driver?.name || 'O motorista'} aceitou sua corrida.`],
    'accepted>searching': () => ['Motorista indisponível', 'O motorista desistiu. Já estamos chamando o próximo.'],
    'accepted>in_progress': () => ['Corrida iniciada', 'Acompanhe o trajeto no mapa.'],
    'in_progress>completed': () => ['Corrida concluída', 'Você chegou ao destino.'],
    'searching>no_driver': () => ['Nenhum motorista disponível', 'Ninguém aceitou agora. Você pode tentar de novo.'],
    'searching>cancelled': () => ['Corrida cancelada', 'A solicitação foi encerrada.'],
    'accepted>cancelled': () => ['Corrida cancelada', 'A corrida foi encerrada.'],
    'in_progress>cancelled': () => ['Corrida cancelada', 'A administração encerrou a corrida.'],
  };

  function applyRide(r) {
    const prev = S.ride;
    if (prev && prev.id !== r.id && ACTIVE.includes(prev.status) && !ACTIVE.includes(r.status)) return;
    const t = prev && prev.id === r.id ? T[`${prev.status}>${r.status}`] : null;
    S.ride = r;
    if (r.status === 'cancelled') S.ride = null;
    if (t) {
      const [title, msg] = t(r);
      toast(`${title}. ${msg}`, { type: r.status === 'no_driver' || r.status === 'cancelled' ? 'error' : 'info' });
      beep(r.status === 'no_driver' ? 'error' : 'soft'); buzz([120, 60, 120]);
    }
    if (!ACTIVE.includes(r.status)) { S.driverRoute = null; S.driverRouteFor = ''; }
    if (r.status === 'searching' || r.status === 'accepted' || r.status === 'in_progress') ensureRoute();
    ensureDriverRoute();
    render();
    if (prev?.status !== r.status) { requestAnimationFrame(fitView); }
    shell?.setBadge('rides', false);
  }

  function onEvent(type, data) {
    if (type === 'ride') applyRide(data.ride);
    else if (type === 'driver_location' && S.ride && S.ride.id === data.ride_id && S.ride.driver) {
      S.ride.driver.location = { lat: data.lat, lng: data.lng, at: data.at, heading: data.heading };
      ensureDriverRoute();
      render();
      if (!S.fitDone) { S.fitDone = true; fitView(); } else followIfNeeded();
    }
  }

  async function refresh() {
    try {
      const { ride } = await api.get('/rides/active');
      if (ride) applyRide(ride);
      else if (S.ride && ACTIVE.includes(S.ride.status)) { S.ride = null; render(); }
    } catch { /* sem rede: mantém o estado */ }
  }

  /* ───────── Ações ───────── */
  const actions = {
    'n-locate': () => locate({ recenter: true }),
    'n-use-gps': async (btn) => { await withBusy(btn, () => locate({ recenter: true })); if (S.me) { S.origin = { lat: S.me.lat, lng: S.me.lng, address: S.origin?.source === 'gps' ? S.origin.address : '', label: 'Minha localização', source: 'gps' }; S.editing = null; clearSearch(); render(); } },
    'n-edit-origin': () => { S.editing = 'origin'; clearSearch(); render(); },
    'n-edit-dest': () => { S.editing = 'dest'; clearSearch(); render(); setTimeout(() => $('#q')?.focus(), 60); },
    'n-back': () => { S.editing = null; clearSearch(); render(); },
    'n-clear-q': () => { clearSearch(); render(); $('#q')?.focus(); },
    'n-pick-result': (el) => chooseResult(Number(el.dataset.i)),
    'n-ntvs': () => {
      const n = cfg.ntvs; if (!n.configured) return;
      S.dest = { lat: n.lat, lng: n.lng, address: [n.name, n.address].filter(Boolean).join(', '), ntvs: true };
      S.editing = null; clearSearch(); S.route = null; S.routeFor = ''; render();
    },
    'n-pick-map': (el) => { S.pick = el.dataset.kind; S.tentative = null; clearSearch(); render(); toast('Toque no mapa para marcar o ponto.', { timeout: 2600 }); },
    'n-pick-cancel': () => { S.pick = null; S.tentative = null; render(); },
    'n-pick-ok': () => {
      const t = S.tentative; if (!t) return;
      const p = { lat: t.lat, lng: t.lng, address: t.address || `Ponto no mapa (${t.lat.toFixed(5)}, ${t.lng.toFixed(5)})` };
      if (S.pick === 'origin') S.origin = { ...p, label: '', source: 'manual' }; else S.dest = { ...p, ntvs: false };
      S.pick = null; S.tentative = null; S.editing = null; S.route = null; S.routeFor = ''; render();
    },
    'n-reset': () => { S.dest = null; S.editing = null; S.route = null; S.routeFor = ''; S.note = ''; render(); },
    'n-request': async (btn) => {
      if (!S.origin || !S.dest) return;
      S.note = $('#note')?.value.trim() || '';
      try {
        const { ride } = await withBusy(btn, () => api.post('/rides', {
          origin: { lat: S.origin.lat, lng: S.origin.lng, address: S.origin.address || S.origin.label || 'Minha localização' },
          destination: { lat: S.dest.lat, lng: S.dest.lng, address: S.dest.address },
          note: S.note, est_distance_m: S.route?.distance_m, est_duration_s: S.route?.duration_s,
        }));
        S.ride = ride; S.fitDone = false; render();
        buzz([60]);
      } catch (e) {
        toast(e.message, { type: 'error' });
        if (e.code === 'ride_in_progress') refresh();
      }
    },
    'n-cancel-search': async (btn) => {
      const id = S.ride.id;
      try { await withBusy(btn, () => api.post(`/rides/${id}/cancel`)); S.ride = null; S.route = null; S.routeFor = ''; render(); toast('Solicitação cancelada.'); } catch (e) { toast(e.message, { type: 'error' }); }
    },
    'n-cancel-ride': async () => {
      const r = S.ride; if (!r) return;
      const ok = await confirmDialog({ title: 'Cancelar esta corrida?', message: `${r.driver?.name || 'O motorista'} já está a caminho e será avisado do cancelamento.`, confirmLabel: 'Cancelar corrida', cancelLabel: 'Manter corrida', danger: true });
      if (!ok) return;
      try { await api.post(`/rides/${r.id}/cancel`); S.ride = null; S.route = null; S.routeFor = ''; render(); toast('Corrida cancelada.'); } catch (e) { toast(e.message, { type: 'error' }); }
    },
    'n-retry': async (btn) => {
      try { const { ride } = await withBusy(btn, () => api.post(`/rides/${S.ride.id}/retry`)); S.ride = ride; render(); } catch (e) { toast(e.message, { type: 'error' }); }
    },
    'n-dismiss': () => { S.ride = null; S.dest = null; S.route = null; S.routeFor = ''; S.note = ''; S.editing = null; S.fitDone = false; render(); fitView(); },
  };

  /* ───────── Montagem ───────── */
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
      <div class="map-top"><div class="status-pill"><span style="color:var(--accent);display:flex">${raw(brandMark(16))}</span>NTVS Car</div></div>
      <div class="map-fabs"><button class="btn btn-fab" type="button" data-act="n-locate" aria-label="Centralizar na minha localização">${raw(icon('locate-fixed', 20))}</button></div>
      <div class="sheet" id="sheet" role="region" aria-label="Solicitar corrida"></div>`);
    sheet = $('#sheet', home);
    map = createMap($('#map', home), { tileUrl: cfg.tileUrl, attribution: cfg.tileAttribution });
    if (cfg.ntvs.configured) map.map.setView([cfg.ntvs.lat, cfg.ntvs.lng], 13);
    map.onClick(([lat, lng]) => {
      if (!S.pick) return;
      S.tentative = { lat, lng, address: '', loading: true }; render();
      reverseGeocode({ lat, lng }).then((r) => { if (S.tentative?.lat === lat) { S.tentative.address = addressOf(r); S.tentative.loading = false; render(); } })
        .catch(() => { if (S.tentative?.lat === lat) { S.tentative.loading = false; render(); } });
    });
    hist = createHistory(shell.sections.corridas, { role: 'nurse' });
    settings = createSettings(shell.sections.ajustes, { session, logout });

    // Entrada de texto da busca / observação (delegação na sheet)
    sheet.addEventListener('input', (ev) => {
      if (ev.target.id === 'q') {
        S.q = ev.target.value;
        const hadTrail = !!sheet.querySelector('[data-act="n-clear-q"]');
        if (!!S.q !== hadTrail) render(); // mostra/oculta o botão limpar e os atalhos
        runSearch();
      } else if (ev.target.id === 'note') S.note = ev.target.value;
    });
    sheet.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && ev.target.id === 'q' && S.results[0]) { ev.preventDefault(); chooseResult(0); }
      if (ev.key === 'Escape' && (S.editing || S.pick)) { S.editing = null; S.pick = null; clearSearch(); render(); }
    });
    window.addEventListener('resize', onResize);
    onAction(actions);
    tick = setInterval(() => { updateCountdown(); syncAwake(); }, 1000);

    render();
    locate({ silent: true });
    refresh();
    permissionState().then((s) => { if (s === 'denied') { S.gps = 'error'; S.gpsMsg = geoErrorMessage({ code: 1 }); render(); } });
  }
  // No modo Firebase gratuito não há servidor: é o app da enfermagem que "empurra" a busca pelo próximo motorista.
  // Por isso a tela fica acordada enquanto a corrida está sendo procurada.
  let awakeOn = false;
  function syncAwake() {
    const want = session.config.backend === 'firebase' && S.ride?.status === 'searching';
    if (want !== awakeOn) { awakeOn = want; keepAwake(want); }
  }
  const onResize = debounce(() => { map?.invalidate(); fitView(); }, 200);

  return {
    mount: mountView,
    unmount() { alive = false; clearInterval(tick); if (awakeOn) keepAwake(false); window.removeEventListener('resize', onResize); offAction(Object.keys(actions)); shell?.destroy(); hist?.destroy(); settings?.destroy(); map?.destroy(); },
    onEvent, refresh,
  };
}
