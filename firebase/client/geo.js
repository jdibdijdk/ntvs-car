// Busca de endereços, endereço de um ponto e rota. Sem servidor, o app fala direto com o Nominatim e o OSRM
// (ambos aceitam chamadas do navegador). Mantém cache e no máximo 1 consulta por segundo ao Nominatim.
import { cleanText, isLat, isLng } from '../../server/util.js';

const DEFAULTS = { nominatimUrl: 'https://nominatim.openstreetmap.org', osrmUrl: 'https://router.project-osrm.org' };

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

export function createGeo(ctx) {
  const cfg = { ...DEFAULTS, ...(ctx.config.geo || {}) };
  const cache = new Map();
  let chain = Promise.resolve();

  function cached(key, ttlMs, load) {
    const hit = cache.get(key);
    if (hit && hit.exp > Date.now()) return hit.value;
    const value = load().catch((e) => { cache.delete(key); throw e; });
    cache.set(key, { exp: Date.now() + ttlMs, value });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return value;
  }
  // Nominatim: no máximo 1 requisição por segundo.
  function nominatim(path) {
    const run = chain.then(async () => {
      const r = await fetch(`${cfg.nominatimUrl}${path}`, { headers: { 'Accept-Language': 'pt-BR' }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`nominatim ${r.status}`);
      return r.json();
    });
    chain = run.catch(() => {}).then(() => new Promise((ok) => setTimeout(ok, ctx.config.geoDelayMs ?? 1050)));
    return run;
  }

  return {
    async search(q) {
      const text = cleanText(String(q.q || ''), 120);
      if (text.length < 3) return { results: [] };
      const lat = Number(q.lat), lng = Number(q.lng);
      let bias = '';
      if (isLat(lat) && isLng(lng)) bias = `&viewbox=${(lng - 0.4).toFixed(4)},${(lat + 0.4).toFixed(4)},${(lng + 0.4).toFixed(4)},${(lat - 0.4).toFixed(4)}`;
      try {
        const rows = await cached(`s|${text.toLowerCase()}|${bias}`, 3600_000, () =>
          nominatim(`/search?format=jsonv2&addressdetails=1&limit=6&countrycodes=br&accept-language=pt-BR${bias}&q=${encodeURIComponent(text)}`));
        return { results: rows.map((d) => ({ ...shortLabel(d), label: d.display_name, lat: Number(d.lat), lng: Number(d.lon) })) };
      } catch { throw ctx.fail(502, 'geo_unavailable', 'A busca de endereços está indisponível. Marque o destino no mapa.'); }
    },
    async reverse(q) {
      const lat = Number(q.lat), lng = Number(q.lng);
      if (!isLat(lat) || !isLng(lng)) throw ctx.fail(400, 'invalid_location', 'Localização inválida.');
      try {
        const d = await cached(`r|${lat.toFixed(4)}|${lng.toFixed(4)}`, 6 * 3600_000, () =>
          nominatim(`/reverse?format=jsonv2&addressdetails=1&zoom=18&accept-language=pt-BR&lat=${lat}&lon=${lng}`));
        if (!d || d.error) return { title: '', subtitle: '', label: '' };
        return { ...shortLabel(d), label: d.display_name };
      } catch { throw ctx.fail(502, 'geo_unavailable', 'Não foi possível obter o endereço deste ponto.'); }
    },
    async route(q) {
      const [a, b] = ['from', 'to'].map((k) => String(q[k] || '').split(',').map(Number));
      if (!(isLat(a[0]) && isLng(a[1]) && isLat(b[0]) && isLng(b[1]))) throw ctx.fail(400, 'invalid_location', 'Localização inválida.');
      try {
        return await cached(`o|${a.map((n) => n.toFixed(4))}|${b.map((n) => n.toFixed(4))}`, 600_000, async () => {
          const r = await fetch(`${cfg.osrmUrl}/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(8000) });
          if (!r.ok) throw new Error(`osrm ${r.status}`);
          const route = (await r.json()).routes?.[0];
          if (!route) throw new Error('no route');
          let coords = route.geometry.coordinates.map(([lo, la]) => [la, lo]);
          if (coords.length > 400) { const step = Math.ceil(coords.length / 400); coords = coords.filter((_, i) => i % step === 0 || i === coords.length - 1); }
          return { distance_m: Math.round(route.distance), duration_s: Math.round(route.duration), coords };
        });
      } catch { throw ctx.fail(502, 'geo_unavailable', 'Rota indisponível no momento.'); }
    },
  };
}
