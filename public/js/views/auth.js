import { api } from '../api.js';
import { html, mount, raw, icon, onForm, onAction, withBusy, $, esc } from '../ui.js';

export const brandMark = (size = 30) => `<svg width="${size}" height="${size}" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M16 2.5c-5.8 0-10.5 4.4-10.5 10 0 7.4 8.4 15.5 9.8 16.8a1 1 0 0 0 1.4 0c1.4-1.3 9.8-9.4 9.8-16.8 0-5.6-4.7-10-10.5-10z" fill="currentColor"/><path d="M16 7.5v9M11.5 12h9" stroke="var(--accent)" stroke-width="2.8" stroke-linecap="round"/></svg>`;

export const creditsBlock = () => html`<footer class="credits">Realização<br><strong>GAT-06 - PET-Saúde</strong></footer>`;

const passwordField = ({ id, name, label, autocomplete, hint }) => html`
  <div class="field">
    <label for="${id}">${label}</label>
    <div class="input-wrap has-icon has-trail">
      ${raw(icon('lock', 18))}
      <input class="input" id="${id}" name="${name}" type="password" autocomplete="${autocomplete}" required ${hint ? `aria-describedby="${id}-hint"` : ''}>
      <button class="btn btn-ghost btn-icon trail" type="button" data-act="toggle-pass" data-target="${id}" aria-label="Mostrar senha" aria-pressed="false">${raw(icon('eye', 20))}</button>
    </div>
    ${hint ? html`<span class="hint" id="${id}-hint">${hint}</span>` : ''}
  </div>`;

onAction({
  'toggle-pass': (btn) => {
    const input = document.getElementById(btn.dataset.target);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.setAttribute('aria-pressed', String(show));
    btn.setAttribute('aria-label', show ? 'Ocultar senha' : 'Mostrar senha');
    btn.innerHTML = icon(show ? 'eye-off' : 'eye', 20);
  },
});

export function renderLogin(root, { onSuccess, notice }) {
  mount(root, html`
    <main class="auth">
      <div class="auth-top">
        <div class="brand-mark">${raw(brandMark(32))}</div>
        <div>
          <h1>NTVS Car</h1>
          <p class="muted">Núcleo Técnico de Vigilância em Saúde</p>
        </div>
      </div>
      ${notice ? html`<div class="banner banner-warn" role="status" style="margin-bottom:16px">${raw(icon('info', 18))}<div>${notice}</div></div>` : ''}
      <form class="auth-form" data-form="login" novalidate>
        <div class="field">
          <label for="login">Usuário</label>
          <div class="input-wrap has-icon">
            ${raw(icon('user-round', 18))}
            <input class="input" id="login" name="login" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" inputmode="email" required>
          </div>
        </div>
        ${passwordField({ id: 'password', name: 'password', label: 'Senha', autocomplete: 'current-password' })}
        <div class="form-error" id="login-error" role="alert"></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" data-busy="Entrando">Entrar</button>
      </form>
      <p class="small muted center mt-lg">Não tem acesso ou esqueceu a senha? Fale com o administrador do NTVS.</p>
      ${creditsBlock()}
    </main>`);
  onForm({
    login: async (form) => {
      const err = $('#login-error', form);
      const login = form.login.value.trim(), password = form.password.value;
      const setErr = (m) => { err.innerHTML = m ? `<div class="error-text">${icon('circle-alert', 16)}<span>${esc(m)}</span></div>` : ''; form.login.setAttribute('aria-invalid', m ? 'true' : 'false'); };
      if (!login || !password) { setErr('Informe usuário e senha.'); (login ? form.password : form.login).focus(); return; }
      setErr('');
      try {
        const data = await withBusy($('button[type=submit]', form), () => api.post('/auth/login', { login, password }));
        await onSuccess(data);
      } catch (e) { setErr(e.message); form.password.value = ''; form.password.focus(); }
    },
  });
  $('#login').focus();
}

/** Primeiro acesso (modo Firebase): cria o administrador inicial. Exige o código de instalação guardado no Firestore. */
export function renderSetup(root, { onSuccess, notice }) {
  mount(root, html`
    <main class="auth">
      <div class="auth-top">
        <div class="brand-mark">${raw(brandMark(32))}</div>
        <div>
          <h1>Configurar o NTVS Car</h1>
          <p class="muted">Crie o primeiro administrador. Depois dele, os demais usuários são cadastrados dentro do app.</p>
        </div>
      </div>
      ${notice ? html`<div class="banner banner-warn" role="status" style="margin-bottom:16px">${raw(icon('info', 18))}<div>${notice}</div></div>` : ''}
      <form class="auth-form" data-form="setup" novalidate>
        <div class="field">
          <label for="s-code">Código de instalação</label>
          <div class="input-wrap has-icon">
            ${raw(icon('key-round', 18))}
            <input class="input" id="s-code" name="code" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" required aria-describedby="s-code-hint">
          </div>
          <span class="hint" id="s-code-hint">Está no campo <em>code</em> do documento <em>config/setup</em> do Firestore (veja o README).</span>
        </div>
        <div class="field">
          <label for="s-name">Nome completo</label>
          <div class="input-wrap has-icon">
            ${raw(icon('user', 18))}
            <input class="input" id="s-name" name="name" autocomplete="name" required>
          </div>
        </div>
        <div class="field">
          <label for="s-login">Usuário</label>
          <div class="input-wrap has-icon">
            ${raw(icon('user-round', 18))}
            <input class="input" id="s-login" name="login" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required aria-describedby="s-login-hint">
          </div>
          <span class="hint" id="s-login-hint">De 3 a 60 caracteres: letras, números, ponto, hífen ou @.</span>
        </div>
        ${passwordField({ id: 's-pass', name: 'password', label: 'Senha', autocomplete: 'new-password', hint: 'Use ao menos 8 caracteres.' })}
        ${passwordField({ id: 's-pass2', name: 'confirm', label: 'Repita a senha', autocomplete: 'new-password' })}
        <div class="form-error" id="setup-error" role="alert"></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" data-busy="Criando">Criar administrador</button>
      </form>
      ${creditsBlock()}
    </main>`);
  onForm({
    setup: async (form) => {
      const err = $('#setup-error', form);
      const setErr = (m, field) => { err.innerHTML = m ? `<div class="error-text">${icon('circle-alert', 16)}<span>${esc(m)}</span></div>` : ''; if (m && field) field.focus(); };
      const code = form.code.value.trim(), name = form.name.value.trim(), login = form.login.value.trim(), password = form.password.value;
      if (!code) return setErr('Informe o código de instalação.', form.code);
      if (name.length < 2) return setErr('Informe o nome completo.', form.name);
      if (!login) return setErr('Escolha um nome de usuário.', form.login);
      if (password.length < 8) return setErr('A senha precisa ter ao menos 8 caracteres.', form.password);
      if (password !== form.confirm.value) return setErr('As senhas não coincidem.', form.confirm);
      setErr('');
      try {
        const data = await withBusy($('button[type=submit]', form), () => api.post('/setup', { code, name, login, password }));
        await onSuccess(data);
      } catch (e) { setErr(e.message); }
    },
  });
  $('#s-code').focus();
}

export function showPasswordChange(root, { user, onDone }) {
  mount(root, html`
    <main class="auth">
      <div class="auth-top">
        <div class="brand-mark">${raw(icon('key-round', 28))}</div>
        <div>
          <h1>Crie sua senha</h1>
          <p class="muted">Olá, ${user.name.split(' ')[0]}. Por segurança, troque a senha provisória antes de continuar.</p>
        </div>
      </div>
      <form class="auth-form" data-form="first-password" novalidate>
        ${passwordField({ id: 'cur', name: 'current', label: 'Senha provisória', autocomplete: 'current-password' })}
        ${passwordField({ id: 'nxt', name: 'next', label: 'Nova senha', autocomplete: 'new-password', hint: 'Use ao menos 8 caracteres.' })}
        ${passwordField({ id: 'cfm', name: 'confirm', label: 'Repita a nova senha', autocomplete: 'new-password' })}
        <div class="form-error" id="pw-error" role="alert"></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" data-busy="Salvando">Salvar nova senha</button>
        <button class="btn btn-ghost btn-block" type="button" data-act="pw-logout">Sair</button>
      </form>
      ${creditsBlock()}
    </main>`);
  onForm({
    'first-password': async (form) => {
      const err = $('#pw-error', form);
      const setErr = (m) => { err.innerHTML = m ? `<div class="error-text">${icon('circle-alert', 16)}<span>${esc(m)}</span></div>` : ''; };
      if (form.next.value.length < 8) return setErr('A nova senha precisa ter ao menos 8 caracteres.'), form.next.focus();
      if (form.next.value !== form.confirm.value) return setErr('As senhas não coincidem.'), form.confirm.focus();
      setErr('');
      try {
        await withBusy($('button[type=submit]', form), () => api.post('/me/password', { current: form.current.value, next: form.next.value }));
        await onDone();
      } catch (e) { setErr(e.message); }
    },
  });
  onAction({ 'pw-logout': async () => { await api.post('/auth/logout').catch(() => {}); location.reload(); } });
  $('#cur').focus();
}
