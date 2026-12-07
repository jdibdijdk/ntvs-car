// Visão geral: indicadores do período, corridas por dia, mapa ao vivo e rankings.
import { api } from '../api.js';
import { createMap } from '../map.js';
import { html, mount, raw, icon, onAction, offAction, errorState, statusBadge, fmtDist, fmtDur, fmtNum, firstName, debounce, $, esc } from '../ui.js';

const PERIODS = { today: 'Hoje', '7d': '7 dias', '30d': '30 dias' };
const tzMin = () => -new Date().getTimezoneOffset();
function rangeFor(p) {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  const days = p === 'today' ? 0 : p === '7d' ? 6 : 29;
  const from = new Date(d); from.setDate(from.getDate() - days);
  const to = new Date(d); to.setDate(to.getDate() + 1);
  return { from: from.getTime(), to: to.getTime(), days: days + 1 };
}
const shortAddr = (a = '') => a.split(',').slice(0, 2).join(',').trim();

export function createOverview(el, { session, go }) {
  const cfg = session.config;
  let period = '7d', stats = null, live = null, state = 'loading', error = '';
  let map = null, mapReady = false, fitted = false;
  const drivers = new Map();
  let alive = true;

  mount(el, html`
    <div class="page-head"><h1>Visão geral</h1>
      <div class="seg" role="radiogroup" aria-label="Período" style="min-width:230px">${Object.entries(PERIODS).map(([k, v]) => html`<input type="radio" name="period" id="per-${k}" value="${k}" ${k === period ? 'checked' : ''}><label for="per-${k}">${v}</label>`)}</div></div>
    <div id="ov-banner"></div>
    <div id="ov-body" class="stack-lg">
      <div id="ov-kpis"></div>
      <div class="grid-2">
        <section class="card card-pad stack" aria-label="Mapa ao vivo">
          <div class="row-flex wrap"><h2 class="grow">Ao vivo</h2><div class="legend"><span><i class="car"></i>Disponível</span><span><i class="car busy"></i>Em corrida</span><span><i class="car off"></i>Indisponível</span></div></div>
          <div class="map-embed" style="height:340px"><div id="ov-map" class="map" role="application" aria-label="Mapa ao vivo dos motoristas"></div></div>
        </section>
        <section class="card card-pad stack" aria-label="Corridas em andamento"><h2>Em andamento</h2><div id="ov-active"></div></section>
      </div>
      <section class="card card-pad stack" aria-label="Corridas por dia"><div class="row-flex"><h2 class="grow">Corridas por dia</h2><div class="legend"><span><i class="on"></i>Concluídas</span><span><i></i>Pedidas</span></div></div><div id="ov-chart"></div></section>
      <div class="grid-2" id="ov-tables"></div>
    </div>`);

  const kpi = (k, v, u, ic) => html`<div class="card kpi"><span class="k">${raw(icon(ic, 16))}${k}</span><span class="v">${v}${u ? html`<span class="u">${u}</span>` : ''}</span></div>`;

  function drawKpis() {
    const box = $('#ov-kpis', el);
    if (state === 'loading') return mount(box, html`<div class="kpis" aria-hidden="true">${Array.from({ length: 6 }, () => html`<div class="skeleton" style="height:86px;border-radius:var(--r-lg)"></div>`)}</div>`);
    if (state === 'error') return mount(box, errorState(error, 'ov-retry'));
    const s = stats, rate = s.acceptance_rate;
    mount(box, html`<div class="kpis">
      ${kpi('Corridas pedidas', fmtNum(s.total), '', 'clipboard-list')}
      ${kpi('Concluídas', fmtNum(s.by_status.completed), s.total ? `de ${fmtNum(s.total)}` : '', 'circle-check')}
      ${kpi('Distância rodada', s.total_distance_m >= 1000 ? fmtNum(s.total_distance_m / 1000, 1) : fmtNum(s.total_distance_m), s.total_distance_m >= 1000 ? 'km' : 'm', 'route')}
      ${kpi('Tempo até aceite', s.avg_response_s != null ? fmtDur(s.avg_response_s) : '—', '', 'timer')}
      ${kpi('Duração média', s.avg_duration_s != null ? fmtDur(s.avg_duration_s) : '—', '', 'clock')}
      ${kpi('Aceite dos motoristas', rate != null ? Math.round(rate * 100) : '—', rate != null ? '%' : '', 'badge-check')}
    </div>`);
    const unresolved = s.by_status.no_driver;
    $('#ov-banner', el).innerHTML = '';
    const parts = [];
    if (!s.ntvs_configured) parts.push(`<div class="banner banner-warn">${icon('triangle-alert', 18)}<div><strong>Defina o local do NTVS.</strong> Enfermeiros ainda não conseguem usar o atalho de destino pré-definido.<br><button class="btn btn-secondary btn-sm" type="button" data-act="ov-goto-system">Definir agora</button></div></div>`);
    if (unresolved > 0) parts.push(`<div class="banner banner-info">${icon('info', 18)}<div><strong>${unresolved} ${unresolved === 1 ? 'corrida terminou' : 'corridas terminaram'} sem motorista</strong> no período. Considere ampliar a escala de motoristas disponíveis.</div></div>`);
    $('#ov-banner', el).innerHTML = parts.length ? `<div class="stack">${parts.join('')}</div>` : '';
  }

  function drawChart() {
    const box = $('#ov-chart', el);
    if (state !== 'ready') return mount(box, html`<div class="skeleton" style="height:150px"></div>`);
    const { days, from } = rangeFor(period);
    const byDay = new Map(stats.daily.map((d) => [d.day, d]));
    const series = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(from); d.setDate(d.getDate() + i);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const v = byDay.get(key) || { total: 0, completed: 0 };
      series.push({ label: `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`, ...v });
    }
    const max = Math.max(1, ...series.map((s) => s.total));
    if (!stats.total) return mount(box, html`<p class="muted small center" style="padding:28px 0">Nenhuma corrida neste período.</p>`);
    const step = series.length > 14 ? Math.ceil(series.length / 8) : 1;
    mount(box, html`
      <div class="bars" role="img" aria-label="Gráfico de barras: corridas pedidas e concluídas por dia. ${series.map((s) => `${s.label}: ${s.total} pedidas, ${s.completed} concluídas`).join('; ')}">
        ${series.map((s, i) => html`<div class="bar"><b>${s.total || ''}</b><i style="height:${Math.max(2, (s.total / max) * 100)}%">${s.completed ? html`<em style="height:${(s.completed / s.total) * 100}%"></em>` : ''}</i><span>${i % step === 0 ? s.label : ''}</span></div>`)}
      </div>`);
  }

  function drawTables() {
    const box = $('#ov-tables', el);
    if (state !== 'ready') return mount(box, '');
    const s = stats;
    const tbl = (title, head, rows, empty) => html`<section class="card" aria-label="${title}"><div class="card-pad" style="padding-bottom:0"><h2>${title}</h2></div>
      ${rows.length ? html`<div class="table-wrap"><table class="tbl"><thead><tr>${head.map(([h, num]) => html`<th class="${num ? 'num' : ''}">${h}</th>`)}</tr></thead><tbody>${rows}</tbody></table></div>` : html`<p class="muted small center" style="padding:24px">${empty}</p>`}</section>`;
    mount(box, html`
      ${tbl('Por motorista', [['Motorista'], ['Concluídas', 1], ['Distância', 1], ['Duração média', 1]],
        s.drivers.map((d) => html`<tr><td><div class="strong">${d.name}</div><div class="xs muted">${d.vehicle_plate}</div></td><td class="num">${d.completed}</td><td class="num">${fmtDist(d.distance_m)}</td><td class="num">${d.avg_duration_ms ? fmtDur(d.avg_duration_ms / 1000) : '—'}</td></tr>`), 'Nenhum motorista atendeu corridas neste período.')}
      ${tbl('Por enfermagem', [['Enfermagem'], ['Pedidas', 1], ['Concluídas', 1]],
        s.nurses.map((n) => html`<tr><td class="strong">${n.name}</td><td class="num">${n.total}</td><td class="num">${n.completed}</td></tr>`), 'Nenhuma solicitação neste período.')}`);
  }

  function drawActive() {
    const box = $('#ov-active', el);
    if (!live) return mount(box, html`<div class="skeleton" style="height:120px"></div>`);
    if (!live.rides.length) return mount(box, html`<div class="empty" style="padding:24px 8px"><div class="ring-icon">${raw(icon('car', 24))}</div><p>Nenhuma corrida em andamento agora.</p></div>`);
    mount(box, html`<ul class="list" style="list-style:none;margin:0;padding:0">${live.rides.map((r) => html`
      <li class="list-row" style="padding:12px 0;align-items:flex-start"><div class="body">
        <div class="row-flex" style="gap:8px;flex-wrap:wrap">${statusBadge(r.status)}<span class="xs muted">#${r.id}</span></div>
        <div class="title" style="margin-top:4px">${shortAddr(r.destination.address)}</div>
        <div class="sub">${r.nurse?.name}${r.driver ? ` · ${r.driver.name} (${r.driver.vehicle_plate})` : ' · aguardando motorista'}</div></div></li>`)}</ul>`);
  }

  /* ── mapa ao vivo ── */
  function ensureMap() {
    if (map || !el.offsetParent) return;
    map = createMap($('#ov-map', el), { tileUrl: cfg.tileUrl, attribution: cfg.tileAttribution });
    if (cfg.ntvs.configured) { map.map.setView([cfg.ntvs.lat, cfg.ntvs.lng], 12); map.marker('ntvs', [cfg.ntvs.lat, cfg.ntvs.lng], { kind: 'dest' }); }
    mapReady = true; drawLive();
  }
  function drawLive() {
    if (!map) return;
    const pts = [];
    const seen = new Set();
    for (const d of drivers.values()) {
      const fresh = d.lat != null && (d.busy || d.available || (d.loc_at && Date.now() - d.loc_at < 15 * 60_000));
      if (!fresh) { map.removeMarker(`d${d.id}`); continue; }
      seen.add(`d${d.id}`);
      map.marker(`d${d.id}`, [d.lat, d.lng], { kind: 'car', state: d.busy ? 'busy' : d.available ? '' : 'off', label: firstName(d.name), small: true });
      pts.push([d.lat, d.lng]);
    }
    map.removeMarkersWhere((k) => k.startsWith('d') && !seen.has(k));
    map.removeMarkersWhere((k) => k.startsWith('o'));
    map.clearRoutes();
    for (const r of live?.rides || []) {
      map.marker(`o${r.id}`, [r.origin.lat, r.origin.lng], { kind: 'origin' });
      map.route(`r${r.id}`, [[r.origin.lat, r.origin.lng], [r.destination.lat, r.destination.lng]], { dashed: true, color: '#8a9696' });
      pts.push([r.origin.lat, r.origin.lng]);
    }
    if (!fitted && pts.length) { map.fit(pts, { top: 40, bottom: 40, left: 40, right: 40, maxZoom: 15 }); fitted = true; }
  }

  async function load() {
    const { from, to } = rangeFor(period);
    state = stats ? 'ready' : 'loading'; if (!stats) { drawKpis(); drawChart(); }
    try {
      const [s, l] = await Promise.all([api.get(`/admin/stats?from=${from}&to=${to}&tz=${tzMin()}`), api.get('/admin/live')]);
      stats = s; live = l; state = 'ready';
      drivers.clear(); for (const d of l.drivers) drivers.set(d.id, d);
    } catch (e) { error = e.message; state = 'error'; }
    if (!alive) return;
    drawKpis(); drawChart(); drawTables(); drawActive(); ensureMap(); drawLive();
  }
  const reload = debounce(load, 1200);

  el.addEventListener('change', (ev) => { if (ev.target.name === 'period') { period = ev.target.value; stats = null; load(); } });
  onAction({ 'ov-retry': () => load(), 'ov-goto-system': () => go('sistema') });

  return {
    show() { load(); requestAnimationFrame(() => { ensureMap(); map?.invalidate(); }); },
    refresh: load,
    onEvent(type, data) {
      if (type === 'ride') {
        if (live) { const i = live.rides.findIndex((r) => r.id === data.ride.id); const act = ['searching', 'accepted', 'in_progress'].includes(data.ride.status); if (act) { if (i >= 0) live.rides[i] = data.ride; else live.rides.unshift(data.ride); } else if (i >= 0) live.rides.splice(i, 1); drawActive(); drawLive(); }
        reload();
      } else if (type === 'driver') { drivers.set(data.id, { ...drivers.get(data.id), ...data }); drawLive(); }
    },
    destroy() { alive = false; offAction(['ov-retry', 'ov-goto-system']); map?.destroy(); },
  };
}
