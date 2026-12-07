import { test } from 'node:test';
import assert from 'node:assert/strict';
import { device, resetEmulators, ownerWrite } from './harness.mjs';

test('instalação do 1º admin, criação de usuários e login', async () => {
  await resetEmulators();
  await ownerWrite('config/setup', { code: 'CODIGO-SECRETO-1' });
  const a = device('admin');
  assert.deepEqual(await a.get('/setup/status'), { needed: true });
  await assert.rejects(() => a.post('/setup', { code: 'errado', login: 'admin', name: 'Admin Geral', password: 'senha-forte-1' }), (e) => e.code === 'invalid_code');
  const out = await a.post('/setup', { code: 'CODIGO-SECRETO-1', login: 'admin', name: 'Admin Geral', password: 'senha-forte-1' });
  assert.equal(out.user.role, 'admin');
  assert.equal(out.user.id, 1);
  assert.deepEqual(await a.get('/setup/status'), { needed: false });
  const b = device('admin2');
  await assert.rejects(() => b.post('/setup', { code: 'CODIGO-SECRETO-1', login: 'outro', name: 'Outro Admin', password: 'senha-forte-1' }), (e) => e.code === 'already_setup');

  const created = await a.post('/admin/users', { login: 'ana', name: 'Ana Enfermeira', role: 'nurse', phone: '91999990000' });
  assert.equal(created.user.id, 2);
  assert.ok(created.temp_password.length >= 8);
  const n = device('nurse');
  const l = await n.post('/auth/login', { login: 'ana', password: created.temp_password });
  assert.equal(l.user.must_change_password, true);
  await n.post('/me/password', { current: created.temp_password, next: 'nova-senha-12' });
  const me = await n.get('/me');
  assert.equal(me.user.must_change_password, false);
  await assert.rejects(() => n.get('/admin/users'), (e) => e.status === 403);
  await Promise.all([a, b, n].map((d) => d.close()));
});
