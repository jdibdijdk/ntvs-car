// Esqueleto das telas móveis (enfermagem e motorista): abas inferiores + seções que mantêm o mapa montado.
import { html, mount, raw, icon, onAction, offAction } from '../ui.js';

/** tabs: [{ id, label, icon, map?: true }]; a primeira é a inicial. Rotas por hash: #/ , #/corridas, #/ajustes */
export function mobileShell(root, { tabs, onShow, side = null }) {
  const hashOf = (id) => (id === tabs[0].id ? '#/' : `#/${id}`);
  mount(root, html`
    <div class="shell ${side ? 'has-side' : ''}">
      ${side ? side(tabs) : ''}
      <div class="views">
        ${tabs.map((t, i) => html`<section class="view ${t.map ? 'map-view' : 'page'}" id="v-${t.id}" data-view="${t.id}" aria-label="${t.label}" ${i ? 'hidden' : ''}></section>`)}
      </div>
      <nav class="tabbar" aria-label="Navegação principal">
        ${tabs.map((t, i) => html`<button class="tab" type="button" data-act="shell-tab" data-tab="${t.id}" ${i ? '' : 'aria-current="page"'}>${raw(icon(t.icon, 22))}<span>${t.label}</span></button>`)}
      </nav>
    </div>`);
  const sections = Object.fromEntries(tabs.map((t) => [t.id, root.querySelector(`#v-${t.id}`)]));
  let current = tabs[0].id;

  function show(id, { fromHash = false } = {}) {
    if (!sections[id]) id = tabs[0].id;
    current = id;
    for (const t of tabs) {
      sections[t.id].hidden = t.id !== id;
      for (const btn of root.querySelectorAll(`[data-tab="${t.id}"]`)) {
        if (t.id === id) btn.setAttribute('aria-current', 'page'); else btn.removeAttribute('aria-current');
      }
    }
    if (!fromHash && location.hash !== hashOf(id)) history.replaceState(null, '', hashOf(id));
    onShow?.(id);
  }
  const fromLocation = () => {
    const id = location.hash.replace(/^#\/?/, '') || tabs[0].id;
    show(tabs.some((t) => t.id === id) ? id : tabs[0].id, { fromHash: true });
  };
  const onHash = () => fromLocation();
  window.addEventListener('hashchange', onHash);
  onAction({ 'shell-tab': (el) => show(el.dataset.tab) });
  fromLocation();

  return {
    sections, show, get current() { return current; },
    setBadge(id, on) {
      const btn = root.querySelector(`.tab[data-tab="${id}"]`);
      btn?.querySelector('.badge-dot')?.remove();
      if (on && btn) btn.insertAdjacentHTML('beforeend', '<i class="badge-dot" aria-hidden="true"></i>');
    },
    destroy() { window.removeEventListener('hashchange', onHash); offAction(['shell-tab']); },
  };
}
