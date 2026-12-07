// Gera o service worker final: injeta a versão (hash do conteúdo) e a lista de arquivos do pré-cache.
// Usado pelo servidor Node (em tempo de execução) e pelo build do Cloudflare (scripts/build-cloudflare.js).
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

function listFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) listFiles(p, out);
    else out.push(p);
  }
  return out;
}

export function renderServiceWorker(publicDir) {
  const files = listFiles(publicDir)
    .map((p) => ({ p, rel: relative(publicDir, p).split(sep).join('/') }))
    .filter(({ rel }) => !['sw.js', '_headers'].includes(rel) && !rel.endsWith('.map') && !/vendor\/leaflet\/images\/(marker|layers)/.test(rel) && !rel.startsWith('icons/src'))
    .sort((a, b) => (a.rel < b.rel ? -1 : 1));
  const hash = createHash('sha1');
  const urls = ['/'];
  for (const { p, rel } of files) {
    hash.update(rel).update(readFileSync(p));
    if (rel !== 'index.html') urls.push('/' + rel);
  }
  const build = hash.digest('hex').slice(0, 10);
  const out = readFileSync(join(publicDir, 'sw.js'), 'utf8')
    .replaceAll('__BUILD__', () => build)
    .replaceAll('__PRECACHE__', () => JSON.stringify(urls));
  if (/__(BUILD|PRECACHE)__/.test(out)) throw new Error('sw.js: marcadores não substituídos');
  return out;
}
