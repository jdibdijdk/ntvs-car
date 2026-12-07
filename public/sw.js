/* Service worker do NTVS Car — o servidor (ou o build do Cloudflare) preenche a versão e a lista de pré-cache nas duas linhas abaixo. */
const BUILD = '__BUILD__';
const PRECACHE = __PRECACHE__;
const CACHE = `ntvs-car-${BUILD}`;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => Promise.all(PRECACHE.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})))).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('ntvs-car-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // tiles do mapa: cache HTTP do navegador
  if (url.pathname.startsWith('/api/') || url.pathname === '/sw.js') return; // dados sempre ao vivo

  // Navegação: rede primeiro (pega a versão nova), cai para o shell em cache se estiver offline.
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(() => caches.match('/')));
    return;
  }
  // Arquivos estáticos: o cache é versionado por build, então cache-first é seguro.
  event.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    })),
  );
});

/* ── Notificações push ── */
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: 'NTVS Car', body: event.data ? event.data.text() : '' }; }
  const urgent = data.kind === 'offer';
  event.waitUntil(self.registration.showNotification(data.title || 'NTVS Car', {
    body: data.body || '',
    tag: data.tag || undefined,
    renotify: !!data.tag,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    vibrate: urgent ? [300, 120, 300, 120, 300] : [160, 80, 160],
    requireInteraction: urgent,
    data: { url: data.url || '/' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (c.url.startsWith(self.location.origin) && 'focus' in c) { await c.focus(); return; }
    }
    await self.clients.openWindow(target);
  })());
});

// O navegador pode trocar a inscrição push; renovamos usando a mesma chave de aplicação.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const old = event.oldSubscription;
    const key = old?.options?.applicationServerKey;
    if (!key) return;
    const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await fetch('/api/push/subscribe', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ntvs' },
      body: JSON.stringify({ subscription: sub.toJSON() }),
    });
  })());
});
