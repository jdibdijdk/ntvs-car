import { html, raw, icon } from '../ui.js';
const field = (id, name, label, ac, hint) => html`
  <div class="field">
    <label for="${id}">${label}</label>
    <div class="input-wrap has-icon has-trail">
      ${raw(icon('lock', 18))}
      <input class="input" id="${id}" name="${name}" type="password" autocomplete="${ac}" required>
      <button class="btn btn-ghost btn-icon trail" type="button" data-act="toggle-pass" data-target="${id}" aria-label="Mostrar senha" aria-pressed="false">${raw(icon('eye', 20))}</button>
    </div>
    ${hint ? html`<span class="hint">${hint}</span>` : ''}
  </div>`;
export const passwordFields = () => html`
  ${field('pw-cur', 'current', 'Senha atual', 'current-password')}
  ${field('pw-new', 'next', 'Nova senha', 'new-password', 'Use ao menos 8 caracteres.')}
  ${field('pw-cfm', 'confirm', 'Repita a nova senha', 'new-password')}`;
