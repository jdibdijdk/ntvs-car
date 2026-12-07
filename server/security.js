// Cabeçalhos de segurança compartilhados entre o servidor Node e o build para Cloudflare (arquivo _headers).
function tileOrigin(tileUrl) {
  try {
    const u = new URL(tileUrl.replace('{s}', 'a').replace(/\{[xyz]\}/g, '0').replace('{r}', ''));
    return tileUrl.includes('{s}') ? `${u.protocol}//*.${u.hostname.split('.').slice(1).join('.')}` : u.origin;
  } catch { return ''; }
}

export function buildCsp(tileUrl) {
  return [
    "default-src 'self'",
    `img-src 'self' data: blob: ${tileOrigin(tileUrl)}`,
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "connect-src 'self'",
    "font-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

export function securityHeaders({ tileUrl, hsts }) {
  const h = {
    'Content-Security-Policy': buildCsp(tileUrl),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'geolocation=(self), notifications=(self), camera=(), microphone=()',
  };
  if (hsts) h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  return h;
}
