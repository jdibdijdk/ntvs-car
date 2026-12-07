// Preferências do aparelho (tema, tamanho do texto, som, vibração, avisos locais) — ficam no localStorage.
const KEY = 'ntvs.prefs';
const DEFAULTS = { theme: 'auto', text: 'normal', sound: true, vibrate: true, alerts: true };
let state = { ...DEFAULTS };
try { state = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { /* usa padrão */ }

const mq = window.matchMedia('(prefers-color-scheme: dark)');
export const isDark = () => state.theme === 'dark' || (state.theme === 'auto' && mq.matches);

export function apply() {
  const r = document.documentElement;
  r.dataset.theme = isDark() ? 'dark' : 'light';
  r.dataset.text = state.text === 'large' ? 'large' : 'normal';
  const m = document.getElementById('meta-theme');
  if (m) m.content = isDark() ? '#0b1011' : '#f5f7f7';
  window.dispatchEvent(new CustomEvent('themechange'));
}
mq.addEventListener?.('change', () => { if (state.theme === 'auto') apply(); });

export const prefs = {
  get: (k) => state[k],
  set(k, v) {
    state[k] = v;
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* modo privado */ }
    apply();
  },
};
