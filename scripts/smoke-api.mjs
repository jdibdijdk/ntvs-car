// Teste de fumaça da API contra um servidor já rodando (Node ou Cloudflare):
//   node scripts/smoke-api.mjs http://localhost:8788 senha-do-admin
//
// Cria usuários com sufixo aleatório (pode rodar várias vezes no mesmo banco) e confere o despacho:
//   1. a oferta vai ao motorista mais próximo
//   2. SEM NENHUMA REQUISIÇÃO por ~13 s, a oferta expira sozinha e passa ao seguinte
//      (no Cloudflare isso é o "alarm" do Durable Object; no Node, o setInterval)
//   3. o segundo também não responde → a corrida termina "sem motorista"
//   4. nova corrida: recusa → próximo aceita → inicia → só conclui no destino
// Ajusta temporariamente offer_timeout_sec=10 e search_timeout_sec=30 e restaura no final.
const [base = 'http://localhost:3000', adminPassword = process.env.ADMIN_PASSWORD || ''] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = Math.random().toString(36).slice(2, 7);

function client() {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ntvs', ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie?.() || []) { const kv = c.split(';')[0]; cookie = kv.endsWith('=') ? '' : kv; }
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  return { get: (p) => call('GET', p), post: (p, b = {}) => call('POST', p, b), put: (p, b = {}) => call('PUT', p, b) };
}

let failures = 0;
const check = (cond, msg, extra) => { console.log(`${cond ? '  ✓' : '  ✗'} ${msg}`); if (!cond) { failures++; if (extra !== undefined) console.log('    ', JSON.stringify(extra)); } };

const ORIGIN = { lat: -1.45, lng: -48.48, address: 'Posto de Saúde Central' };
const DEST = { lat: -1.4558, lng: -48.4902, address: 'NTVS' };

async function newUser(admin, spec) {
  const r = await admin.post('/api/admin/users', { password: 'temp-pass-1234', ...spec, login: `${spec.login}.${tag}` });
  if (r.status !== 201) throw new Error('criar usuário: ' + JSON.stringify(r));
  const c = client();
  const login = `${spec.login}.${tag}`;
  const l = await c.post('/api/auth/login', { login, password: 'temp-pass-1234' });
  if (l.status !== 200) throw new Error('login: ' + JSON.stringify(l));
  await c.post('/api/me/password', { current: 'temp-pass-1234', next: 'senha-segura-1' });
  await c.post('/api/auth/login', { login, password: 'senha-segura-1' });
  return { c, id: r.data.user.id };
}

const admin = client();
const lg = await admin.post('/api/auth/login', { login: 'admin', password: adminPassword });
if (lg.status !== 200) { console.error('login do admin falhou — informe a senha como 2º argumento ou ADMIN_PASSWORD', lg); process.exit(2); }
const before = (await admin.get('/api/admin/settings')).data;
const prevSettings = before.settings || before;

console.log(`Servidor: ${base}`);
const health = await fetch(base + '/healthz').then((r) => r.json()).catch(() => null);
check(health?.ok === true, '/healthz responde');

await admin.put('/api/admin/settings', { offer_timeout_sec: 10, search_timeout_sec: 30, ntvs_lat: DEST.lat, ntvs_lng: DEST.lng, ntvs_address: 'Av. Exemplo, 100' });
const nurse = await newUser(admin, { name: 'Ana Teste', role: 'nurse', login: 'enf' });
const d1 = await newUser(admin, { name: 'Motorista Perto', role: 'driver', login: 'mot1', vehicle_model: 'Mobi', vehicle_plate: 'AAA1A11' });
const d2 = await newUser(admin, { name: 'Motorista Longe', role: 'driver', login: 'mot2', vehicle_model: 'Onix', vehicle_plate: 'BBB2B22' });
await d1.c.put('/api/driver/availability', { available: true, location: { lat: ORIGIN.lat - 0.001, lng: ORIGIN.lng, accuracy: 10 } });
await d2.c.put('/api/driver/availability', { available: true, location: { lat: ORIGIN.lat - 0.01, lng: ORIGIN.lng, accuracy: 10 } });

console.log('\n1) Oferta ao mais próximo');
const made = await nurse.c.post('/api/rides', { origin: ORIGIN, destination: DEST });
check(made.status === 201 && made.data.ride.status === 'searching', 'corrida criada e procurando motorista', made);
const o1 = (await d1.c.get('/api/driver/state')).data;
check(!!o1.offer, 'motorista mais próximo recebeu a oferta', o1);
check(!(await d2.c.get('/api/driver/state')).data.offer, 'o mais distante ainda não recebeu');

console.log('\n2) Expiração sem tráfego (alarm)');
await sleep(13_000);
const s1 = (await d1.c.get('/api/driver/state')).data;
const s2 = (await d2.c.get('/api/driver/state')).data;
check(!s1.offer, 'oferta do primeiro expirou sozinha', s1);
check(!!s2.offer, 'oferta passou ao segundo motorista', s2);
const chk = async (c) => { const r = await d1.c.post('/api/driver/location', { lat: ORIGIN.lat - 0.001, lng: ORIGIN.lng, accuracy: 10 }); return r.status; };
await chk();
await d2.c.post('/api/driver/location', { lat: ORIGIN.lat - 0.01, lng: ORIGIN.lng, accuracy: 10 });

console.log('\n3) Ninguém aceita → "sem motorista" (sem tráfego)');
await sleep(21_000);
const act = (await nurse.c.get('/api/rides/active')).data.ride;
const hist = (await nurse.c.get('/api/rides')).data;
const last = (hist.rides || hist.items || [])[0];
check(act === null || act?.status === 'no_driver', 'corrida terminou sem motorista', { act, last: last?.status });

console.log('\n4) Fluxo completo: recusa → aceite → início → conclusão só no destino');
await d1.c.put('/api/driver/availability', { available: true, location: { lat: ORIGIN.lat - 0.001, lng: ORIGIN.lng, accuracy: 10 } });
await d2.c.put('/api/driver/availability', { available: true, location: { lat: ORIGIN.lat - 0.01, lng: ORIGIN.lng, accuracy: 10 } });
const r2 = await nurse.c.post('/api/rides', { origin: ORIGIN, destination: DEST });
check(r2.status === 201, 'nova corrida criada', r2);
const offer = (await d1.c.get('/api/driver/state')).data.offer;
const dec = await d1.c.post(`/api/offers/${offer?.id}/decline`);
check(dec.status === 200, 'primeiro motorista recusa', dec);
const offer2 = (await d2.c.get('/api/driver/state')).data.offer;
check(!!offer2, 'oferta passou ao próximo');
const acc = await d2.c.post(`/api/offers/${offer2?.id}/accept`);
check(acc.status === 200 && acc.data.ride.status === 'accepted', 'segundo motorista aceita', acc);
const rid = acc.data.ride.id;
await d2.c.post('/api/driver/location', { lat: ORIGIN.lat, lng: ORIGIN.lng, accuracy: 10 });
check((await d2.c.post(`/api/driver/rides/${rid}/start`)).status === 200, 'corrida iniciada');
const early = await d2.c.post(`/api/driver/rides/${rid}/complete`);
check(early.status === 409, '"Concluir" é recusado longe do destino', early.data);
await d2.c.post('/api/driver/location', { lat: DEST.lat, lng: DEST.lng, accuracy: 10 });
const done = await d2.c.post(`/api/driver/rides/${rid}/complete`);
check(done.status === 200 && done.data.ride.status === 'completed', 'concluída ao chegar', done.data);
check(done.data.ride.distance_m > 500, `distância registrada pelo GPS (${done.data.ride.distance_m} m)`);

const stats = await admin.get('/api/admin/stats?range=7');
check(stats.status === 200, 'admin enxerga as estatísticas', stats.status);
const csv = await fetch(`${base}/api/admin/rides.csv`, { headers: { Cookie: '' } }).then((r) => r.status);
check(csv === 401, 'CSV exige login', csv);

await admin.put('/api/admin/settings', { offer_timeout_sec: prevSettings.offer_timeout_sec ?? 30, search_timeout_sec: prevSettings.search_timeout_sec ?? 120 });
console.log(failures ? `\n✗ ${failures} verificação(ões) falharam` : '\n✓ tudo certo');
process.exit(failures ? 1 : 0);
