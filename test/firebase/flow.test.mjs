// Fluxo completo contra os emuladores (Auth + Firestore) com as regras REAIS de firestore.rules:
// despacho sequencial, expiração por relógio do servidor, aceite, início, conclusão só no destino, "sem motorista".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { device, resetEmulators, ownerWrite, sleep, waitFor } from './harness.mjs';

const ORIGIN = { lat: -1.45, lng: -48.48, address: 'Posto de Saúde Central' };
const DEST = { lat: -1.4558, lng: -48.4902, address: 'NTVS, Av. Exemplo, 100' };
const D = {};   // dispositivos

async function newUser(admin, spec) {
  const r = await admin.post('/admin/users', spec);
  const d = device(spec.login).listen === undefined ? null : device(spec.login);
  await d.post('/auth/login', { login: spec.login, password: r.temp_password });
  await d.post('/me/password', { current: r.temp_password, next: 'senha-segura-1' });
  await d.post('/auth/logout');
  await d.post('/auth/login', { login: spec.login, password: 'senha-segura-1' });
  d.user = r.user;
  return d;
}
const at = (lat, lng) => ({ lat, lng, accuracy: 10 });

before(async () => {
  await resetEmulators();
  await ownerWrite('config/setup', { code: 'CODIGO-SECRETO-1' });
  D.admin = device('admin');
  await D.admin.post('/setup', { code: 'CODIGO-SECRETO-1', login: 'admin', name: 'Admin Geral', password: 'senha-forte-1' });
  await D.admin.put('/admin/settings', { offer_timeout_sec: 10, search_timeout_sec: 30, ntvs_lat: DEST.lat, ntvs_lng: DEST.lng, ntvs_address: 'Av. Exemplo, 100' });
  D.nurse = await newUser(D.admin, { login: 'ana', name: 'Ana Enfermeira', role: 'nurse', phone: '91999990000' });
  D.d1 = await newUser(D.admin, { login: 'mot1', name: 'Motorista Perto', role: 'driver', vehicle_model: 'Mobi', vehicle_plate: 'AAA1A11', phone: '91911110000' });
  D.d2 = await newUser(D.admin, { login: 'mot2', name: 'Motorista Médio', role: 'driver', vehicle_model: 'Onix', vehicle_plate: 'BBB2B22' });
  D.d3 = await newUser(D.admin, { login: 'mot3', name: 'Motorista Longe', role: 'driver', vehicle_model: 'Argo', vehicle_plate: 'CCC3C33' });
  for (const k of ['admin', 'nurse', 'd1', 'd2', 'd3']) D[k].listen();
});
after(async () => { await Promise.all(Object.values(D).map((d) => d.close())); });

test('despacho sequencial: recusa → expira sozinho → aceite → início → só conclui no destino', async () => {
  await D.d1.put('/driver/availability', { available: true, location: at(ORIGIN.lat - 0.001, ORIGIN.lng) });
  await D.d2.put('/driver/availability', { available: true, location: at(ORIGIN.lat - 0.01, ORIGIN.lng) });
  await D.d3.put('/driver/availability', { available: true, location: at(ORIGIN.lat - 0.02, ORIGIN.lng) });

  const made = await D.nurse.post('/rides', { origin: ORIGIN, destination: DEST, note: 'Levar caixa de vacinas' });
  assert.equal(made.ride.status, 'searching');
  assert.equal(made.ride.destination.is_ntvs, true);
  const rideId = made.ride.id;
  assert.equal(rideId, 1);
  await assert.rejects(() => D.nurse.post('/rides', { origin: ORIGIN, destination: DEST }), (e) => e.code === 'ride_in_progress');

  // 1) a oferta vai ao motorista mais próximo — e só a ele
  const o1 = await D.d1.waitEvent((e) => e.type === 'offer', 15000, 'oferta ao motorista 1');
  assert.equal(o1.data.offer.ride_id, rideId);
  assert.ok(o1.data.offer.pickup_distance_m < 200, 'distância até o embarque');
  assert.ok(o1.data.offer.expires_in_ms > 5000 && o1.data.offer.expires_in_ms <= 10000);
  assert.equal(o1.data.offer.nurse_name, 'Ana Enfermeira');
  assert.equal(D.d2.of('offer').length + D.d3.of('offer').length, 0);
  const snap1 = await D.d1.get('/driver/state');
  assert.equal(snap1.offer.id, o1.data.offer.id);

  // 2) recusa → passa ao próximo
  await D.d1.post(`/offers/${o1.data.offer.id}/decline`);
  const o2 = await D.d2.waitEvent((e) => e.type === 'offer', 15000, 'oferta ao motorista 2');
  assert.equal(D.d3.of('offer').length, 0);
  assert.equal((await D.d1.get('/driver/state')).offer, null);

  // 3) sem resposta: a oferta vence sozinha (relógio do servidor) e passa ao terceiro
  const closed = await D.d2.waitEvent((e) => e.type === 'offer_closed' && e.data.offer_id === o2.data.offer.id, 25000, 'oferta do motorista 2 vencer');
  assert.equal(closed.data.reason, 'expired');
  const o3 = await D.d3.waitEvent((e) => e.type === 'offer', 15000, 'oferta ao motorista 3');

  // 4) aceite
  const acc = await D.d3.post(`/offers/${o3.data.offer.id}/accept`);
  assert.equal(acc.ride.status, 'accepted');
  assert.equal(acc.ride.driver.name, 'Motorista Longe');
  assert.equal(acc.ride.nurse.phone, '91999990000', 'o motorista vê o telefone da enfermagem depois de aceitar');
  const accepted = await D.nurse.waitEvent((e) => e.type === 'ride' && e.data.ride.status === 'accepted', 10000, 'enfermagem ver "aceita"');
  assert.equal(accepted.data.ride.driver.vehicle_plate, 'CCC3C33');
  assert.ok(accepted.data.ride.driver.phone !== undefined);
  assert.equal((await D.d3.get('/driver/state')).ride.id, rideId);
  await assert.rejects(() => D.d1.post(`/offers/${o1.data.offer.id}/accept`), (e) => e.status === 410 || e.status === 404);

  // 5) posição do motorista chega à enfermagem
  await D.d3.post('/driver/location', { ...at(ORIGIN.lat, ORIGIN.lng), heading: 90 });
  const loc = await D.nurse.waitEvent((e) => e.type === 'driver_location' && Math.abs(e.data.lat - ORIGIN.lat) < 1e-6, 10000, 'posição do motorista');
  assert.equal(loc.data.ride_id, rideId);

  // 6) início e conclusão só no destino
  assert.equal((await D.d3.post(`/driver/rides/${rideId}/start`)).ride.status, 'in_progress');
  await D.nurse.waitEvent((e) => e.type === 'ride' && e.data.ride.status === 'in_progress', 10000, 'corrida iniciada');
  await assert.rejects(() => D.nurse.post(`/rides/${rideId}/cancel`), (e) => e.code === 'invalid_state');
  await assert.rejects(() => D.d3.post(`/driver/rides/${rideId}/complete`), (e) => e.code === 'not_at_destination');
  await D.d3.post('/driver/location', at((ORIGIN.lat + DEST.lat) / 2, (ORIGIN.lng + DEST.lng) / 2));
  await D.d3.post('/driver/location', at(DEST.lat, DEST.lng));
  const done = await D.d3.post(`/driver/rides/${rideId}/complete`);
  assert.equal(done.ride.status, 'completed');
  assert.ok(done.ride.distance_m > 500, `distância registrada (${done.ride.distance_m} m)`);
  await D.nurse.waitEvent((e) => e.type === 'ride' && e.data.ride.status === 'completed', 10000, 'corrida concluída');

  // 7) estado final: enfermagem livre, histórico, painel da administração
  assert.equal((await D.nurse.get('/rides/active')).ride, null);
  const hist = await D.nurse.get('/rides?limit=10');
  assert.equal(hist.rides.length, 1);
  assert.equal(hist.rides[0].status, 'completed');
  assert.equal((await D.d3.get('/rides?limit=10')).rides.length, 1);
  assert.equal((await D.d1.get('/rides?limit=10')).rides.length, 0);
  const list = await D.admin.get('/admin/rides?limit=10');
  assert.equal(list.total, 1);
  assert.equal(list.rides[0].driver_name, 'Motorista Longe');
  assert.equal(list.rides[0].response_s >= 0, true);
  const detail = await D.admin.get(`/admin/rides/${rideId}`);
  assert.equal(detail.offers.length, 3);
  assert.deepEqual(detail.offers.map((o) => o.status), ['declined', 'expired', 'accepted']);
  assert.ok(detail.points.length >= 3, 'rastro de GPS');
  const stats = await D.admin.get(`/admin/stats?from=${Date.now() - 86400000}&to=${Date.now() + 86400000}&tz=-180`);
  assert.equal(stats.total, 1);
  assert.equal(stats.by_status.completed, 1);
  assert.equal(stats.acceptance_rate, 1 / 3);
  assert.equal(stats.drivers[0].name, 'Motorista Longe');
  const csv = await D.admin.b.download('/admin/rides.csv');
  assert.match(await csv.blob.text(), /Motorista Longe/);
  const live = await D.admin.get('/admin/live');
  assert.equal(live.drivers.length, 3);
  assert.equal(live.rides.length, 0);
  const users = await D.admin.get('/admin/users');
  assert.equal(users.users.find((u) => u.login === 'ana').rides_count, 1);
});

test('ninguém aceita → "sem motorista" → tentar de novo → cancelar libera tudo', async () => {
  // d3 está disponível; d1 e d2 também
  const made = await D.nurse.post('/rides', { origin: ORIGIN, destination: DEST });
  const rideId = made.ride.id;
  for (const k of ['d1', 'd2', 'd3']) {
    const offer = await D[k].waitEvent((e) => e.type === 'offer' && e.data.offer.ride_id === rideId, 25000, `oferta a ${k}`);
    await D[k].post(`/offers/${offer.data.offer.id}/decline`);
  }
  const nd = await D.nurse.waitEvent((e) => e.type === 'ride' && e.data.ride.id === rideId && e.data.ride.status === 'no_driver', 45000, 'sem motorista');
  assert.equal(nd.data.ride.attempts, 3);
  assert.equal((await D.nurse.get('/rides/active')).ride, null);

  const again = await D.nurse.post(`/rides/${rideId}/retry`);
  assert.equal(again.ride.status, 'searching');
  assert.equal(again.ride.round, 2);
  const first = await D.d1.waitEvent((e) => e.type === 'offer' && e.data.offer.ride_id === rideId && e.at > nd.at, 20000, 'oferta na 2ª rodada');
  // cancelar com oferta pendente: fecha a oferta e libera o motorista
  await D.nurse.post(`/rides/${rideId}/cancel`);
  const cl = await D.d1.waitEvent((e) => e.type === 'offer_closed' && e.data.offer_id === first.data.offer.id, 10000, 'oferta cancelada');
  assert.equal(cl.data.reason, 'cancelled');
  assert.equal((await D.nurse.get('/rides/active')).ride, null);
  assert.equal((await D.d1.get('/driver/state')).offer, null);
  // o motorista foi liberado: aparece de novo na fila de uma nova corrida
  const third = await D.nurse.post('/rides', { origin: ORIGIN, destination: DEST });
  await D.d1.waitEvent((e) => e.type === 'offer' && e.data.offer.ride_id === third.ride.id, 20000, 'oferta liberada de novo');
  await D.nurse.post(`/rides/${third.ride.id}/cancel`);
});

test('motorista desiste depois de aceitar: a corrida volta para a fila e segue para o próximo', async () => {
  await waitFor(async () => (await D.d1.get('/driver/state')).offer === null, 5000, 'd1 sem oferta');
  const made = await D.nurse.post('/rides', { origin: ORIGIN, destination: DEST });
  const rideId = made.ride.id;
  const o1 = await D.d1.waitEvent((e) => e.type === 'offer' && e.data.offer.ride_id === rideId, 20000, 'oferta a d1');
  await D.d1.post(`/offers/${o1.data.offer.id}/accept`);
  await D.d1.post(`/driver/rides/${rideId}/release`);
  const back = await D.nurse.waitEvent((e) => e.type === 'ride' && e.data.ride.id === rideId && e.data.ride.status === 'searching' && e.data.ride.driver === null, 10000, 'volta à fila');
  assert.ok(back);
  // d1 já foi oferecido nesta rodada → a oferta vai a d2
  const o2 = await D.d2.waitEvent((e) => e.type === 'offer' && e.data.offer.ride_id === rideId, 20000, 'oferta a d2');
  const acc = await D.d2.post(`/offers/${o2.data.offer.id}/accept`);
  assert.equal(acc.ride.driver.name, 'Motorista Médio');
  // administração conclui manualmente uma corrida em andamento
  await D.d2.post(`/driver/rides/${rideId}/start`);
  const adm = await D.admin.post(`/admin/rides/${rideId}/complete`);
  assert.equal(adm.ride.status, 'completed');
  assert.equal(adm.ride.completed_by, 'admin');
  assert.equal((await D.d2.get('/driver/state')).ride, null);
  assert.equal((await D.nurse.get('/rides/active')).ride, null);
});

test('administração: desativar, redefinir senha e trocar de senha', async () => {
  const u = (await D.admin.get('/admin/users?role=driver')).users.find((x) => x.login === 'mot3');
  await assert.rejects(() => D.admin.patch('/admin/users/1', { active: false }), (e) => e.code === 'self_deactivate');
  const off = await D.admin.patch(`/admin/users/${u.id}`, { active: false });
  assert.equal(off.user.active, false);
  // sessão do desativado deixa de funcionar
  await assert.rejects(() => D.d3.get('/driver/state'), (e) => e.status === 401);
  const fresh = device('mot3-novo');
  await assert.rejects(() => fresh.post('/auth/login', { login: 'mot3', password: 'senha-segura-1' }), (e) => e.status === 401);
  await D.admin.patch(`/admin/users/${u.id}`, { active: true });
  await fresh.post('/auth/login', { login: 'mot3', password: 'senha-segura-1' });
  // redefinir: senha antiga deixa de valer; a provisória força a troca
  const rp = await D.admin.post(`/admin/users/${u.id}/reset-password`);
  const f2 = device('mot3-reset');
  await assert.rejects(() => f2.post('/auth/login', { login: 'mot3', password: 'senha-segura-1' }), (e) => e.status === 401);
  const lg = await f2.post('/auth/login', { login: 'mot3', password: rp.temp_password });
  assert.equal(lg.user.must_change_password, true);
  await assert.rejects(() => f2.post('/me/password', { current: 'errada', next: 'outra-senha-9' }), (e) => e.code === 'wrong_password');
  await assert.rejects(() => f2.post('/me/password', { current: rp.temp_password, next: 'curta' }), (e) => e.code === 'weak_password');
  await f2.post('/me/password', { current: rp.temp_password, next: 'outra-senha-9' });
  await assert.rejects(() => D.admin.post(`/admin/users/${u.id}/reset-password`).then(() => D.admin.post('/admin/users/1/reset-password')), (e) => e.code === 'self_reset');
  await fresh.close(); await f2.close();
});
