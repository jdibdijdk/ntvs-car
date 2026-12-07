// Usuários: cadastro de enfermeiros, motoristas e administradores.
import { api } from '../api.js';
import {
  html, mount, raw, icon, onAction, offAction, onForm, toast, openDialog, confirmDialog, emptyState, errorState, withBusy, debounce,
  initials, ROLE_LABEL, fmtDateTime, $, esc,
} from '../ui.js';

const ROLE_BADGE = { admin: 'badge-info', nurse: 'badge-accent', driver: 'badge-ok' };

export function createUsers(el, { session }) {
  let users = [], state = 'loading', error = '';
  const F = { role: '', q: '', active: '' };
  let alive = true;

  mount(el, html`
    <div class="page-head"><h1>Usuários</h1><button class="btn btn-primary" type="button" data-act="u-new">${raw(icon('plus', 18))}Novo usuário</button></div>
    <div class="card card-pad stack">
      <div class="toolbar">
        <div class="field"><span class="label" id="lbl-urole">Perfil</span>
          <div class="seg" role="radiogroup" aria-labelledby="lbl-urole">${[['', 'Todos'], ['nurse', 'Enfermagem'], ['driver', 'Motoristas'], ['admin', 'Admins']].map(([v, l]) => html`<input type="radio" name="urole" id="ur-${v || 'all'}" value="${v}" ${v === '' ? 'checked' : ''}><label for="ur-${v || 'all'}">${l}</label>`)}</div></div>
        <div class="field wide"><label for="u-q">Buscar</label><div class="input-wrap has-icon">${raw(icon('search', 18))}<input class="input" id="u-q" type="search" placeholder="Nome ou usuário" autocomplete="off"></div></div>
      </div>
    </div>
    <section class="card" aria-label="Lista de usuários" aria-live="polite"><div id="u-body"></div></section>`);

  function badges(u) {
    const b = [html`<span class="badge ${ROLE_BADGE[u.role]}">${ROLE_LABEL[u.role]}</span>`];
    if (!u.active) b.push(html`<span class="badge badge-danger">${raw(icon('ban', 13))}Desativado</span>`);
    else if (u.role === 'driver') b.push(u.available ? html`<span class="badge badge-ok">${raw(icon('circle-check', 13))}Disponível</span>` : html`<span class="badge">Indisponível</span>`);
    if (u.must_change_password && u.active) b.push(html`<span class="badge badge-warn" title="Ainda não trocou a senha provisória">${raw(icon('key-round', 13))}Senha provisória</span>`);
    return b;
  }

  function draw() {
    const box = $('#u-body', el);
    if (state === 'loading') return mount(box, html`<div class="card-pad stack" aria-hidden="true">${Array.from({ length: 4 }, () => html`<div class="skeleton sk-row"></div>`)}</div>`);
    if (state === 'error') return mount(box, errorState(error, 'u-retry'));
    if (!users.length) return mount(box, emptyState({ iconName: 'users', title: F.q || F.role ? 'Nenhum usuário encontrado' : 'Nenhum usuário cadastrado', text: F.q || F.role ? 'Tente outro nome ou perfil.' : 'Cadastre enfermeiros, motoristas e administradores.', action: F.q || F.role ? '' : html`<button class="btn btn-primary" type="button" data-act="u-new">${raw(icon('plus', 18))}Novo usuário</button>` }));
    mount(box, html`<ul class="list" style="list-style:none;margin:0;padding:0">${users.map((u) => html`
      <li class="list-row" style="${u.active ? '' : 'opacity:.7'}">
        <div class="avatar" aria-hidden="true">${initials(u.name)}</div>
        <div class="body">
          <div class="title">${u.name}</div>
          <div class="sub">${u.login}${u.role === 'driver' && u.vehicle_plate ? ` · ${u.vehicle_model || 'Veículo'} · ${u.vehicle_plate}` : ''}${u.phone ? ` · ${u.phone}` : ''}</div>
          <div class="chips" style="margin-top:6px;gap:6px">${badges(u)}</div>
          <div class="xs muted" style="margin-top:4px">${u.rides_count} ${u.rides_count === 1 ? 'corrida' : 'corridas'} · último acesso ${u.last_login_at ? fmtDateTime(u.last_login_at) : 'nunca'}</div>
        </div>
        <div class="row-flex" style="gap:2px;flex:none">
          <button class="btn btn-ghost btn-icon" type="button" data-act="u-edit" data-id="${u.id}" aria-label="Editar ${u.name}" title="Editar">${raw(icon('pencil', 18))}</button>
          <button class="btn btn-ghost btn-icon" type="button" data-act="u-reset" data-id="${u.id}" aria-label="Redefinir senha de ${u.name}" title="Redefinir senha">${raw(icon('key-round', 18))}</button>
          <button class="btn btn-ghost btn-icon" type="button" data-act="u-toggle" data-id="${u.id}" aria-label="${u.active ? 'Desativar' : 'Reativar'} ${u.name}" title="${u.active ? 'Desativar' : 'Reativar'}">${raw(icon(u.active ? 'ban' : 'refresh-cw', 18))}</button>
        </div>
      </li>`)}</ul>`);
  }

  async function load() {
    const p = new URLSearchParams(); if (F.role) p.set('role', F.role); if (F.q) p.set('q', F.q);
    try { users = (await api.get(`/admin/users?${p}`)).users; state = 'ready'; } catch (e) { error = e.message; state = 'error'; }
    if (alive) draw();
  }
  const refilter = debounce(load, 300);
  el.addEventListener('change', (ev) => { if (ev.target.name === 'urole') { F.role = ev.target.value; load(); } });
  el.addEventListener('input', (ev) => { if (ev.target.id === 'u-q') { F.q = ev.target.value.trim(); refilter(); } });

  /* ── formulários ── */
  function userForm(u) {
    const role = u?.role || 'nurse';
    return html`
      <form id="user-form" data-form="user-form" class="stack" novalidate>
        ${u ? '' : html`<div class="field"><span class="label" id="lbl-role">Perfil</span><div class="seg" role="radiogroup" aria-labelledby="lbl-role">
          ${[['nurse', 'Enfermagem', 'stethoscope'], ['driver', 'Motorista', 'car'], ['admin', 'Admin', 'shield']].map(([v, l, i]) => html`<input type="radio" name="role" id="nr-${v}" value="${v}" ${v === role ? 'checked' : ''}><label for="nr-${v}">${raw(icon(i, 16))}${l}</label>`)}</div></div>`}
        <div class="field"><label for="uf-name">Nome completo</label><input class="input" id="uf-name" name="name" value="${u?.name || ''}" autocomplete="off" required maxlength="80"></div>
        <div class="field-row">
          <div class="field"><label for="uf-login">Usuário (para entrar)</label><input class="input" id="uf-login" name="login" value="${u?.login || ''}" autocomplete="off" autocapitalize="none" spellcheck="false" ${u ? 'disabled' : 'required'} maxlength="60" aria-describedby="uf-login-h"><span class="hint" id="uf-login-h">${u ? 'O usuário não pode ser alterado.' : 'Ex.: ana.souza'}</span></div>
          <div class="field"><label for="uf-phone">Telefone</label><input class="input" id="uf-phone" name="phone" type="tel" value="${u?.phone || ''}" autocomplete="off" maxlength="30"></div>
        </div>
        <div class="field-row" id="uf-vehicle" ${role === 'driver' ? '' : 'hidden'}>
          <div class="field"><label for="uf-model">Veículo (modelo e cor)</label><input class="input" id="uf-model" name="vehicle_model" value="${u?.vehicle_model || ''}" autocomplete="off" maxlength="60" placeholder="Ex.: Fiat Mobi branco"></div>
          <div class="field"><label for="uf-plate">Placa</label><input class="input" id="uf-plate" name="vehicle_plate" value="${u?.vehicle_plate || ''}" autocomplete="off" maxlength="12" style="text-transform:uppercase"></div>
        </div>
        ${u ? '' : html`<div class="field"><label for="uf-pass">Senha provisória <span class="muted">(opcional)</span></label><input class="input" id="uf-pass" name="password" type="text" autocomplete="off" minlength="8" maxlength="72" aria-describedby="uf-pass-h"><span class="hint" id="uf-pass-h">Em branco, geramos uma automaticamente. A pessoa troca no primeiro acesso.</span></div>`}
        <div class="form-error" id="uf-error" role="alert"></div>
      </form>`;
  }

  function openForm(u) {
    const dlg = openDialog({
      title: u ? `Editar ${u.name.split(' ')[0]}` : 'Novo usuário', cls: 'bottom',
      body: userForm(u),
      footer: html`<button class="btn btn-secondary" type="button" data-close>Cancelar</button><button class="btn btn-primary" type="submit" form="user-form" data-busy="Salvando">${u ? 'Salvar alterações' : 'Cadastrar usuário'}</button>`,
    });
    dlg.el.addEventListener('change', (ev) => { if (ev.target.name === 'role') $('#uf-vehicle', dlg.el).hidden = ev.target.value !== 'driver'; });
    onForm({
      'user-form': async (form) => {
        const setErr = (m) => { $('#uf-error', form).innerHTML = m ? `<div class="error-text">${icon('circle-alert', 16)}<span>${esc(m)}</span></div>` : ''; };
        const body = Object.fromEntries(new FormData(form));
        if (u) delete body.login;
        if (!u && !body.password) delete body.password;
        if (!u && body.password && body.password.length < 8) return setErr('A senha provisória precisa ter ao menos 8 caracteres.');
        try {
          const res = await withBusy($('button[type=submit]', dlg.el), () => (u ? api.patch(`/admin/users/${u.id}`, body) : api.post('/admin/users', body)));
          dlg.close();
          if (!u) showCredentials(res.user, res.temp_password, 'Usuário cadastrado');
          else toast('Alterações salvas.');
          load();
        } catch (e) { setErr(e.message); }
      },
    });
  }

  function showCredentials(user, pass, title) {
    const text = `NTVS Car\nUsuário: ${user.login}\nSenha provisória: ${pass}\n(Você vai criar uma nova senha no primeiro acesso.)`;
    const d = openDialog({
      title, cls: 'bottom',
      body: html`<div class="stack">
        <p class="muted">Entregue estes dados a <strong>${user.name}</strong>. Por segurança, a senha provisória <strong>não será exibida novamente</strong>.</p>
        <div class="field"><span class="label">Usuário</span><div class="secret" style="font-size:1.0625rem">${user.login}</div></div>
        <div class="field"><span class="label">Senha provisória</span><div class="secret" data-pass>${pass}</div></div>
      </div>`,
      footer: html`<button class="btn btn-secondary" type="button" data-close>Concluir</button><button class="btn btn-primary" type="button" data-copy>${raw(icon('clipboard-list', 18))}Copiar dados</button>`,
    });
    d.el.querySelector('[data-copy]').addEventListener('click', async (ev) => {
      try { await navigator.clipboard.writeText(text); toast('Dados copiados.'); } catch { toast('Não foi possível copiar. Selecione e copie manualmente.', { type: 'error' }); }
      ev.currentTarget.focus();
    });
  }

  const find = (id) => users.find((u) => u.id === Number(id));
  onAction({
    'u-new': () => openForm(null),
    'u-edit': (b) => openForm(find(b.dataset.id)),
    'u-retry': () => load(),
    'u-reset': async (b) => {
      const u = find(b.dataset.id);
      const ok = await confirmDialog({ title: `Redefinir a senha de ${u.name.split(' ')[0]}?`, message: 'Geramos uma nova senha provisória, a pessoa é desconectada de todos os aparelhos e precisará criar outra senha ao entrar.', confirmLabel: 'Redefinir senha', cancelLabel: 'Voltar' });
      if (!ok) return;
      try { const r = await api.post(`/admin/users/${u.id}/reset-password`); showCredentials(u, r.temp_password, 'Nova senha provisória'); load(); } catch (e) { toast(e.message, { type: 'error' }); }
    },
    'u-toggle': async (b) => {
      const u = find(b.dataset.id);
      if (u.active) {
        const ok = await confirmDialog({ title: `Desativar ${u.name.split(' ')[0]}?`, message: 'A pessoa não conseguirá mais entrar e será desconectada. O histórico de corridas é mantido. Você pode reativar a qualquer momento.', confirmLabel: 'Desativar usuário', cancelLabel: 'Voltar', danger: true });
        if (!ok) return;
      }
      try {
        await api.patch(`/admin/users/${u.id}`, { active: !u.active });
        toast(u.active ? 'Usuário desativado.' : 'Usuário reativado.', u.active ? { action: 'Desfazer', onAction: async () => { await api.patch(`/admin/users/${u.id}`, { active: true }).catch(() => {}); load(); } } : {});
        load();
      } catch (e) { toast(e.message, { type: 'error' }); }
    },
  });

  let first = true;
  return {
    show() { if (first) first = false; load(); },
    refresh: load,
    onEvent(type, data) { if (type === 'driver') { const u = users.find((x) => x.id === data.id); if (u && u.available !== data.available) { u.available = data.available; draw(); } } },
    destroy() { alive = false; offAction(['u-new', 'u-edit', 'u-retry', 'u-reset', 'u-toggle']); },
  };
}
