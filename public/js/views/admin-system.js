// Sistema: local do NTVS (atalho de destino) e regras do despacho.
import { api } from '../api.js';
import { createMap } from '../map.js';
import { searchPlaces, reverseGeocode, addressOf } from '../geoapi.js';
import { html, mount, raw, icon, onAction, offAction, onForm, toast, errorState, withBusy, debounce, $, esc } from '../ui.js';

export function createSystem(el, { session }) {
  const cfg = session.config;
  let s = null, state = 'loading', error = '';
  let map = null, point = null, alive = true;
  let results = [];

  async function load() {
    try { s = (await api.get('/admin/settings')).settings; state = 'ready'; point = s.ntvs_lat != null ? { lat: s.ntvs_lat, lng: s.ntvs_lng } : null; } catch (e) { error = e.message; state = 'error'; }
    if (alive) draw();
  }

  function numField(id, label, hint, unit, min, max) {
    return html`<div class="field"><label for="${id}">${label}</label><div class="input-wrap ${unit ? 'has-trail' : ''}"><input class="input" id="${id}" name="${id}" type="number" inputmode="numeric" min="${min}" max="${max}" step="1" value="${s[id]}" required aria-describedby="${id}-h">${unit ? html`<span class="trail muted small" style="right:14px">${unit}</span>` : ''}</div><span class="hint" id="${id}-h">${hint}</span></div>`;
  }

  function draw() {
    if (state === 'loading') return mount(el, html`<div class="page-head"><h1>Sistema</h1></div><div class="skeleton" style="height:320px;border-radius:var(--r-lg)"></div>`);
    if (state === 'error') return mount(el, html`<div class="page-head"><h1>Sistema</h1></div>${errorState(error, 'sys-retry')}`);
    map?.destroy(); map = null;
    mount(el, html`
      <div class="page-head"><h1>Sistema</h1></div>
      <form data-form="sys-form" class="stack-lg" novalidate>
        <section class="card card-pad stack" aria-labelledby="h-ntvs">
          <div><h2 id="h-ntvs">Local do NTVS</h2><p class="muted small">É o destino pré-definido que aparece como atalho na tela inicial da enfermagem.</p></div>
          ${s.ntvs_lat == null ? html`<div class="banner banner-warn">${raw(icon('triangle-alert', 18))}<div><strong>Local ainda não definido.</strong> Busque o endereço ou toque no mapa para marcar o ponto exato.</div></div>` : ''}
          <div class="field-row">
            <div class="field"><label for="ntvs_name">Nome do local</label><input class="input" id="ntvs_name" name="ntvs_name" value="${s.ntvs_name}" maxlength="120" required></div>
            <div class="field"><label for="ntvs_short">Sigla</label><input class="input" id="ntvs_short" name="ntvs_short" value="${s.ntvs_short}" maxlength="12"></div>
          </div>
          <div class="field"><label for="ntvs_address">Endereço (texto que o motorista vê)</label><input class="input" id="ntvs_address" name="ntvs_address" value="${s.ntvs_address}" maxlength="240" placeholder="Rua, número, bairro"></div>
          <div class="field"><label for="sys-q">Buscar endereço no mapa</label><div class="input-wrap has-icon">${raw(icon('search', 18))}<input class="input" id="sys-q" type="search" placeholder="Digite o endereço e escolha um resultado" autocomplete="off"></div><div id="sys-results" aria-live="polite"></div></div>
          <div class="map-embed" style="height:320px"><div id="sys-map" class="map" role="application" aria-label="Mapa para marcar o local do NTVS"></div></div>
          <p class="small" id="sys-coords" role="status">${coordsText()}</p>
        </section>

        <section class="card card-pad stack" aria-labelledby="h-rules">
          <div><h2 id="h-rules">Regras do despacho</h2><p class="muted small">Como o sistema chama os motoristas e libera a conclusão da corrida.</p></div>
          <div class="field-row">
            ${numField('offer_timeout_sec', 'Tempo para o motorista responder', 'Passado esse tempo, chamamos o próximo mais próximo.', 's', 10, 120)}
            ${numField('search_timeout_sec', 'Tempo total de busca', 'Depois disso, a enfermagem é avisada que ninguém aceitou.', 's', 30, 900)}
          </div>
          <div class="field-row">
            ${numField('arrival_radius_m', 'Raio de chegada ao destino', 'O botão “Concluir corrida” aparece dentro dessa distância.', 'm', 30, 2000)}
            ${numField('location_max_age_sec', 'Validade da localização do motorista', 'Quem não envia localização há mais tempo não recebe corridas.', 's', 60, 3600)}
          </div>
        </section>
        <div class="form-error" id="sys-error" role="alert"></div>
        <div><button class="btn btn-primary btn-lg" type="submit" data-busy="Salvando">Salvar ajustes</button></div>
      </form>`);
    requestAnimationFrame(initMap);
  }

  const coordsText = () => (point ? `Ponto marcado: ${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}` : 'Nenhum ponto marcado ainda. Toque no mapa para marcar.');

  function initMap() {
    const box = $('#sys-map', el);
    if (!box || !box.offsetParent) return;
    map = createMap(box, { tileUrl: cfg.tileUrl, attribution: cfg.tileAttribution });
    if (point) { map.map.setView([point.lat, point.lng], 16); map.marker('p', [point.lat, point.lng], { kind: 'dest' }); }
    else map.map.setView([-14.235, -51.925], 4);
    map.onClick(([lat, lng]) => place(lat, lng, true));
  }

  async function place(lat, lng, askAddress) {
    point = { lat, lng };
    map?.marker('p', [lat, lng], { kind: 'dest' });
    $('#sys-coords', el).textContent = coordsText();
    if (askAddress && !$('#ntvs_address', el).value.trim()) {
      try { const r = await reverseGeocode(point); if (r.title) $('#ntvs_address', el).value = addressOf(r); } catch { /* preenchimento manual */ }
    }
  }

  const search = debounce(async (q) => {
    const box = $('#sys-results', el); if (!box) return;
    if (q.length < 3) return mount(box, '');
    try {
      results = (await searchPlaces(q, point)).results;
      mount(box, results.length ? html`<ul class="search-results" style="list-style:none;padding:0;margin:8px 0 0">${results.map((r, i) => html`<li><button class="list-row" type="button" data-act="sys-pick" data-i="${i}"><div class="lead">${raw(icon('map-pin', 18))}</div><div class="body"><div class="title">${r.title}</div><div class="sub">${r.subtitle}</div></div></button></li>`)}</ul>` : html`<p class="small muted mt">Nada encontrado. Toque no mapa para marcar o ponto.</p>`);
    } catch (e) { mount(box, html`<div class="banner banner-warn mt">${raw(icon('wifi-off', 18))}<div>${e.message}</div></div>`); }
  }, 400);
  el.addEventListener('input', (ev) => { if (ev.target.id === 'sys-q') search(ev.target.value.trim()); });

  onAction({
    'sys-retry': () => load(),
    'sys-pick': (b) => {
      const r = results[Number(b.dataset.i)]; if (!r) return;
      map?.map.setView([r.lat, r.lng], 17); place(r.lat, r.lng, false);
      if (!$('#ntvs_address', el).value.trim()) $('#ntvs_address', el).value = addressOf(r);
      mount($('#sys-results', el), '');
    },
  });
  onForm({
    'sys-form': async (form) => {
      const err = $('#sys-error', form);
      const setErr = (m) => { err.innerHTML = m ? `<div class="error-text">${icon('circle-alert', 16)}<span>${esc(m)}</span></div>` : ''; };
      const body = {
        ntvs_name: form.ntvs_name.value, ntvs_short: form.ntvs_short.value, ntvs_address: form.ntvs_address.value,
        offer_timeout_sec: Number(form.offer_timeout_sec.value), search_timeout_sec: Number(form.search_timeout_sec.value),
        arrival_radius_m: Number(form.arrival_radius_m.value), location_max_age_sec: Number(form.location_max_age_sec.value),
      };
      if (point) { body.ntvs_lat = point.lat; body.ntvs_lng = point.lng; }
      setErr('');
      try {
        s = (await withBusy($('button[type=submit]', form), () => api.put('/admin/settings', body))).settings;
        // O app dos demais usuários lê estes valores ao entrar; atualizamos o estado local também.
        Object.assign(cfg.ntvs, { name: s.ntvs_name, short: s.ntvs_short, address: s.ntvs_address, lat: s.ntvs_lat, lng: s.ntvs_lng, configured: s.ntvs_lat != null });
        cfg.offer_timeout_sec = s.offer_timeout_sec; cfg.arrival_radius_m = s.arrival_radius_m; cfg.search_timeout_sec = s.search_timeout_sec;
        toast('Ajustes salvos. Valem para novas corridas e novos acessos.');
        draw();
      } catch (e) { setErr(e.message); }
    },
  });

  return {
    show() {
      if (state === 'ready') { requestAnimationFrame(() => map?.invalidate()); return; } // não descarta edições em andamento
      load().then(() => requestAnimationFrame(() => map?.invalidate()));
    },
    refresh() {},
    destroy() { alive = false; map?.destroy(); offAction(['sys-retry', 'sys-pick']); },
  };
}
