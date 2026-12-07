// Histórico de corridas do enfermeiro / motorista.
import { api } from '../api.js';
import { html, mount, raw, icon, onAction, offAction, emptyState, errorState, skeletonRows, statusBadge, fmtDist, fmtDur, fmtDateTime, withBusy, fmtDay, fmtTime } from '../ui.js';

const shortAddr = (a = '') => a.split(',').slice(0, 2).join(',').trim() || '—';

export function createHistory(el, { role }) {
  let rides = [], more = false, state = 'loading', error = '';
  let alive = true;

  async function load(reset = true) {
    if (reset) { state = 'loading'; rides = []; draw(); }
    try {
      const before = !reset && rides.length ? `&before=${rides[rides.length - 1].id}` : '';
      const data = await api.get(`/rides?limit=20${before}`);
      rides = reset ? data.rides : rides.concat(data.rides);
      more = data.more;
      state = 'ready';
    } catch (e) { error = e.message; state = 'error'; }
    if (alive) draw();
  }

  const row = (r) => {
    const other = role === 'nurse' ? r.driver : r.nurse;
    const when = `${fmtDay(r.requested_at)} · ${fmtTime(r.requested_at)}`;
    const dur = r.completed_at && r.started_at ? fmtDur((r.completed_at - r.started_at) / 1000) : null;
    return html`
      <li class="list-row" style="align-items:flex-start">
        <div class="lead" aria-hidden="true">${raw(icon(r.status === 'completed' ? 'circle-check' : r.status === 'no_driver' ? 'triangle-alert' : 'x', 20))}</div>
        <div class="body">
          <div class="title">${r.destination.is_ntvs ? 'NTVS · ' : ''}${shortAddr(r.destination.address)}</div>
          <div class="sub">De ${shortAddr(r.origin.address)}</div>
          <div class="sub">${when}${other?.name ? ` · ${other.name}` : ''}</div>
          <div class="row-flex" style="gap:8px;margin-top:6px;flex-wrap:wrap">${statusBadge(r.status)}${r.status === 'completed' ? html`<span class="small muted">${fmtDist(r.distance_m)}${dur ? ` · ${dur}` : ''}</span>` : ''}</div>
        </div>
      </li>`;
  };

  function draw() {
    let body;
    if (state === 'loading') body = skeletonRows(4);
    else if (state === 'error') body = errorState(error, 'hist-retry');
    else if (!rides.length) {
      body = emptyState({
        iconName: 'history', title: 'Nenhuma corrida ainda',
        text: role === 'nurse' ? 'Quando você pedir um motorista, o histórico aparece aqui.' : 'As corridas que você atender aparecerão aqui.',
      });
    } else {
      body = html`<ul class="card list" style="list-style:none;margin:0;padding:0">${rides.map(row)}</ul>
        ${more ? html`<button class="btn btn-secondary btn-block" type="button" data-act="hist-more" data-busy="Carregando">Ver mais corridas</button>` : ''}`;
    }
    mount(el, html`<div class="page-inner"><div class="page-head"><h1>Corridas</h1></div>${body}</div>`);
  }

  onAction({
    'hist-retry': () => load(true),
    'hist-more': (btn) => withBusy(btn, () => load(false)),
  });
  draw();
  return { load, destroy() { alive = false; offAction(['hist-retry', 'hist-more']); } };
}
