// NTVS Car no Cloudflare.
//
//   Navegador ──► Worker (este arquivo) ──► arquivos do app (Static Assets: HTML, JS, CSS, fontes, ícones…)
//                          └─ /api/* ───► Durable Object "NtvsHub" (Express + SQLite + tempo real + despacho)
//
// O app foi escrito para UM processo com banco síncrono (as transições de corrida são atômicas). Um único
// Durable Object com SQLite reproduz exatamente isso na borda da Cloudflare, sem servidor para manter.
import { DurableObject } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import { applyEnv, config } from '../server/config.js';
import { initDb, getSettings, useBackend } from '../server/db.js';
import { createDoBackend } from './do-sqlite.js';
import { ensureBootstrapAdmin } from '../server/auth.js';
import { initPush } from '../server/push.js';
import { hasSweepWork, sweep } from '../server/rides.js';
import { createApp } from '../server/app.js';

const PORT = 8080;
const SWEEP_EVERY_MS = 2000;

// O Express é criado UMA vez por isolate. O Durable Object pode ser recriado (ocioso → despejado → novo
// construtor) dentro do mesmo isolate; abrir a porta de novo falharia com EADDRINUSE e a API responderia 500.
// O app usa o `db` do módulo, que o construtor aponta para o armazenamento da instância atual (useBackend).
let handler = null;
function expressHandler() {
  if (!handler) {
    createApp().listen(PORT);
    handler = httpServerHandler({ port: PORT });
  }
  return handler;
}

export class NtvsHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Só variáveis de texto/segredos interessam à configuração (bindings são objetos).
    applyEnv(Object.fromEntries(Object.entries(env).filter(([, v]) => typeof v === 'string')));
    useBackend(createDoBackend(ctx.storage));
    ctx.blockConcurrencyWhile(async () => {
      initDb();
      await initPush();
      const boot = await ensureBootstrapAdmin();
      if (boot?.password) {
        // Sem ADMIN_PASSWORD definido: a senha provisória aparece nos logs (wrangler tail / painel → Logs).
        console.log(`Primeiro acesso — administrador criado. usuário: ${boot.login} · senha provisória: ${boot.password}`);
      }
      getSettings();
    });
    expressHandler();
    console.log('[hub] iniciado');
  }

  async fetch(request) {
    const res = await expressHandler().fetch(request);
    await this.scheduleSweep();
    return res;
  }

  /** Substitui o setInterval do servidor Node: expira ofertas vencidas e chama o próximo motorista. */
  async alarm() {
    try { sweep(); } catch (e) { console.error('[sweep]', e); }
    await this.scheduleSweep();
  }

  async scheduleSweep() {
    if (!hasSweepWork()) return;
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + SWEEP_EVERY_MS);
  }
}

export default {
  async fetch(request, env) {
    // Só /api/* e /healthz chegam aqui (wrangler.jsonc → assets.run_worker_first); o resto é servido como arquivo.
    const headers = new Headers(request.headers);
    // O IP real vem da Cloudflare. Sempre sobrescreve (ou remove) o cabeçalho para ninguém forjar o próprio IP.
    const ip = request.headers.get('cf-connecting-ip');
    if (ip) headers.set('x-forwarded-for', ip); else headers.delete('x-forwarded-for');
    const stub = env.HUB.get(env.HUB.idFromName('principal'));
    return stub.fetch(new Request(request, { headers }));
  },
};
