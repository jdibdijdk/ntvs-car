import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Sobe uma instância isolada do servidor (banco temporário) e devolve utilitários de requisição. */
export async function startServer({ settings = {}, port = 3200 + Math.floor(Math.random() * 600) } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ntvs-test-'));
  const dbPath = join(dir, 'test.db');
  if (Object.keys(settings).length) {
    // Pré-popula ajustes (permite tempos curtos que a API de admin não aceitaria).
    const pre = new DatabaseSync(dbPath);
    pre.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    for (const [k, v] of Object.entries(settings)) pre.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(k, JSON.stringify(v));
    pre.close();
  }
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    env: { ...process.env, PORT: String(port), DB_PATH: dbPath, DATA_DIR: dir, ADMIN_LOGIN: 'admin', ADMIN_PASSWORD: 'admin-pass-123', NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  for (let i = 0; i < 100 && !out.includes('rodando'); i++) await sleep(100);
  if (!out.includes('rodando')) throw new Error('servidor não iniciou');
  const base = `http://127.0.0.1:${port}`;

  function client() {
    let cookie = '';
    const call = async (method, path, body) => {
      const res = await fetch(base + path, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ntvs', ...(cookie ? { Cookie: cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.getSetCookie?.() || [];
      for (const c of set) { const kv = c.split(';')[0]; cookie = kv.endsWith('=') ? '' : kv; }
      const ct = res.headers.get('content-type') || '';
      const data = ct.includes('json') ? await res.json() : await res.text();
      return { status: res.status, data };
    };
    return {
      get: (p) => call('GET', p), post: (p, b = {}) => call('POST', p, b), put: (p, b = {}) => call('PUT', p, b), patch: (p, b = {}) => call('PATCH', p, b),
      login: async (login, password) => { const r = await call('POST', '/api/auth/login', { login, password }); if (r.status !== 200) throw new Error('login falhou ' + JSON.stringify(r)); return r.data; },
      raw: (path, init = {}) => fetch(base + path, { ...init, headers: { ...(init.headers || {}), ...(cookie ? { Cookie: cookie } : {}) } }),
    };
  }

  async function stop() {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), sleep(4000)]);
    rmSync(dir, { recursive: true, force: true });
  }
  return { base, client, stop, port };
}

/** Cria usuário via admin e devolve um cliente já logado (troca a senha provisória). */
export async function makeUser(admin, srv, spec) {
  const r = await admin.post('/api/admin/users', spec);
  if (r.status !== 201) throw new Error('criar usuário falhou: ' + JSON.stringify(r));
  const c = srv.client();
  await c.login(spec.login, r.data.temp_password);
  const ch = await c.post('/api/me/password', { current: r.data.temp_password, next: 'senha-nova-123' });
  if (ch.status !== 200) throw new Error('troca de senha falhou');
  await c.login(spec.login, 'senha-nova-123');
  return { c, id: r.data.user.id };
}
