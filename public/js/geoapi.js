// Busca de endereços, geocodificação reversa e rotas (via proxy do servidor) + cálculos locais.
import { api } from './api.js';

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
export function haversine(a, b) {
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(x)));
}
/** Estimativa grosseira (linha reta × 1,35 a ~25 km/h) para quando o serviço de rotas não responde. */
export const estimate = (a, b) => {
  const d = Math.round(haversine(a, b) * 1.35);
  return { distance_m: d, duration_s: Math.round(d / 6.9), coords: [[a.lat, a.lng], [b.lat, b.lng]], estimated: true };
};
export const etaSeconds = (meters) => Math.round((meters * 1.35) / 6.9);

export const searchPlaces = (q, near, opts) => api.get(`/geo/search?q=${encodeURIComponent(q)}${near ? `&lat=${near.lat.toFixed(4)}&lng=${near.lng.toFixed(4)}` : ''}`, opts);
export const reverseGeocode = (p) => api.get(`/geo/reverse?lat=${p.lat.toFixed(6)}&lng=${p.lng.toFixed(6)}`);

const routeCache = new Map();
export async function getRoute(a, b) {
  const key = `${a.lat.toFixed(4)},${a.lng.toFixed(4)}|${b.lat.toFixed(4)},${b.lng.toFixed(4)}`;
  if (routeCache.has(key)) return routeCache.get(key);
  let out;
  try { out = await api.get(`/geo/route?from=${a.lat},${a.lng}&to=${b.lat},${b.lng}`); } catch { out = estimate(a, b); }
  routeCache.set(key, out);
  if (routeCache.size > 60) routeCache.delete(routeCache.keys().next().value);
  return out;
}
export const addressOf = (r) => [r.title, r.subtitle].filter(Boolean).join(', ');
