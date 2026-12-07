// Executa antes da pintura para evitar o "flash" de tema errado. Mantém a mesma lógica de prefs.js.
(function () {
  try {
    var p = JSON.parse(localStorage.getItem('ntvs.prefs') || '{}');
    var theme = p.theme || 'auto';
    var dark = theme === 'dark' || (theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    var r = document.documentElement;
    r.dataset.theme = dark ? 'dark' : 'light';
    r.dataset.text = p.text === 'large' ? 'large' : 'normal';
    var m = document.getElementById('meta-theme');
    if (m) m.content = dark ? '#0b1011' : '#f5f7f7';
  } catch (e) { /* segue com o padrão claro */ }
})();
