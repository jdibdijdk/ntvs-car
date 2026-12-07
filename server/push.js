import webpush from 'web-push';
import { db, getRaw, setRaw } from './db.js';
import { config } from './config.js';

let vapid;
export function initPush() {
  let pub = process.env.VAPID_PUBLIC_KEY || getRaw('vapid_public');
  let priv = process.env.VAPID_PRIVATE_KEY || getRaw('vapid_private');
  if (!pub || !priv) {
    const keys = webpush.generateVAPIDKeys();
    pub = keys.publicKey;
    priv = keys.privateKey;
    setRaw('vapid_public', pub);
    setRaw('vapid_private', priv);
  }
  webpush.setVapidDetails(config.vapidSubject, pub, priv);
  vapid = pub;
  return pub;
}
export const vapidPublicKey = () => vapid;

export function saveSubscription(userId, sub, userAgent = '') {
  db.prepare(`INSERT INTO push_subscriptions(endpoint,user_id,p256dh,auth,user_agent,created_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, p256dh=excluded.p256dh, auth=excluded.auth, user_agent=excluded.user_agent`)
    .run(sub.endpoint, userId, sub.keys.p256dh, sub.keys.auth, String(userAgent).slice(0, 200), Date.now());
}
export function removeSubscription(userId, endpoint) {
  db.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?').run(endpoint, userId);
}
export const hasSubscription = (userId) => !!db.prepare('SELECT 1 FROM push_subscriptions WHERE user_id=? LIMIT 1').get(userId);

/**
 * Envia uma notificação push a todos os dispositivos do usuário. Nunca lança: push é "melhor esforço"
 * (o tempo real dentro do app continua via SSE).
 * payload: { title, body, tag, url, urgent, ttl }
 */
export async function pushTo(userId, payload) {
  const subs = db.prepare('SELECT * FROM push_subscriptions WHERE user_id=?').all(userId);
  if (!subs.length) return 0;
  const body = JSON.stringify({ url: '/', ...payload });
  let sent = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, {
        TTL: payload.ttl ?? 120,
        urgency: payload.urgent ? 'high' : 'normal',
        topic: payload.tag ? String(payload.tag).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined : undefined,
      });
      sent++;
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(s.endpoint);
      } else if (!config.isProd) {
        console.warn('[push] falha:', err.statusCode || err.code || err.message);
      }
    }
  }));
  return sent;
}
