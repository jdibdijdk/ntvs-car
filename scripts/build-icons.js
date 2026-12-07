// Gera public/js/icons.js a partir do conjunto Lucide (ISC). Só os ícones usados entram no bundle.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const NAMES = [
  'map-pin', 'navigation', 'car', 'car-front', 'user', 'users', 'clock', 'check', 'x', 'bell', 'bell-off', 'moon', 'sun',
  'log-out', 'settings', 'history', 'shield', 'phone', 'search', 'locate-fixed', 'building-2', 'stethoscope', 'plus',
  'pencil', 'key-round', 'download', 'chevron-right', 'chevron-left', 'arrow-right', 'circle-alert', 'wifi-off', 'route',
  'gauge', 'calendar', 'funnel', 'trash-2', 'refresh-cw', 'a-large-small', 'vibrate', 'volume-2', 'info', 'heart-pulse',
  'layout-dashboard', 'map', 'list-checks', 'smartphone', 'share', 'monitor', 'power', 'circle-check', 'triangle-alert',
  'flag', 'crosshair', 'timer', 'mail', 'eye', 'eye-off', 'lock', 'ban', 'clipboard-list', 'file-down', 'message-square-text',
  'undo-2', 'palette', 'send', 'navigation-2', 'circle-dot', 'badge-check', 'user-round',
];
const inner = (svg) => svg.replace(/<!--[\s\S]*?-->/g, '').replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '').replace(/\s+/g, ' ').trim();
const out = {};
for (const n of NAMES) out[n] = inner(readFileSync(join(root, 'node_modules/lucide-static/icons', `${n}.svg`), 'utf8'));
const body = `// Gerado por scripts/build-icons.js — Lucide (ISC). Não editar à mão.
const PATHS = ${JSON.stringify(out, null, 1)};
export function icon(name, size = 20, cls = '') {
  const p = PATHS[name];
  if (!p) return '';
  return \`<svg class="icon \${cls}" width="\${size}" height="\${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">\${p}</svg>\`;
}
export const iconNames = Object.keys(PATHS);
`;
writeFileSync(join(root, 'public/js/icons.js'), body);
console.log('icons ok', NAMES.length);
