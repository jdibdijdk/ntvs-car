export class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;

/** Distância em metros (grande círculo) entre dois pontos. */
export function haversine(lat1, lng1, lat2, lng2) {
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
export const isLat = (v) => isNum(v) && v >= -90 && v <= 90;
export const isLng = (v) => isNum(v) && v >= -180 && v <= 180;

/** Texto limpo: string, sem caracteres de controle, aparado e com tamanho máximo. */
export function cleanText(v, max = 200) {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function parsePoint(p, label) {
  if (!p || !isLat(p.lat) || !isLng(p.lng)) throw new HttpError(400, 'invalid_location', `Localização de ${label} inválida.`);
  return { lat: p.lat, lng: p.lng, address: cleanText(p.address, 240) };
}

export function intParam(v, def, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** Limitador simples em memória (janela deslizante) — suficiente para uma instância. Sem timers: poda ao usar. */
export function rateLimiter({ windowMs, max, key = (req) => req.ip }) {
  const hits = new Map();
  let lastPrune = Date.now();
  return (req, res, next) => {
    const t = Date.now();
    const cutoff = t - windowMs;
    if (t - lastPrune > windowMs) {
      lastPrune = t;
      for (const [k, arr] of hits) {
        const kept = arr.filter((x) => x > cutoff);
        if (kept.length) hits.set(k, kept); else hits.delete(k);
      }
    }
    const k = key(req);
    const arr = (hits.get(k) || []).filter((x) => x > cutoff);
    if (arr.length >= max) {
      res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
      return res.status(429).json({ error: 'rate_limited', message: 'Muitas tentativas. Aguarde um instante e tente de novo.' });
    }
    arr.push(t);
    hits.set(k, arr);
    next();
  };
}
