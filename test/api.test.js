import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { startServer, makeUser, sleep } from './helpers.js';

// Pontos de teste (aprox. 1 km entre si, latitude em graus: 0.009° ≈ 1 km)
const ORIGIN = { lat: -1.4500, lng: -48.4800, address: 'Posto de Saúde Central' };
const DEST = { lat: -1.4400, lng: -48.4800, address: 'Núcleo Técnico de Vigilância em Saúde' };
const near = (km) => ({ lat: ORIGIN.lat - km * 0.009, lng: ORIGIN.lng }); // km ao sul da origem

describe('autenticação e permissões', () => {
  let srv, admin;
  before(async () => { srv = await startServer(); admin = srv.client(); await admin.login('admin', 'admin-pass-123'); });
  after(() => srv.stop());

  test('service worker sai com versão e pré-cache preenchidos e sintaxe válida', async () => {
    const res = await fetch(`${srv.base}/sw.js`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.doesNotMatch(text, /__(BUILD|PRECACHE)__/);
    assert.doesNotThrow(() => new vm.Script(text), 'sw.js precisa ser JavaScript válido');
    assert.match(text, /const BUILD = '[0-9a-f]{10}'/);
    assert.match(text, /"\/css\/app\.css"/);
  });

  test('login inválido retorna 401 sem revelar qual campo errou', async () => {
    const r = await srv.client().post('/api/auth/login', { login: 'admin', password: 'errada' });
    assert.equal(r.status, 401);
    const r2 = await srv.client().post('/api/auth/login', { login: 'naoexiste', password: 'errada' });
    assert.equal(r2.status, 401);
    assert.equal(r.data.message, r2.data.message);
  });

  test('requisições que alteram estado exigem o cabeçalho anti-CSRF', async () => {
    const res = await fetch(`${srv.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 403);
  });

  test('usuário novo é obrigado a trocar a senha antes de usar a API', async () => {
    const r = await admin.post('/api/admin/users', { login: 'ana.enf', name: 'Ana Souza', role: 'nurse', phone: '91999990000' });
    assert.equal(r.status, 201);
    const c = srv.client();
    await c.login('ana.enf', r.data.temp_password);
    assert.equal((await c.get('/api/rides/active')).data.error, 'must_change_password');
    assert.equal((await c.get('/api/me')).status, 200);
    assert.equal((await c.post('/api/me/password', { current: r.data.temp_password, next: 'curta' })).status, 400);
    assert.equal((await c.post('/api/me/password', { current: r.data.temp_password, next: 'nova-senha-1' })).status, 200);
    await c.login('ana.enf', 'nova-senha-1');
    assert.equal((await c.get('/api/rides/active')).status, 200);
  });

  test('enfermagem e motorista não acessam rotas de administração', async () => {
    const { c } = await makeUser(admin, srv, { login: 'joao.mot', name: 'João Lima', role: 'driver', vehicle_model: 'Fiat Mobi', vehicle_plate: 'abc1d23' });
    assert.equal((await c.get('/api/admin/users')).status, 403);
    assert.equal((await c.get('/api/admin/stats')).status, 403);
    assert.equal((await c.post('/api/rides', { origin: ORIGIN, destination: DEST })).status, 403);
    assert.equal((await srv.client().get('/api/admin/users')).status, 401);
  });

  test('admin cadastra usuários, evita login duplicado e protege o último administrador', async () => {
    assert.equal((await admin.post('/api/admin/users', { login: 'ANA.ENF', name: 'Outra Ana', role: 'nurse' })).status, 409);
    assert.equal((await admin.post('/api/admin/users', { login: 'x', name: 'Xis', role: 'nurse' })).status, 400);
    assert.equal((await admin.post('/api/admin/users', { login: 'mot.sem.placa', name: 'Sem Placa', role: 'driver' })).status, 400);
    const adm2 = await admin.post('/api/admin/users', { login: 'admin2', name: 'Segundo Admin', role: 'admin' });
    assert.equal(adm2.status, 201);
    const list = await admin.get('/api/admin/users?role=admin');
    const me = list.data.users.find((u) => u.login === 'admin');
    assert.equal((await admin.patch(`/api/admin/users/${me.id}`, { active: false })).data.error, 'self_deactivate');
  });
});

describe('despacho do motorista mais próximo', () => {
  let srv, admin, nurse, d1, d2, d3;
  before(async () => {
    srv = await startServer({ settings: { offer_timeout_sec: 4, search_timeout_sec: 6, arrival_radius_m: 200 } });
    admin = srv.client();
    await admin.login('admin', 'admin-pass-123');
    nurse = (await makeUser(admin, srv, { login: 'enf1', name: 'Enfermeira Um', role: 'nurse', phone: '91911110000' })).c;
    d1 = (await makeUser(admin, srv, { login: 'mot1', name: 'Motorista Perto', role: 'driver', vehicle_model: 'Gol', vehicle_plate: 'AAA1A11', phone: '91922220001' })).c;
    d2 = (await makeUser(admin, srv, { login: 'mot2', name: 'Motorista Médio', role: 'driver', vehicle_model: 'Onix', vehicle_plate: 'BBB2B22' })).c;
    d3 = (await makeUser(admin, srv, { login: 'mot3', name: 'Motorista Longe', role: 'driver', vehicle_model: 'Uno', vehicle_plate: 'CCC3C33' })).c;
  });
  after(() => srv.stop());

  const online = (c, km) => c.put('/api/driver/availability', { available: true, location: { ...near(km), accuracy: 10 } });

  test('motorista não fica disponível sem enviar a localização', async () => {
    const r = await d1.put('/api/driver/availability', { available: true });
    assert.equal(r.status, 400);
  });

  test('oferta vai ao mais próximo; recusa passa ao seguinte; aceite atribui o motorista', async () => {
    await online(d3, 5); await online(d2, 2); await online(d1, 0.5);
    const created = await nurse.post('/api/rides', { origin: ORIGIN, destination: DEST, est_distance_m: 1200, est_duration_s: 240 });
    assert.equal(created.status, 201);
    const rideId = created.data.ride.id;

    const s1 = (await d1.get('/api/driver/state')).data;
    assert.ok(s1.offer, 'mais próximo recebe a oferta');
    assert.equal((await d2.get('/api/driver/state')).data.offer, null);
    assert.equal((await d3.get('/api/driver/state')).data.offer, null);
    assert.ok(s1.offer.pickup_distance_m > 400 && s1.offer.pickup_distance_m < 650);

    assert.equal((await d1.post(`/api/offers/${s1.offer.id}/decline`)).status, 200);
    const s2 = (await d2.get('/api/driver/state')).data;
    assert.ok(s2.offer, 'segundo mais próximo recebe após recusa');
    assert.equal((await d3.get('/api/driver/state')).data.offer, null);
    // quem recusou não recebe a mesma corrida de novo
    assert.equal((await d1.get('/api/driver/state')).data.offer, null);

    // motorista que não é dono da oferta não consegue aceitar
    assert.equal((await d3.post(`/api/offers/${s2.offer.id}/accept`)).status, 404);

    const acc = await d2.post(`/api/offers/${s2.offer.id}/accept`);
    assert.equal(acc.status, 200);
    assert.equal(acc.data.ride.status, 'accepted');

    const n = (await nurse.get('/api/rides/active')).data.ride;
    assert.equal(n.id, rideId);
    assert.equal(n.status, 'accepted');
    assert.equal(n.driver.name, 'Motorista Médio');
    assert.equal(n.driver.vehicle_plate, 'BBB2B22');
    assert.ok(n.driver.location, 'enfermagem vê a posição do motorista');
    // d2 agora está ocupado: uma segunda oferta nunca vai para ele
    assert.equal((await d2.post(`/api/offers/${s2.offer.id}/accept`)).status, 410);
    // não é possível ter duas corridas ativas
    assert.equal((await nurse.post('/api/rides', { origin: ORIGIN, destination: DEST })).data.error, 'ride_in_progress');
  });

  test('"Concluir corrida" só é aceito perto do destino e registra distância pelo GPS', async () => {
    const ride = (await d2.get('/api/driver/state')).data.ride;
    // o motorista vai até o embarque (fase "pickup") e só então inicia a corrida
    await d2.post('/api/driver/location', { ...ORIGIN, accuracy: 8 });
    assert.equal((await d2.post(`/api/driver/rides/${ride.id}/start`)).data.ride.status, 'in_progress');
    // ainda longe do destino (posição = origem, ~1,1 km do destino)
    assert.equal((await d2.post(`/api/driver/rides/${ride.id}/complete`)).data.error, 'not_at_destination');
    // percorre o trajeto: origem → destino em passos de ~250 m
    for (let i = 0; i <= 4; i++) {
      await d2.post('/api/driver/location', { lat: ORIGIN.lat + (DEST.lat - ORIGIN.lat) * (i / 4), lng: ORIGIN.lng, accuracy: 8 });
      await sleep(3100); // o servidor amostra no máximo 1 ponto a cada 3 s
    }
    const done = await d2.post(`/api/driver/rides/${ride.id}/complete`);
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.equal(done.data.ride.status, 'completed');
    assert.equal(done.data.ride.distance_source, 'gps');
    assert.ok(done.data.ride.distance_m > 900 && done.data.ride.distance_m < 1300, `distância ${done.data.ride.distance_m}`);
    // motorista fica elegível de novo e enfermagem pode pedir outra corrida
    assert.equal((await nurse.get('/api/rides/active')).data.ride, null);
  });

  test('histórico, painel e CSV refletem a corrida concluída', async () => {
    const h = (await nurse.get('/api/rides')).data;
    assert.equal(h.rides.length, 1);
    assert.equal(h.rides[0].status, 'completed');
    const stats = (await admin.get('/api/admin/stats')).data;
    assert.equal(stats.by_status.completed, 1);
    assert.ok(stats.total_distance_m > 900);
    assert.ok(stats.acceptance_rate > 0 && stats.acceptance_rate < 1);
    const list = (await admin.get('/api/admin/rides')).data;
    assert.equal(list.total, 1);
    assert.equal(list.rides[0].driver_name, 'Motorista Médio');
    const detail = (await admin.get(`/api/admin/rides/${list.rides[0].id}`)).data;
    assert.ok(detail.points.length >= 5, 'rastro de GPS salvo');
    assert.equal(detail.offers.length, 2);
    const buf = Buffer.from(await (await admin.raw('/api/admin/rides.csv')).arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'CSV com BOM para abrir certo no Excel');
    const csv = buf.toString('utf8');
    assert.ok(csv.includes('ID;Status'));
    assert.ok(csv.includes('Motorista Médio'));
  });

  test('oferta expira sozinha e segue para o próximo; sem ninguém, a corrida termina "sem motorista"', async () => {
    await online(d1, 0.5); await online(d2, 2); await online(d3, 5);
    const rideId = (await nurse.post('/api/rides', { origin: ORIGIN, destination: DEST })).data.ride.id;
    assert.ok((await d1.get('/api/driver/state')).data.offer);
    await sleep(6500); // 4 s de oferta + varredura de 2 s
    assert.equal((await d1.get('/api/driver/state')).data.offer, null, 'oferta de d1 expirou');
    assert.ok((await d2.get('/api/driver/state')).data.offer, 'd2 recebeu depois da expiração');
    // d2 desliga a disponibilidade com a oferta aberta → conta como recusa e vai para d3
    await d2.put('/api/driver/availability', { available: false });
    assert.ok((await d3.get('/api/driver/state')).data.offer);
    await sleep(10000); // d3 deixa expirar + prazo de busca (6 s) vence
    const r = (await nurse.get(`/api/rides/${rideId}`)).data.ride;
    assert.equal(r.status, 'no_driver');
    // tentar novamente abre nova rodada em que todos voltam a ser elegíveis
    await online(d1, 0.5);
    const retry = await nurse.post(`/api/rides/${rideId}/retry`);
    assert.equal(retry.status, 200);
    assert.equal(retry.data.ride.status, 'searching');
    assert.ok((await d1.get('/api/driver/state')).data.offer, 'nova rodada oferece a quem já tinha deixado expirar');
  });

  test('motorista que desiste depois de aceitar devolve a corrida à fila; enfermagem pode cancelar', async () => {
    const st = (await d1.get('/api/driver/state')).data;
    await d1.post(`/api/offers/${st.offer.id}/accept`);
    const rideId = st.offer.ride_id;
    await online(d2, 2);
    assert.equal((await d1.post(`/api/driver/rides/${rideId}/release`)).status, 200);
    const next = (await d2.get('/api/driver/state')).data;
    assert.equal(next.offer?.ride_id, rideId, 'próximo motorista recebe a corrida liberada');
    assert.equal((await d1.get('/api/driver/state')).data.offer, null);
    const cancel = await nurse.post(`/api/rides/${rideId}/cancel`, { reason: 'Não preciso mais' });
    assert.equal(cancel.data.ride.status, 'cancelled');
    assert.equal((await d2.get('/api/driver/state')).data.offer, null, 'oferta pendente é encerrada no cancelamento');
    assert.equal((await nurse.post(`/api/rides/${rideId}/cancel`)).status, 409);
  });
});
