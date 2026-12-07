// Administração: visão geral, corridas, usuários e ajustes do sistema.
import { html, raw, icon, ROLE_LABEL, initials } from '../ui.js';
import { mobileShell } from './shell.js';
import { brandMark } from './auth.js';
import { createOverview } from './admin-overview.js';
import { createRides } from './admin-rides.js';
import { createUsers } from './admin-users.js';
import { createSystem } from './admin-system.js';
import { createSettings } from './settings.js';

export function create({ session, logout }) {
  const user = session.user;
  let shell, pages = {};

  const sidebar = (tabs) => html`
    <aside class="sidebar" aria-label="Menu lateral">
      <div class="brand"><div class="brand-mark">${raw(brandMark(22))}</div><div><div class="strong">NTVS Car</div><div class="xs muted">Administração</div></div></div>
      <nav aria-label="Navegação principal" class="stack" style="gap:4px">
        ${tabs.map((t, i) => html`<button class="side-link" type="button" data-act="shell-tab" data-tab="${t.id}" ${i ? '' : 'aria-current="page"'}>${raw(icon(t.icon, 20))}${t.long || t.label}</button>`)}
      </nav>
      <div class="me">
        <div class="row-flex"><div class="avatar" style="width:36px;height:36px;font-size:.8125rem" aria-hidden="true">${initials(user.name)}</div><div class="grow" style="min-width:0"><div class="strong truncate">${user.name}</div><div class="xs muted">${ROLE_LABEL[user.role]}</div></div></div>
        <div class="xs muted" style="padding-top:10px">Realização<br><strong style="color:var(--text)">GAT-06 - PET-Saúde</strong></div>
      </div>
    </aside>`;

  function mountView(root) {
    shell = mobileShell(root, {
      side: sidebar,
      tabs: [
        { id: 'visao', label: 'Visão', long: 'Visão geral', icon: 'layout-dashboard' },
        { id: 'corridas', label: 'Corridas', icon: 'route' },
        { id: 'usuarios', label: 'Usuários', icon: 'users' },
        { id: 'sistema', label: 'Sistema', icon: 'settings' },
        { id: 'ajustes', label: 'Ajustes', icon: 'user-round', long: 'Meus ajustes' },
      ],
      onShow: (id) => pages[id]?.show?.(),
    });
    const go = (id) => shell.show(id);
    const wrap = (id) => { const el = shell.sections[id]; el.innerHTML = '<div class="admin-inner"></div>'; return el.firstElementChild; };
    pages = {
      visao: createOverview(wrap('visao'), { session, go }),
      corridas: createRides(wrap('corridas'), { session }),
      usuarios: createUsers(wrap('usuarios'), { session }),
      sistema: createSystem(wrap('sistema'), { session }),
      ajustes: createSettings(wrap('ajustes'), { session, logout }),
    };
    // páginas que renderizam dentro do contêiner .admin-inner: o settings usa .page-inner próprio
    pages[shell.current]?.show?.();
  }

  return {
    mount: mountView,
    unmount() { Object.values(pages).forEach((p) => p.destroy?.()); shell?.destroy(); },
    onEvent(type, data) { Object.values(pages).forEach((p) => p.onEvent?.(type, data)); },
    refresh() { Object.values(pages).forEach((p) => p.refresh?.()); },
  };
}
