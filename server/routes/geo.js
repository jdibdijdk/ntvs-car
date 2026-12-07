// Proxy de geocodificação/rotas. O navegador nunca fala direto com Nominatim/OSRM: assim aplicamos
// cache, limite de taxa, User-Agent identificado (exigência do Nominatim) e protegemos o IP dos usuários.
import { Router } from 'express';
import { requireAuth } from '../auth.js';
import { config } from '../config.js';
import { HttpError, cleanText, isLat, isLng, rateLimiter } from '../util.js';

export const router = Router();
router.use('/geo', requireAuth(), rateLimiter({ windowMs: 60_000, max: 90, key: (req) => `geo|${req.user.id}` }));

const cache = new Map();
const CACHE_MAX = 800;
function cached(key, ttlMs, load) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  const value = load().catch((e) => { cache.delete(key); throw e; });
  cache.set(key, { exp: Date.now() + ttlMs, value });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return value;
}

// Nominatim permite no máximo 1 requisição por segundo: serializa as chamadas.
let chain = Promise.resolve();
function nominatim(path) {
  const run = chain.then(async () => {
    const r = await fetch(`${config.nominatimUrl}${path}`, {
      headers: { 'User-Agent': config.geoUserAgent, 'Accept-Language': 'pt-BR' },
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) throw new Error(`nominatim ${r.status}`);
    return r.json();
  });
  chain = run.catch(() => {}).then(() => new Promise((ok) => setTimeout(ok, config.isProd ? 1050 : 0)));
  return run;
}

function shortLabel(item) {
  const a = item.address || {};
  const street = a.road || a.pedestrian || a.footway || a.neighbourhood || '';
  const num = a.house_number ? `, ${a.house_number}` : '';
  const place = item.name && item.name !== street ? item.name : '';
  const area = a.suburb || a.neighbourhood || a.city_district || '';
  const city = a.city || a.town || a.village || a.municipality || '';
  const main = place || (street ? `${street}${num}` : item.display_name.split(',')[0]);
  const sub = [place ? street + num : '', area, city].filter(Boolean).join(' · ');
  return { title: main, subtitle: sub };
}

router.get('/geo/search', async (req, res) => {
  const q = cleanText(String(req.query.q || ''), 120);
  if (q.length < 3) return res.json({ results: [] });
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  let bias = '';
  if (isLat(lat) && isLng(lng)) bias = `&viewbox=${(lng - 0.4).toFixed(4)},${(lat + 0.4).toFixed(4)},${(lng + 0.4).toFixed(4)},${(lat - 0.4).toFixed(4)}`;
  try {
    const data = await cached(`s|${q.toLowerCase()}|${bias}`, 3600_000, () =>
      nominatim(`/search?format=jsonv2&addressdetails=1&limit=6&countrycodes=br&accept-language=pt-BR${bias}&q=${encodeURIComponent(q)}`));
    res.json({
      results: data.map((d) => ({ ...shortLabel(d), label: d.display_name, lat: Number(d.lat), lng: Number(d.lon) })),
    });
  } catch { throw new HttpError(502, 'geo_unavailable', 'A busca de endereços está indisponível. Marque o destino no mapa.'); }
});

router.get('/geo/reverse', async (req, res) => {
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  if (!isLat(lat) || !isLng(lng)) throw new HttpError(400, 'invalid_location', 'Localização inválida.');
  try {
    const d = await cached(`r|${lat.toFixed(4)}|${lng.toFixed(4)}`, 6 * 3600_000, () =>
      nominatim(`/reverse?format=jsonv2&addressdetails=1&zoom=18&accept-language=pt-BR&lat=${lat}&lon=${lng}`));
    if (!d || d.error) return res.json({ title: '', subtitle: '', label: '' });
    res.json({ ...shortLabel(d), label: d.display_name });
  } catch { throw new HttpError(502, 'geo_unavailable', 'Não foi possível obter o endereço deste ponto.'); }
});

router.get('/geo/route', async (req, res) => {
  const [a, b] = ['from', 'to'].map((k) => String(req.query[k] || '').split(',').map(Number));
  if (!(isLat(a[0]) && isLng(a[1]) && isLat(b[0]) && isLng(b[1]))) throw new HttpError(400, 'invalid_location', 'Localização inválida.');
  try {
    const out = await cached(`o|${a.map((n) => n.toFixed(4))}|${b.map((n) => n.toFixed(4))}`, 600_000, async () => {
      const r = await fetch(`${config.osrmUrl}/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson`, {
        headers: { 'User-Agent': config.geoUserAgent }, signal: AbortSignal.timeout(7000),
      });
      if (!r.ok) throw new Error(`osrm ${r.status}`);
      const j = await r.json();
      const route = j.routes?.[0];
      if (!route) throw new Error('no route');
      let coords = route.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
      if (coords.length > 400) { const step = Math.ceil(coords.length / 400); coords = coords.filter((_, i) => i % step === 0 || i === coords.length - 1); }
      return { distance_m: Math.round(route.distance), duration_s: Math.round(route.duration), coords };
    });
    res.json(out);
  } catch { throw new HttpError(502, 'geo_unavailable', 'Rota indisponível no momento.'); }
});
