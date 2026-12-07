import { randomBytes, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { db } from './db.js';
import { config } from './config.js';
import { HttpError } from './util.js';

const scryptAsync = promisify(scrypt);
const COOKIE = 'ntvs_sid';
const N = 16384;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 64, { N });
  return `scrypt$${N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [alg, n, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scryptAsync(password, Buffer.from(salt, 'base64'), expected.length, { N: Number(n) });
  return timingSafeEqual(key, expected);
}

let dummyHash;
/** Executa um hash falso para igualar o tempo de resposta quando o usuário não existe. */
export async function burnPassword(password) {
  dummyHash ||= await hashPassword('dummy-password');
  await verifyPassword(password, dummyHash);
}

const sha = (s) => createHash('sha256').update(s).digest('hex');

export function generateTempPassword() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(10);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function createSession(userId, userAgent = '') {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare('INSERT INTO sessions(token_hash,user_id,created_at,expires_at,user_agent) VALUES (?,?,?,?,?)')
    .run(sha(token), userId, now, now + config.sessionDays * 86400_000, String(userAgent).slice(0, 200));
  return token;
}

export function destroySession(token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(token));
}
export function destroyUserSessions(userId, exceptToken) {
  if (exceptToken) db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(userId, sha(exceptToken));
  else db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function setSessionCookie(res, token) {
  const parts = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${config.sessionDays * 86400}`];
  if (config.secureCookies) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}
export function clearSessionCookie(res) {
  res.append('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${config.secureCookies ? '; Secure' : ''}`);
}

export function publicUser(u) {
  return {
    id: u.id, login: u.login, name: u.name, role: u.role, phone: u.phone,
    vehicle_model: u.vehicle_model, vehicle_plate: u.vehicle_plate,
    must_change_password: !!u.must_change_password, active: !!u.active,
    created_at: u.created_at, last_login_at: u.last_login_at,
  };
}

/** Middleware global: lê o cookie de sessão e anexa req.user / req.sessionToken. */
export function loadUser(req, _res, next) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) {
    const row = db.prepare(`SELECT u.*, s.expires_at AS s_exp, s.created_at AS s_created FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`).get(sha(token));
    if (row && row.s_exp > Date.now() && row.active) {
      req.user = row;
      req.sessionToken = token;
      if (Date.now() - row.s_created > 86400_000) { // renova a sessão no máximo uma vez por dia
        db.prepare('UPDATE sessions SET expires_at=?, created_at=? WHERE token_hash=?')
          .run(Date.now() + config.sessionDays * 86400_000, Date.now(), sha(token));
      }
    } else if (row) {
      destroySession(token);
    }
  }
  next();
}

export function requireAuth({ allowPasswordChange = false } = {}) {
  return (req, _res, next) => {
    if (!req.user) return next(new HttpError(401, 'unauthenticated', 'Entre para continuar.'));
    if (req.user.must_change_password && !allowPasswordChange) {
      return next(new HttpError(403, 'must_change_password', 'Defina uma nova senha para continuar.'));
    }
    next();
  };
}

export function requireRole(...roles) {
  return [requireAuth(), (req, _res, next) => {
    if (!roles.includes(req.user.role)) return next(new HttpError(403, 'forbidden', 'Você não tem acesso a este recurso.'));
    next();
  }];
}

/** Defesa de CSRF: cabeçalho customizado + checagem de Origin em requisições que alteram estado. */
export function csrfGuard(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.headers['x-requested-with'] !== 'ntvs') return next(new HttpError(403, 'csrf', 'Requisição não autorizada.'));
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) return next(new HttpError(403, 'csrf', 'Origem não autorizada.'));
    } catch { return next(new HttpError(403, 'csrf', 'Origem inválida.')); }
  }
  next();
}

/** Cria o primeiro administrador quando o banco está vazio. */
export async function ensureBootstrapAdmin() {
  const has = db.prepare("SELECT 1 FROM users WHERE role='admin' LIMIT 1").get();
  if (has) return null;
  const { login, password, name } = config.bootstrapAdmin;
  const generated = !password;
  const pwd = password || generateTempPassword();
  db.prepare('INSERT INTO users(login,name,role,password_hash,must_change_password,active,created_at) VALUES (?,?,?,?,?,1,?)')
    .run(login.toLowerCase(), name, 'admin', await hashPassword(pwd), generated ? 1 : 0, Date.now());
  return { login: login.toLowerCase(), password: generated ? pwd : null };
}
