// Hub de Server-Sent Events: um canal por usuário, com várias abas/dispositivos possíveis.
import { db } from './db.js';

const channels = new Map(); // userId -> Set<res>

export function connect(req, res, userId) {
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  let set = channels.get(userId);
  if (!set) channels.set(userId, (set = new Set()));
  set.add(res);
  const beat = setInterval(() => res.write(': ♥\n\n'), 20_000);
  const cleanup = () => {
    clearInterval(beat);
    set.delete(res);
    if (!set.size) channels.delete(userId);
  };
  req.on('close', cleanup);
  res.on('error', cleanup);
  send(res, 'hello', { at: Date.now() });
}

function send(res, type, data) {
  res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function emit(userId, type, data) {
  const set = channels.get(userId);
  if (!set) return false;
  for (const res of set) send(res, type, data);
  return true;
}

export function emitRole(role, type, data) {
  for (const row of db.prepare('SELECT id FROM users WHERE role=? AND active=1').all(role)) emit(row.id, type, data);
}

export const isOnline = (userId) => channels.has(userId);
export function closeAll() {
  for (const set of channels.values()) for (const res of set) res.end();
  channels.clear();
}
