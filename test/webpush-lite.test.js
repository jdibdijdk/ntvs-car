// Confere a implementação de Web Push do Cloudflare (WebCrypto) contra a referência: o corpo precisa
// ser decifrável com "http_ece" (a lib usada pelo pacote web-push) e o JWT VAPID precisa ter assinatura válida.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createPublicKey, createVerify, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { generateVAPIDKeys, sendNotification, setVapidDetails } from '../cloudflare/web-push-lite.js';

const require = createRequire(import.meta.url);
const ece = require('http_ece');
const b64u = (buf) => Buffer.from(buf).toString('base64url');

test('web push (WebCrypto): corpo decifra com http_ece, VAPID assinado, cabeçalhos corretos e 410 vira erro com statusCode', async () => {
  const vapid = await generateVAPIDKeys();
  assert.equal(Buffer.from(vapid.publicKey, 'base64url').length, 65);
  assert.equal(Buffer.from(vapid.privateKey, 'base64url').length, 32);
  setVapidDetails('mailto:teste@example.invalid', vapid.publicKey, vapid.privateKey);

  // "navegador": par de chaves e segredo de autenticação da inscrição
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const authSecret = randomBytes(16);

  let received;
  let status = 201;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { received = { headers: req.headers, url: req.url, body: Buffer.concat(chunks) }; res.statusCode = status; res.end(); });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const endpoint = `http://127.0.0.1:${server.address().port}/push/abc123`;
  const subscription = { endpoint, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(authSecret) } };

  try {
    const message = JSON.stringify({ title: 'Nova corrida', body: 'Embarque a 1,2 km · ação ✓', url: '/' });
    const out = await sendNotification(subscription, message, { TTL: 90, urgency: 'high', topic: 'ride-7' });
    assert.equal(out.statusCode, 201);

    // cabeçalhos
    const h = received.headers;
    assert.equal(h['content-encoding'], 'aes128gcm');
    assert.equal(h.ttl, '90');
    assert.equal(h.urgency, 'high');
    assert.equal(h.topic, 'ride-7');

    // corpo: decifra com a referência
    const plain = ece.decrypt(received.body, { version: 'aes128gcm', privateKey: ua, authSecret: b64u(authSecret) });
    assert.equal(plain.toString('utf8'), message);

    // VAPID: "vapid t=<jwt>, k=<chave pública>"
    const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(h.authorization);
    assert.ok(m, 'cabeçalho Authorization no formato vapid');
    assert.equal(m[4], vapid.publicKey);
    const claims = JSON.parse(Buffer.from(m[2], 'base64url').toString());
    assert.equal(claims.aud, new URL(endpoint).origin);
    assert.equal(claims.sub, 'mailto:teste@example.invalid');
    assert.ok(claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 24 * 3600);
    const pub = Buffer.from(vapid.publicKey, 'base64url');
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: 'jwk' });
    const ok = createVerify('SHA256').update(`${m[1]}.${m[2]}`).verify({ key, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3], 'base64url'));
    assert.ok(ok, 'assinatura ES256 do JWT confere');

    // inscrição expirada: o push.js remove a inscrição quando statusCode é 404/410
    status = 410;
    await assert.rejects(() => sendNotification(subscription, message), (e) => e.statusCode === 410);
  } finally {
    server.close();
  }
});
