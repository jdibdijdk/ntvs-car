// Ajustes (todos os perfis): aparência, notificações, localização, instalação, senha e créditos.
import { api } from '../api.js';
import { prefs } from '../prefs.js';
import { html, mount, raw, icon, onAction, onForm, offAction, openDialog, toast, withBusy, ROLE_LABEL, initials, $, esc, fmtDist } from '../ui.js';
import { pushStatus, enablePush, disablePush, notifyLocal, isIOS, isStandalone } from '../notify.js';
import { permissionState, getPosition, geoErrorMessage } from '../geo.js';
import { passwordFields } from './password-dialog.js';

const seg = (name, value, options) => html`
  <div class="seg" role="radiogroup" aria-label="${name}">
    ${options.map(([v, label, ic]) => html`<input type="radio" name="${name}" id="${name}-${v}" value="${v}" ${v === value ? 'checked' : ''}><label for="${name}-${v}">${raw(icon(ic, 16))}${label}</label>`)}
  </div>`;

const toggleRow = ({ id, title, sub, checked, disabled = false, lead }) => html`
  <div class="list-row">
    <div class="lead">${raw(icon(lead, 20))}</div>
    <div class="body"><div class="title" id="${id}-t">${title}</div>${sub ? html`<div class="sub" id="${id}-s">${sub}</div>` : ''}</div>
    <label class="switch"><input type="checkbox" id="${id}" data-pref="${id}" role="switch" aria-labelledby="${id}-t" ${sub ? `aria-describedby="${id}-s"` : ''} ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}><span class="track"></span></label>
  </div>`;

export function createSettings(el, { session, logout, version = '1.0.0' }) {
  const { user } = session;
  // Sem chave de push (modo Firebase gratuito) os avisos são gerados pelo próprio app, com ele aberto.
  const isLocal = !session.config.vapidPublicKey;
  let st = { push: null, geo: null, busy: false };
  let alive = true;

  async function refresh() {
    [st.push, st.geo] = await Promise.all([pushStatus({ local: isLocal }), permissionState()]);
    if (alive) render();
  }

  function pushBlock() {
    const p = st.push;
    if (!p) return html`<div class="list-row"><div class="body"><div class="skeleton sk-line" style="width:60%"></div></div></div>`;
    if (p.needsInstall) {
      return html`<div class="list-row"><div class="body"><div class="banner banner-warn">${raw(icon('smartphone', 18))}<div><strong>No iPhone, instale o app primeiro.</strong><br>Toque em ${raw(icon('share', 14))} Compartilhar e escolha <em>Adicionar à Tela de Início</em>. Depois abra o NTVS Car pelo novo ícone e ative as notificações aqui.</div></div></div></div>`;
    }
    if (!p.supported) return html`<div class="list-row"><div class="body"><div class="sub">Este navegador não oferece notificações. Atualize o navegador ou use o app instalado.</div></div></div>`;
    const denied = p.permission === 'denied';
    return html`
      ${toggleRow({ id: 'st-push', lead: p.subscribed ? 'bell' : 'bell-off', title: 'Notificações do aparelho', checked: p.subscribed, disabled: denied,
        sub: denied ? 'Bloqueadas neste aparelho. Libere nas configurações do navegador ou do sistema.'
          : p.local ? (p.subscribed ? 'Ativos: você é avisado enquanto o app estiver aberto, mesmo em segundo plano.' : 'Receba avisos de corridas enquanto o app estiver aberto.')
          : p.subscribed ? 'Ativas: você é avisado mesmo com o app fechado.' : 'Receba avisos de corridas mesmo com o app fechado.' })}
      ${p.local ? html`<div class="list-row"><div class="body"><div class="banner banner-warn">${raw(icon('info', 18))}<div>Mantenha o NTVS Car aberto (pode ficar em segundo plano). Com o app fechado ou o aparelho bloqueado por muito tempo, os avisos não chegam.</div></div></div></div>` : ''}
      ${p.subscribed ? html`<div class="list-row"><div class="body"><button class="btn btn-secondary btn-sm" type="button" data-act="st-test-push">${raw(icon('send', 16))}Enviar notificação de teste</button></div></div>` : ''}`;
  }

  function geoBlock() {
    const g = st.geo;
    const map = { granted: ['badge-ok', 'circle-check', 'Permitida'], denied: ['badge-danger', 'ban', 'Bloqueada'], prompt: ['badge-warn', 'info', 'Não solicitada'], unknown: ['', 'info', 'Desconhecida'], unsupported: ['badge-danger', 'ban', 'Indisponível'] };
    const [cls, ic, label] = map[g || 'unknown'];
    const why = user.role === 'driver'
      ? 'Enviada ao NTVS apenas enquanto você está disponível ou em uma corrida, e somente com o app aberto.'
      : user.role === 'nurse' ? 'Usada só para definir seu ponto de partida quando você pede uma corrida.' : 'Usada só quando você escolhe "Minha localização" no mapa.';
    return html`
      <div class="list-row">
        <div class="lead">${raw(icon('locate-fixed', 20))}</div>
        <div class="body"><div class="title">Permissão de localização</div><div class="sub">${why}</div></div>
        <span class="badge ${cls}">${raw(icon(ic, 13))}${label}</span>
      </div>
      ${g === 'denied' ? html`<div class="list-row"><div class="body"><div class="banner banner-warn">${raw(icon('triangle-alert', 18))}<div>Para liberar: ${isIOS() ? html`<em>Ajustes › Privacidade › Serviços de Localização</em> e permita para o Safari ou para o NTVS Car.` : html`toque no cadeado na barra do navegador › <em>Permissões</em> › <em>Localização</em> › Permitir.`}</div></div></div></div>` : ''}
      <div class="list-row"><div class="body"><button class="btn btn-secondary btn-sm" type="button" data-act="st-test-geo">${raw(icon('crosshair', 16))}Testar localização</button></div></div>`;
  }

  function installBlock() {
    if (isStandalone()) return html`<div class="list-row"><div class="lead">${raw(icon('badge-check', 20))}</div><div class="body"><div class="title">Aplicativo instalado</div><div class="sub">Você está usando o NTVS Car como app.</div></div></div>`;
    if (session.installPrompt) return html`<div class="list-row"><div class="lead">${raw(icon('download', 20))}</div><div class="body"><div class="title">Instalar aplicativo</div><div class="sub">Ícone na tela inicial, tela cheia e notificações.</div></div><button class="btn btn-primary btn-sm" type="button" data-act="st-install">Instalar</button></div>`;
    return html`<div class="list-row"><div class="lead">${raw(icon('smartphone', 20))}</div><div class="body"><div class="title">Instalar no aparelho</div><div class="sub">${isIOS()
      ? html`No Safari, toque em ${raw(icon('share', 13))} <strong>Compartilhar</strong> e depois em <strong>Adicionar à Tela de Início</strong>.`
      : 'No menu do navegador (⋮), escolha Instalar aplicativo ou Adicionar à tela inicial.'}</div></div></div>`;
  }

  function render() {
    mount(el, html`
      <div class="page-inner">
        <div class="page-head"><h1>Ajustes</h1></div>

        <section class="card card-pad stack" aria-label="Perfil">
          <div class="row-flex">
            <div class="avatar avatar-lg" aria-hidden="true">${initials(user.name)}</div>
            <div class="grow"><div class="strong truncate">${user.name}</div><div class="small muted truncate">${user.login}</div></div>
            <span class="badge badge-accent">${ROLE_LABEL[user.role]}</span>
          </div>
          ${user.role === 'driver' ? html`<div class="driver-card"><div class="lead">${raw(icon('car-front', 22))}</div><div class="grow"><div class="strong">${user.vehicle_model || 'Veículo'}</div><div class="small muted">Placa <span class="plate" style="font-size:.75rem;padding:0 6px">${user.vehicle_plate}</span></div></div></div>` : ''}
          <form data-form="st-phone" class="field">
            <label for="st-phone">Telefone para contato</label>
            <div class="row-flex"><input class="input" id="st-phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" value="${user.phone || ''}" placeholder="(00) 00000-0000" maxlength="30"><button class="btn btn-secondary" type="submit" data-busy="Salvando">Salvar</button></div>
            <span class="hint">${user.role === 'driver' ? 'A enfermagem usa este número para ligar durante a corrida.' : 'O motorista pode usar este número para encontrar você.'}</span>
          </form>
        </section>

        <section class="stack" aria-label="Aparência">
          <h2>Aparência</h2>
          <div class="card card-pad stack-lg">
            <div class="field"><span class="label" id="lbl-theme">Tema</span>${seg('theme', prefs.get('theme'), [['auto', 'Automático', 'monitor'], ['light', 'Claro', 'sun'], ['dark', 'Escuro', 'moon']])}</div>
            <div class="field"><span class="label" id="lbl-text">Tamanho do texto</span>${seg('text', prefs.get('text'), [['normal', 'Normal', 'a-large-small'], ['large', 'Grande', 'a-large-small']])}</div>
          </div>
        </section>

        <section class="stack" aria-label="Notificações">
          <h2>Notificações e alertas</h2>
          <div class="card list">
            ${pushBlock()}
            ${toggleRow({ id: 'st-sound', lead: 'volume-2', title: 'Som nos alertas', sub: 'Toca um aviso quando uma corrida chega com o app aberto.', checked: prefs.get('sound') })}
            ${toggleRow({ id: 'st-vibrate', lead: 'vibrate', title: 'Vibração', sub: navigator.vibrate ? 'Vibra junto com os alertas.' : 'Indisponível neste aparelho.', checked: prefs.get('vibrate') && !!navigator.vibrate, disabled: !navigator.vibrate })}
          </div>
        </section>

        <section class="stack" aria-label="Localização">
          <h2>Localização</h2>
          <div class="card list">${geoBlock()}</div>
        </section>

        <section class="stack" aria-label="Aplicativo">
          <h2>Aplicativo</h2>
          <div class="card list">
            ${installBlock()}
            <button class="list-row" type="button" data-act="st-password"><div class="lead">${raw(icon('key-round', 20))}</div><div class="body"><div class="title">Alterar senha</div></div>${raw(icon('chevron-right', 18))}</button>
          </div>
        </section>

        <button class="btn btn-danger-ghost btn-block" type="button" data-act="st-logout">${raw(icon('log-out', 18))}Sair da conta</button>

        <footer class="credits" style="margin-top:0">
          NTVS Car · versão ${version}<br>
          Realização <strong>GAT-06 - PET-Saúde</strong><br>
          <span>Mapas © colaboradores do OpenStreetMap</span>
        </footer>
      </div>`);
  }

  el.addEventListener('change', async (ev) => {
    const t = ev.target;
    if (t.name === 'theme') prefs.set('theme', t.value);
    else if (t.name === 'text') prefs.set('text', t.value);
    else if (t.id === 'st-sound') prefs.set('sound', t.checked);
    else if (t.id === 'st-vibrate') { prefs.set('vibrate', t.checked); if (t.checked) navigator.vibrate?.(80); }
    else if (t.id === 'st-push') {
      t.disabled = true;
      try {
        if (t.checked) { await enablePush(session.config.vapidPublicKey); toast('Notificações ativadas.'); } else { await disablePush({ local: isLocal }); toast('Notificações desativadas neste aparelho.'); }
      } catch (e) {
        toast(e.code === 'denied' ? 'Permissão negada. Libere as notificações nas configurações do navegador.' : 'Não foi possível ativar as notificações neste aparelho.', { type: 'error' });
      }
      await refresh();
    }
    if (t.name === 'theme' || t.name === 'text') render(); // reaplica rótulos/estado
  });

  onAction({
    'st-test-push': (btn) => withBusy(btn, async () => {
      try {
        if (isLocal) { await notifyLocal('NTVS Car', 'Notificação de teste: os avisos estão funcionando.', { tag: 'teste', force: true }); toast('Notificação enviada.'); } else { await api.post('/push/test'); toast('Notificação enviada. Ela deve chegar em instantes.'); }
      } catch (e) { toast(e.message, { type: 'error' }); }
    }),
    'st-test-geo': (btn) => withBusy(btn, async () => {
      try { const p = await getPosition({ timeout: 12000 }); toast(`Localização obtida · precisão de ${fmtDist(p.accuracy)}.`); } catch (e) { toast(geoErrorMessage(e), { type: 'error' }); }
      await refresh();
    }),
    'st-install': async () => {
      const ev = session.installPrompt; if (!ev) return;
      ev.prompt(); await ev.userChoice; session.installPrompt = null; render();
    },
    'st-password': () => openPasswordDialog(),
    'st-logout': logout,
  });
  onForm({
    'st-phone': async (form) => {
      try {
        const r = await withBusy($('button[type=submit]', form), () => api.post('/me/profile', { phone: form.phone.value }));
        user.phone = r.phone; toast('Telefone salvo.');
      } catch (e) { toast(e.message, { type: 'error' }); }
    },
  });
  window.addEventListener('installready', render);

  function openPasswordDialog() {
    const d = openDialog({
      title: 'Alterar senha',
      body: html`<form id="pw-form" data-form="st-pw" class="stack" novalidate>${passwordFields()}<div class="form-error" id="st-pw-error" role="alert"></div></form>`,
      footer: html`<button class="btn btn-secondary" type="button" data-close>Cancelar</button><button class="btn btn-primary" type="submit" form="pw-form" data-busy="Salvando">Salvar senha</button>`,
    });
    onForm({
      'st-pw': async (form) => {
        const err = $('#st-pw-error', form);
        const setErr = (m) => { err.innerHTML = m ? `<div class="error-text">${icon('circle-alert', 16)}<span>${esc(m)}</span></div>` : ''; };
        if (form.next.value.length < 8) return setErr('A nova senha precisa ter ao menos 8 caracteres.');
        if (form.next.value !== form.confirm.value) return setErr('As senhas não coincidem.');
        try {
          await withBusy(d.el.querySelector('button[type=submit]'), () => api.post('/me/password', { current: form.current.value, next: form.next.value }));
          d.close(); toast('Senha alterada. Outros aparelhos foram desconectados.');
        } catch (e) { setErr(e.message); }
      },
    });
  }

  render();
  refresh();
  return {
    refresh, render,
    destroy() { alive = false; offAction(['st-test-push', 'st-test-geo', 'st-install', 'st-password', 'st-logout']); window.removeEventListener('installready', render); },
  };
}
