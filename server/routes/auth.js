import { Router } from 'express';
import { db, getSettings } from '../db.js';
import { config } from '../config.js';
import {
  burnPassword, clearSessionCookie, createSession, destroySession, destroyUserSessions, hashPassword,
  publicUser, requireAuth, setSessionCookie, verifyPassword,
} from '../auth.js';
import { HttpError, cleanText, rateLimiter } from '../util.js';
import * as hub from '../events.js';
import { saveSubscription, removeSubscription, pushTo, vapidPublicKey } from '../push.js';
import { driverSnapshot } from '../rides.js';

export const router = Router();

const loginLimiter = rateLimiter({ windowMs: 15 * 60_000, max: 20, key: (req) => `${req.ip}|${String(req.body?.login || '').toLowerCase()}` });

export function publicConfig() {
  const s = getSettings();
  const ntvsOk = s.ntvs_lat != null && s.ntvs_lng != null;
  return {
    tileUrl: config.tileUrl,
    tileAttribution: config.tileAttribution,
    vapidPublicKey: vapidPublicKey(),
    ntvs: { name: s.ntvs_name, short: s.ntvs_short, address: s.ntvs_address, lat: s.ntvs_lat, lng: s.ntvs_lng, configured: ntvsOk },
    offer_timeout_sec: s.offer_timeout_sec,
    arrival_radius_m: s.arrival_radius_m,
    search_timeout_sec: s.search_timeout_sec,
  };
}

router.post('/auth/login', loginLimiter, async (req, res) => {
  const login = cleanText(req.body?.login, 80).toLowerCase();
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const user = login && db.prepare('SELECT * FROM users WHERE login=?').get(login);
  const ok = user && user.active && (await verifyPassword(password, user.password_hash));
  if (!user) await burnPassword(password);
  if (!ok) throw new HttpError(401, 'invalid_credentials', 'Usuário ou senha incorretos.');
  db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(Date.now(), user.id);
  setSessionCookie(res, createSession(user.id, req.headers['user-agent']));
  res.json({ user: publicUser(user), config: publicConfig() });
});

router.post('/auth/logout', (req, res) => {
  if (req.user && req.user.role === 'driver') {
    // Sair do app encerra a disponibilidade: evita ofertas para quem não está mais usando.
    db.prepare('UPDATE driver_state SET available=0, updated_at=? WHERE user_id=?').run(Date.now(), req.user.id);
  }
  destroySession(req.sessionToken);
  clearSessionCookie(res);
  res.json({ ok: true });
});

router.get('/me', requireAuth({ allowPasswordChange: true }), (req, res) => {
  const out = { user: publicUser(req.user), config: publicConfig() };
  if (req.user.role === 'driver' && !req.user.must_change_password) out.driver = driverSnapshot(req.user.id);
  res.json(out);
});

router.post('/me/password', requireAuth({ allowPasswordChange: true }), async (req, res) => {
  const current = typeof req.body?.current === 'string' ? req.body.current : '';
  const next = typeof req.body?.next === 'string' ? req.body.next : '';
  if (!(await verifyPassword(current, req.user.password_hash))) throw new HttpError(400, 'wrong_password', 'A senha atual está incorreta.');
  if (next.length < 8) throw new HttpError(400, 'weak_password', 'A nova senha precisa ter ao menos 8 caracteres.');
  if (next === current) throw new HttpError(400, 'same_password', 'Escolha uma senha diferente da atual.');
  db.prepare('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?').run(await hashPassword(next), req.user.id);
  destroyUserSessions(req.user.id, req.sessionToken);
  res.json({ ok: true });
});

router.post('/me/profile', requireAuth(), (req, res) => {
  const phone = cleanText(req.body?.phone, 30);
  db.prepare('UPDATE users SET phone=? WHERE id=?').run(phone, req.user.id);
  res.json({ ok: true, phone });
});

/* ── Push ── */
router.post('/push/subscribe', requireAuth(), (req, res) => {
  const sub = req.body?.subscription;
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth || String(sub.endpoint).length > 1000) {
    throw new HttpError(400, 'invalid_subscription', 'Inscrição de notificação inválida.');
  }
  saveSubscription(req.user.id, sub, req.headers['user-agent']);
  res.json({ ok: true });
});
router.post('/push/unsubscribe', requireAuth(), (req, res) => {
  if (req.body?.endpoint) removeSubscription(req.user.id, String(req.body.endpoint));
  res.json({ ok: true });
});
router.post('/push/test', requireAuth(), async (req, res) => {
  const sent = await pushTo(req.user.id, { title: 'Notificações ativas', body: 'Tudo certo! Você receberá avisos do NTVS Car aqui.', tag: 'test', kind: 'test' });
  if (!sent) throw new HttpError(409, 'no_subscription', 'Este aparelho ainda não está inscrito para receber notificações.');
  res.json({ ok: true, sent });
});

/* ── Tempo real ── */
router.get('/events', requireAuth(), (req, res) => hub.connect(req, res, req.user.id));
