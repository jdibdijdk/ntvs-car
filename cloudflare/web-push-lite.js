// Web Push (RFC 8030 + VAPID RFC 8292 + criptografia aes128gcm RFC 8291) só com WebCrypto e fetch.
// A biblioteca "web-push" usa módulos de rede do Node que não existem no Workers; no build do
// Cloudflare o wrangler.jsonc troca "web-push" por este arquivo (mesma API que push.js usa).

const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

const b64uEncode = (bytes) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const b64uDecode = (str) => {
  const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str).length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

let vapid = null; // { subject, publicKey, privateKey, signKey? }

async function generateVAPIDKeys() {
  const pair = await subtle().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await subtle().exportKey('jwk', pair.privateKey);
  return { publicKey: b64uEncode(concat(Uint8Array.of(4), b64uDecode(jwk.x), b64uDecode(jwk.y))), privateKey: jwk.d };
}

function setVapidDetails(subject, publicKey, privateKey) {
  vapid = { subject, publicKey, privateKey, signKey: null };
}

async function vapidAuthorization(endpoint) {
  if (!vapid) throw new Error('VAPID não configurado');
  if (!vapid.signKey) {
    const pub = b64uDecode(vapid.publicKey); // 0x04 || x(32) || y(32)
    vapid.signKey = await subtle().importKey('jwk', {
      kty: 'EC', crv: 'P-256', x: b64uEncode(pub.slice(1, 33)), y: b64uEncode(pub.slice(33, 65)), d: vapid.privateKey,
    }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  }
  const header = b64uEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64uEncode(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: vapid.subject,
  })));
  // WebCrypto já devolve a assinatura ECDSA como r||s (64 bytes), o formato que o JWS ES256 exige.
  const sig = new Uint8Array(await subtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, vapid.signKey, enc.encode(`${header}.${claims}`)));
  return `vapid t=${header}.${claims}.${b64uEncode(sig)}, k=${vapid.publicKey}`;
}

async function hkdf(ikm, salt, info, bytes) {
  const key = await subtle().importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

/** Criptografa o payload para a inscrição do navegador (RFC 8291, um único registro aes128gcm). */
async function encrypt(subscription, payload) {
  const uaPublic = b64uDecode(subscription.keys.p256dh);
  const authSecret = b64uDecode(subscription.keys.auth);
  const eph = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await subtle().exportKey('raw', eph.publicKey));
  const uaKey = await subtle().importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));

  const ikm = await hkdf(ecdh, authSecret, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);

  const data = typeof payload === 'string' ? enc.encode(payload) : payload;
  if (data.length > 3993) throw new Error('payload grande demais para uma notificação push');
  const aes = await subtle().importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(data, Uint8Array.of(2))));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return concat(salt, rs, Uint8Array.of(asPublic.length), asPublic, cipher);
}

async function sendNotification(subscription, payload, options = {}) {
  const headers = {
    Authorization: await vapidAuthorization(subscription.endpoint),
    TTL: String(options.TTL ?? 60),
    Urgency: options.urgency || 'normal',
  };
  if (options.topic) headers.Topic = options.topic;
  let body;
  if (payload != null && payload !== '') {
    body = await encrypt(subscription, payload);
    headers['Content-Encoding'] = 'aes128gcm';
    headers['Content-Type'] = 'application/octet-stream';
  }
  const res = await fetch(subscription.endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(8000) });
  const text = await res.text();
  if (res.status < 200 || res.status > 299) {
    const err = new Error(`Push service respondeu ${res.status}`);
    err.statusCode = res.status;
    err.body = text;
    throw err;
  }
  return { statusCode: res.status, body: text };
}

export { generateVAPIDKeys, setVapidDetails, sendNotification };
export default { generateVAPIDKeys, setVapidDetails, sendNotification };
