// Envoltório do Leaflet: marcadores, rotas e enquadramento, com o visual do app.
import { icon } from './icons.js';

const PIN_COLORS = { origin: '#1d5fd1', dest: '#0b7a6d', neutral: '#566363' };
const pinSvg = (c) => `<svg viewBox="0 0 40 48" width="40" height="48" aria-hidden="true"><path d="M20 0C9 0 0 8.7 0 19.5 0 33 20 48 20 48s20-15 20-28.5C40 8.7 31 0 20 0z" fill="${c}"/><circle cx="20" cy="19.5" r="13" fill="#fff" opacity=".2"/></svg>`;

function divIcon(spec) {
  const { kind, state, label } = spec;
  let inner = '', size = [0, 0];
  if (kind === 'me') inner = '<div class="mk mk-me"></div>';
  else if (kind === 'origin' || kind === 'dest') {
    inner = `<div class="mk-pin">${pinSvg(PIN_COLORS[kind])}<span>${icon(kind === 'dest' ? 'flag' : 'circle-dot', 18)}</span></div>`;
  } else if (kind === 'car') {
    inner = `<div class="mk"><div class="mk-car ${state || ''} ${spec.small ? 'sm' : ''}">${icon('car-front', spec.small ? 16 : 20)}</div>${label ? `<span class="mk-label">${label.replace(/[<>&"]/g, '')}</span>` : ''}</div>`;
  }
  return L.divIcon({ html: inner, className: 'mk-host', iconSize: size, iconAnchor: [0, 0] });
}

export function createMap(el, { tileUrl, attribution, center = [-14.235, -51.925], zoom = 4, interactive = true } = {}) {
  const map = L.map(el, {
    zoomControl: false, attributionControl: false, zoomSnap: 0.5, zoomDelta: 1, inertia: true,
    dragging: interactive, scrollWheelZoom: interactive, touchZoom: interactive, doubleClickZoom: interactive, boxZoom: false, keyboard: interactive,
  }).setView(center, zoom);
  L.tileLayer(tileUrl, { maxZoom: 19, crossOrigin: true, attribution }).addTo(map);
  L.control.attribution({ position: 'topright', prefix: false }).addTo(map);

  const markers = new Map();
  const routes = new Map();

  const api = {
    map,
    marker(key, latlng, spec) {
      const sig = JSON.stringify(spec);
      let m = markers.get(key);
      if (!m) {
        m = { m: L.marker(latlng, { icon: divIcon(spec), keyboard: false, interactive: false, zIndexOffset: spec.kind === 'me' ? 1000 : spec.kind === 'car' ? 800 : 500 }).addTo(map), sig };
        markers.set(key, m);
      } else {
        m.m.setLatLng(latlng);
        if (m.sig !== sig) { m.m.setIcon(divIcon(spec)); m.sig = sig; }
      }
      return m.m;
    },
    removeMarker(key) { const m = markers.get(key); if (m) { m.m.remove(); markers.delete(key); } },
    removeMarkersWhere(pred) { for (const k of [...markers.keys()]) if (pred(k)) api.removeMarker(k); },
    clearMarkers() { for (const k of [...markers.keys()]) api.removeMarker(k); },
    route(key, latlngs, { dashed = false, color = '#12a594' } = {}) {
      api.removeRoute(key);
      if (!latlngs || latlngs.length < 2) return;
      const casing = L.polyline(latlngs, { color: '#fff', weight: 9, opacity: 0.85, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(map);
      const line = L.polyline(latlngs, { color, weight: 5, opacity: 1, lineCap: 'round', lineJoin: 'round', dashArray: dashed ? '2 10' : null, interactive: false }).addTo(map);
      routes.set(key, [casing, line]);
    },
    removeRoute(key) { const r = routes.get(key); if (r) { r.forEach((l) => l.remove()); routes.delete(key); } },
    clearRoutes() { for (const k of [...routes.keys()]) api.removeRoute(k); },
    /** Enquadra os pontos deixando espaço para a sheet inferior (bottom) ou painel lateral (left). */
    fit(points, { top = 70, bottom = 24, left = 24, right = 24, maxZoom = 17, animate = true } = {}) {
      const pts = points.filter(Boolean);
      if (!pts.length) return;
      map.stop(); // chamadas seguidas durante a animação de zoom do Leaflet se atrapalham
      if (pts.length === 1) { api.focus(pts[0], 16, { bottom, left, animate }); return; }
      map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [left, top], paddingBottomRight: [right, bottom], maxZoom, animate });
    },
    /** Centraliza um ponto na área visível (descontando a sheet). */
    focus(latlng, zoom = 16, { bottom = 0, left = 0, animate = true } = {}) {
      const z = zoom ?? map.getZoom();
      const size = map.getSize();
      const p = map.project(latlng, z).add([-left / 2, bottom / 2]);
      void size;
      map.setView(map.unproject(p, z), z, { animate });
    },
    onClick(fn) { map.on('click', (e) => fn([e.latlng.lat, e.latlng.lng])); },
    invalidate() { map.invalidateSize({ animate: false }); },
    destroy() { map.remove(); markers.clear(); routes.clear(); },
  };
  return api;
}

export const toLatLng = (p) => (p ? [p.lat, p.lng] : null);
