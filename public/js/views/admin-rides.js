// Corridas: filtros, tabela paginada, exportação CSV e detalhe com rastro de GPS.
import { api } from '../api.js';
import { createMap } from '../map.js';
import {
  html, mount, raw, icon, onAction, offAction, toast, openDialog, confirmDialog, emptyState, errorState, statusBadge, withBusy, debounce,
  fmtDist, fmtDur, fmtDateTime, fmtDateTimeFull, fmtTime, $, STATUS,
} from '../ui.js';

const shortAddr = (a = '') => a.split(',').slice(0, 2).join(',').trim();
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dayStart = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d).getTime(); };
const OFFER_LABEL = { accepted: ['Aceitou', 'badge-ok'], declined: ['Recusou', 'badge-warn'], expired: ['Não respondeu', 'badge-warn'], cancelled: ['Cancelada antes', 'badge-muted'], released: ['Aceitou e desistiu', 'badge-danger'], pending: ['Aguardando', 'badge-info'] };
const PAGE = 25;

export function createRides(el, { session }) {
  const cfg = session.config;
  const today = new Date(); const weekAgo = new Date(); weekAgo.setDate(today.getDate() - 6);
  const F = { from: ymd(weekAgo), to: ymd(today), status: '', driver_id: '', q: '' };
  let rows = [], total = 0, offset = 0, state = 'loading', error = '', drivers = [];
  let alive = true, detailMap = null;

  const params = (extra = {}) => {
    const p = new URLSearchParams();
    if (F.from) p.set('from', dayStart(F.from));
    if (F.to) { const d = new Date(dayStart(F.to)); d.setDate(d.getDate() + 1); p.set('to', d.getTime()); }
    for (const k of ['status', 'driver_id', 'q']) if (F[k]) p.set(k, F[k]);
    p.set('tz', -new Date().getTimezoneOffset());
    for (const [k, v] of Object.entries(extra)) p.set(k, v);
    return p.toString();
  };

  mount(el, html`
    <div class="page-head"><h1>Corridas</h1><button class="btn btn-secondary" id="csv" type="button" data-act="rides-csv" data-busy="Gerando">${raw(icon('file-down', 18))}Exportar CSV</button></div>
    <form class="card card-pad toolbar" data-form="rides-filter" aria-label="Filtros">
      <div class="field"><label for="f-from">De</label><input class="input" type="date" id="f-from" name="from" value="${F.from}"></div>
      <div class="field"><label for="f-to">Até</label><input class="input" type="date" id="f-to" name="to" value="${F.to}"></div>
      <div class="field"><label for="f-status">Situação</label><select class="select" id="f-status" name="status"><option value="">Todas</option>${Object.entries(STATUS).map(([k, v]) => html`<option value="${k}">${v.label}</option>`)}</select></div>
      <div class="field"><label for="f-driver">Motorista</label><select class="select" id="f-driver" name="driver_id"><option value="">Todos</option></select></div>
      <div class="field wide"><label for="f-q">Buscar</label><div class="input-wrap has-icon">${raw(icon('search', 18))}<input class="input" id="f-q" name="q" type="search" placeholder="Nome, endereço ou placa" autocomplete="off"></div></div>
    </form>
    <section class="card" aria-label="Lista de corridas" aria-live="polite"><div id="r-body"></div></section>`);

  function draw() {
    const box = $('#r-body', el);
    if (state === 'loading') return mount(box, html`<div class="card-pad stack" aria-hidden="true">${Array.from({ length: 5 }, () => html`<div class="skeleton sk-row"></div>`)}</div>`);
    if (state === 'error') return mount(box, errorState(error, 'rides-retry'));
    if (!rows.length) return mount(box, emptyState({ iconName: 'route', title: 'Nenhuma corrida encontrada', text: 'Ajuste o período ou os filtros para ver outras corridas.' }));
    const from = offset + 1, to = offset + rows.length;
    mount(box, html`
      <div class="table-wrap"><table class="tbl cards">
        <thead><tr><th>#</th><th>Solicitada</th><th>Enfermagem</th><th>Motorista</th><th>Trajeto</th><th>Situação</th><th class="num">Distância</th><th class="num">Duração</th></tr></thead>
        <tbody>${rows.map((r) => html`
          <tr class="click" data-act="rides-open" data-id="${r.id}">
            <td data-label="#" data-primary><button class="link-btn" type="button" data-act="rides-open" data-id="${r.id}">#${r.id}<span class="sr-only"> · ver detalhes da corrida</span></button></td>
            <td data-label="Solicitada" class="nowrap">${fmtDateTime(r.requested_at)}</td>
            <td data-label="Enfermagem">${r.nurse_name}</td>
            <td data-label="Motorista">${r.driver_name ? html`${r.driver_name}<div class="xs muted">${r.vehicle_plate}</div>` : html`<span class="muted">—</span>`}</td>
            <td class="addr full" data-label="Trajeto"><div class="truncate">${shortAddr(r.origin_address)}</div><div class="truncate muted small">→ ${r.dest_is_ntvs ? 'NTVS · ' : ''}${shortAddr(r.dest_address)}</div></td>
            <td data-label="Situação">${statusBadge(r.status)}</td>
            <td class="num" data-label="Distância">${r.status === 'completed' ? fmtDist(r.distance_m) : '—'}${r.distance_source === 'estimate' ? html`<span class="xs muted" title="Distância estimada (sem rastro de GPS suficiente)"> *</span>` : ''}</td>
            <td class="num" data-label="Duração">${r.duration_s != null ? fmtDur(r.duration_s) : '—'}</td>
          </tr>`)}</tbody></table></div>
      <div class="pager"><span>${from}–${to} de ${total}</span><div class="btn-row" style="flex:none">
        <button class="btn btn-secondary btn-sm" type="button" data-act="rides-prev" ${offset === 0 ? 'disabled' : ''}>${raw(icon('chevron-left', 16))}Anterior</button>
        <button class="btn btn-secondary btn-sm" type="button" data-act="rides-next" ${to >= total ? 'disabled' : ''}>Próxima${raw(icon('chevron-right', 16))}</button></div></div>`);
  }

  async function load() {
    state = 'loading'; draw();
    try {
      const data = await api.get(`/admin/rides?${params({ limit: PAGE, offset })}`);
      rows = data.rides; total = data.total; state = 'ready';
    } catch (e) { error = e.message; state = 'error'; }
    if (alive) draw();
  }
  async function loadDrivers() {
    try {
      const { users } = await api.get('/admin/users?role=driver');
      drivers = users;
      $('#f-driver', el).innerHTML = '<option value="">Todos</option>' + users.map((u) => `<option value="${u.id}">${u.name.replace(/[<&>"]/g, '')}</option>`).join('');
      $('#f-driver', el).value = F.driver_id;
    } catch { /* filtro por motorista fica só com "Todos" */ }
  }

  const refilter = debounce(() => { offset = 0; load(); }, 350);
  el.addEventListener('input', (ev) => {
    const t = ev.target; if (!t.closest('form[data-form="rides-filter"]')) return;
    F[t.name] = t.value; refilter();
  });

  /* ── detalhe ── */
  async function openDetail(id) {
    const dlg = openDialog({ title: `Corrida #${id}`, cls: 'wide full', body: html`<div class="skeleton" style="height:260px;border-radius:var(--r-lg)"></div>` });
    try {
      const data = await api.get(`/admin/rides/${id}`);
      if (!dlg.el.isConnected) return;
      renderDetail(dlg, data);
    } catch (e) { mount($('.dlg-body', dlg.el), errorState(e.message, 'rides-retry-detail')); }
  }

  function renderDetail(dlg, { ride: r, points, offers }) {
    const dur = r.completed_at && r.started_at ? (r.completed_at - r.started_at) / 1000 : null;
    const resp = r.accepted_at ? (r.accepted_at - r.requested_at) / 1000 : null;
    const active = ['searching', 'accepted', 'in_progress'].includes(r.status);
    const tl = [
      { t: 'Corrida solicitada', d: `${fmtDateTimeFull(r.requested_at)} · ${r.nurse?.name}`, cls: 'done' },
      { t: r.accepted_at ? `Aceita por ${r.driver?.name || 'motorista'}` : 'Aguardando aceite', d: r.accepted_at ? `${fmtDateTimeFull(r.accepted_at)} · após ${fmtDur(resp)}` : '', cls: r.accepted_at ? 'done' : '' },
      { t: 'Corrida iniciada', d: r.started_at ? fmtDateTimeFull(r.started_at) : '', cls: r.started_at ? 'done' : '' },
    ];
    if (r.status === 'completed') tl.push({ t: r.completed_by === 'admin' ? 'Concluída pela administração' : 'Concluída pelo motorista', d: fmtDateTimeFull(r.completed_at), cls: 'done' });
    else if (r.status === 'cancelled') tl.push({ t: `Cancelada (${r.cancelled_by === 'nurse' ? 'enfermagem' : 'administração'})`, d: `${fmtDateTimeFull(r.cancelled_at)}${r.cancel_reason ? ` · ${r.cancel_reason}` : ''}`, cls: 'fail' });
    else if (r.status === 'no_driver') tl.push({ t: 'Encerrada sem motorista', d: 'Nenhum motorista aceitou no prazo.', cls: 'fail' });
    else tl.push({ t: 'Conclusão', d: 'Em andamento', cls: '' });

    mount($('.dlg-body', dlg.el), html`
      <div class="stack-lg">
        <div class="row-flex" style="flex-wrap:wrap">${statusBadge(r.status)}<span class="muted small">${fmtDateTimeFull(r.requested_at)}</span></div>
        <div class="map-embed" style="height:300px"><div class="map" id="detail-map" role="img" aria-label="Mapa com o trajeto da corrida"></div></div>
        <div class="grid-2">
          <section><h3 style="margin-bottom:10px">Linha do tempo</h3><div class="timeline">${tl.map((x) => html`<div class="tl ${x.cls}"><i></i><div><div class="t">${x.t}</div><div class="d">${x.d}</div></div></div>`)}</div></section>
          <section><h3 style="margin-bottom:10px">Dados</h3><dl class="kv">
            <dt>Enfermagem</dt><dd>${r.nurse?.name}${r.nurse?.phone ? ` · ${r.nurse.phone}` : ''}</dd>
            <dt>Motorista</dt><dd>${r.driver ? html`${r.driver.name}<br><span class="muted small">${r.driver.vehicle_model} · ${r.driver.vehicle_plate}</span>` : '—'}</dd>
            <dt>Origem</dt><dd>${r.origin.address}</dd>
            <dt>Destino</dt><dd>${r.destination.is_ntvs ? 'NTVS · ' : ''}${r.destination.address}</dd>
            <dt>Distância</dt><dd>${r.distance_m != null ? html`${fmtDist(r.distance_m)} <span class="muted small">(${r.distance_source === 'gps' ? 'medida por GPS' : 'estimada'})</span>` : r.est_distance_m ? html`${fmtDist(r.est_distance_m)} <span class="muted small">(prevista)</span>` : '—'}</dd>
            <dt>Duração</dt><dd>${dur != null ? fmtDur(dur) : '—'}</dd>
            <dt>Até o aceite</dt><dd>${resp != null ? fmtDur(resp) : '—'}</dd>
            <dt>Tentativas</dt><dd>${offers.length} ${offers.length === 1 ? 'motorista contatado' : 'motoristas contatados'}</dd>
            ${r.note ? html`<dt>Observação</dt><dd>${r.note}</dd>` : ''}
          </dl></section>
        </div>
        <section><h3 style="margin-bottom:10px">Motoristas contatados</h3>
          ${offers.length ? html`<div class="card table-wrap"><table class="tbl"><thead><tr><th>Motorista</th><th class="num">Dist. do embarque</th><th>Resposta</th><th class="num">Em</th></tr></thead><tbody>${offers.map((o) => html`<tr><td>${o.driver_name}</td><td class="num">${fmtDist(o.distance_m)}</td><td><span class="badge ${OFFER_LABEL[o.status][1]}">${OFFER_LABEL[o.status][0]}</span></td><td class="num">${o.responded_at ? fmtDur((o.responded_at - o.offered_at) / 1000) : '—'}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small">Nenhum motorista foi contatado.</p>`}
        </section>
      </div>`);
    const foot = dlg.el.querySelector('.dlg-foot') || Object.assign(document.createElement('div'), { className: 'dlg-foot' });
    if (active) {
      foot.innerHTML = '';
      const mk = (label, cls, act) => { const b = Object.assign(document.createElement('button'), { type: 'button', className: `btn ${cls}`, textContent: label }); b.addEventListener('click', () => act(b)); foot.append(b); };
      if (r.status === 'in_progress') mk('Concluir manualmente', 'btn-secondary', async (b) => {
        if (!(await confirmDialog({ title: 'Concluir esta corrida manualmente?', message: 'Use quando o motorista não conseguiu concluir pelo app. A distância será calculada com o rastro de GPS disponível.', confirmLabel: 'Concluir corrida', cancelLabel: 'Voltar' }))) return;
        try { await api.post(`/admin/rides/${r.id}/complete`); toast('Corrida concluída.'); dlg.close(); load(); } catch (e) { toast(e.message, { type: 'error' }); }
      });
      mk('Cancelar corrida', 'btn-danger', async () => {
        if (!(await confirmDialog({ title: 'Cancelar esta corrida?', message: 'A enfermagem e o motorista serão avisados e a corrida será encerrada.', confirmLabel: 'Cancelar corrida', cancelLabel: 'Voltar', danger: true }))) return;
        try { await api.post(`/admin/rides/${r.id}/cancel`, { reason: 'Cancelada pela administração' }); toast('Corrida cancelada.'); dlg.close(); load(); } catch (e) { toast(e.message, { type: 'error' }); }
      });
      dlg.el.append(foot);
    }
    // mapa do trajeto
    detailMap?.destroy();
    detailMap = createMap($('#detail-map', dlg.el), { tileUrl: cfg.tileUrl, attribution: cfg.tileAttribution });
    const o = [r.origin.lat, r.origin.lng], d = [r.destination.lat, r.destination.lng];
    detailMap.marker('o', o, { kind: 'origin' }); detailMap.marker('d', d, { kind: 'dest' });
    const pick = points.filter((p) => p.phase === 'pickup').map((p) => [p.lat, p.lng]);
    const trip = points.filter((p) => p.phase === 'trip').map((p) => [p.lat, p.lng]);
    if (pick.length > 1) detailMap.route('pick', pick, { dashed: true, color: '#8a9696' });
    if (trip.length > 1) detailMap.route('trip', trip); else if (pick.length < 2) detailMap.route('est', [o, d], { dashed: true, color: '#8a9696' });
    setTimeout(() => { detailMap.invalidate(); detailMap.fit([o, d, ...pick, ...trip], { top: 40, bottom: 40, left: 40, right: 40, maxZoom: 17, animate: false }); }, 80);
    dlg.el.addEventListener('close', () => { detailMap?.destroy(); detailMap = null; }, { once: true });
  }

  onAction({
    'rides-open': (b) => openDetail(Number(b.dataset.id)),
    'rides-retry': () => load(),
    // Baixa pela API (cookie ou sessão do Firebase) e entrega o arquivo como download do navegador.
    'rides-csv': (btn) => withBusy(btn, async () => {
      try {
        const { blob, filename } = await api.download(`/admin/rides.csv?${params()}`);
        const url = URL.createObjectURL(blob);
        const a = Object.assign(document.createElement('a'), { href: url, download: filename });
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      } catch (e) { toast(e.message, { type: 'error' }); }
    }),
    'rides-prev': () => { offset = Math.max(0, offset - PAGE); load(); },
    'rides-next': () => { offset += PAGE; load(); },
  });

  let first = true;
  return {
    show() { if (first) { first = false; loadDrivers(); } load(); },
    refresh: load,
    onEvent(type) { if (type === 'ride' && el.closest('.view') && !el.closest('.view').hidden) load(); },
    destroy() { alive = false; detailMap?.destroy(); offAction(['rides-open', 'rides-retry', 'rides-csv', 'rides-prev', 'rides-next']); },
  };
}
