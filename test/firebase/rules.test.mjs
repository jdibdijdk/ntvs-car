// Testes de SEGURANÇA das regras: o que cada perfil NÃO consegue fazer falando direto com o Firestore
// (como faria alguém mal-intencionado com a chave da web, ignorando o app).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, collection, query, where, writeBatch, serverTimestamp, arrayUnion } from 'firebase/firestore';
import { device, resetEmulators, ownerWrite, sleep, waitFor } from './harness.mjs';

const ORIGIN = { lat: -1.45, lng: -48.48, address: 'Posto' };
const DEST = { lat: -1.4558, lng: -48.4902, address: 'NTVS' };
const D = {};
const at = (lat, lng) => ({ lat, lng, accuracy: 10 });

async function newUser(admin, spec) {
  const r = await admin.post('/admin/users', { ...spec, password: 'senha-segura-1' });
  const d = device(spec.login);
  await d.post('/auth/login', { login: spec.login, password: 'senha-segura-1' });
  await d.post('/me/password', { current: 'senha-segura-1', next: 'senha-segura-2' });
  d.user = r.user;
  return d;
}
const fs = (d) => ({ db: d.b.ctx.db, ref: d.b.ctx.ref });
const denied = async (p) => { await assert.rejects(p, (e) => e.code === 'permission-denied', 'deveria ser negado'); };
const allowed = (p) => p;

before(async () => {
  await resetEmulators();
  await ownerWrite('config/setup', { code: 'CODIGO-SECRETO-1' });
  D.admin = device('admin');
  await D.admin.post('/setup', { code: 'CODIGO-SECRETO-1', login: 'admin', name: 'Admin', password: 'senha-forte-1' });
  await D.admin.put('/admin/settings', { offer_timeout_sec: 10, search_timeout_sec: 30, ntvs_lat: DEST.lat, ntvs_lng: DEST.lng });
  D.n1 = await newUser(D.admin, { login: 'ana', name: 'Ana', role: 'nurse', phone: '9111' });
  D.n2 = await newUser(D.admin, { login: 'bia', name: 'Bia', role: 'nurse', phone: '9222' });
  D.d1 = await newUser(D.admin, { login: 'mot1', name: 'Mot Um', role: 'driver', vehicle_model: 'Mobi', vehicle_plate: 'AAA1A11' });
  D.d2 = await newUser(D.admin, { login: 'mot2', name: 'Mot Dois', role: 'driver', vehicle_model: 'Onix', vehicle_plate: 'BBB2B22' });
  D.anon = device('anon');
  for (const k of ['n1', 'n2', 'd1', 'd2']) D[k].listen();
  await D.d1.put('/driver/availability', { available: true, location: at(ORIGIN.lat - 0.001, ORIGIN.lng) });
  await D.d2.put('/driver/availability', { available: true, location: at(ORIGIN.lat - 0.02, ORIGIN.lng) });
});
after(async () => { await Promise.all(Object.values(D).map((d) => d.close())); });

test('sem login: nada é lido, só "logins/{usuário}" (um a um) e o aviso de instalação', async () => {
  const { db } = fs(D.anon);
  await allowed(getDoc(doc(db, 'logins', 'ana')));
  await allowed(getDoc(doc(db, 'meta', 'bootstrap')));
  await denied(getDocs(collection(db, 'logins')));
  for (const path of ['users/2', 'uids/x', 'rides/1', 'driver_state/3', 'settings/system', 'counters/rides', 'config/setup', 'offers/x']) await denied(getDoc(doc(db, path)));
  await denied(getDocs(collection(db, 'users')));
  await denied(setDoc(doc(db, 'users', '99'), { id: 99, role: 'admin' }));
});

test('ninguém vira administrador de novo: o código de instalação só vale uma vez', async () => {
  const { db } = fs(D.n1);
  await denied(setDoc(doc(db, 'meta', 'bootstrap'), { uid: D.n1.b.ctx.auth.currentUser.uid, at: serverTimestamp() }));
  await denied(setDoc(doc(db, 'uids', D.n1.b.ctx.auth.currentUser.uid), { userId: 1, role: 'admin', active: true }));
  await denied(setDoc(doc(db, 'setup_claims', D.n1.b.ctx.auth.currentUser.uid), { code: 'CODIGO-SECRETO-1' }));
  await denied(getDoc(doc(db, 'config', 'setup')));
});

test('conta de usuário não altera o próprio perfil, papel ou login', async () => {
  const { db, ref } = fs(D.n1);
  const uid = D.n1.b.ctx.auth.currentUser.uid;
  await denied(updateDoc(ref.uid(uid), { role: 'admin' }));
  await denied(updateDoc(ref.user(D.n1.user.id), { role: 'admin' }));
  await denied(updateDoc(ref.user(D.n1.user.id), { active: true, name: 'Outro Nome' }));
  await denied(updateDoc(ref.user(D.n1.user.id), { must_change_password: true }));
  await denied(setDoc(ref.login('ana'), { userId: 1, email: 'x@y.z' }));
  await denied(getDoc(ref.user(D.n2.user.id)));
  await denied(getDocs(collection(db, 'users')));
  await allowed(updateDoc(ref.user(D.n1.user.id), { phone: '91999' }));
  await denied(setDoc(ref.settings(), { offer_timeout_sec: 1 }));
  await denied(updateDoc(ref.settings(), { offer_timeout_sec: 1 }));
});

test('enfermagem: só vê as próprias corridas e não mexe em motoristas, ofertas nem corridas alheias', async () => {
  const made = await D.n1.post('/rides', { origin: ORIGIN, destination: DEST, note: 'x' });
  const id = made.ride.id;
  const offer = await D.d1.waitEvent((e) => e.type === 'offer', 15000, 'oferta ao d1');
  const a = fs(D.n1), b = fs(D.n2);
  await allowed(getDoc(a.ref.ride(id)));
  await denied(getDoc(b.ref.ride(id)));                                              // outra enfermeira
  await denied(getDocs(query(collection(b.db, 'rides'), where('nurse_id', '==', D.n1.user.id))));
  await allowed(getDocs(query(collection(a.db, 'rides'), where('nurse_id', '==', D.n1.user.id))));
  await denied(getDocs(collection(b.db, 'rides')));                                  // listar tudo
  await denied(updateDoc(b.ref.ride(id), { status: 'cancelled' }));
  await denied(updateDoc(a.ref.ride(id), { status: 'completed' }));                  // não pode concluir
  await denied(updateDoc(a.ref.ride(id), { nurse_name: 'Falso' }));
  await denied(updateDoc(a.ref.ride(id), { driver_id: D.d2.user.id }));
  await denied(deleteDoc(a.ref.ride(id)));
  await denied(setDoc(a.ref.nurseActive(D.n1.user.id), { ride_id: 999 }));
  // motoristas: pode ler os disponíveis (para despachar), mas não escrever posição/disponibilidade
  await allowed(getDocs(query(collection(a.db, 'driver_state'), where('available', '==', true))));
  await denied(getDocs(collection(a.db, 'driver_state')));
  await denied(updateDoc(a.ref.driver(D.d2.user.id), { lat: 0, lng: 0, available: false }));
  await denied(updateDoc(a.ref.driver(D.d2.user.id), { ride_id: id }));
  await denied(updateDoc(a.ref.driver(D.d2.user.id), { pending_offer: 'qualquer' }));
  // não consegue fabricar uma oferta para um motorista nem mudar a oferta de outro despacho
  await denied(setDoc(a.ref.offer('r1_1_9'), { ride_id: id, driver_id: D.d2.user.id, nurse_id: D.n1.user.id, round: 1, attempt: 9, status: 'pending', offered_at: serverTimestamp(), duration_ms: 30000 }));
  await denied(updateDoc(a.ref.offer(offer.data.offer.id), { status: 'accepted' }));
  await denied(updateDoc(a.ref.offer(offer.data.offer.id), { status: 'expired', responded_at: serverTimestamp() })); // ainda não venceu
  // enfermeira de outra corrida não cancela
  await denied(updateDoc(b.ref.offer(offer.data.offer.id), { status: 'cancelled', responded_at: serverTimestamp() }));
  await D.n1.post(`/rides/${id}/cancel`);
});

test('motorista: não lê corrida antes de aceitar, não aceita oferta alheia/vencida e não conclui longe do destino', async () => {
  await waitFor(async () => (await D.d1.get('/driver/state')).offer === null, 8000, 'oferta anterior fechada');
  const made = await D.n1.post('/rides', { origin: ORIGIN, destination: DEST });
  const id = made.ride.id;
  const o1 = await D.d1.waitEvent((e) => e.type === 'offer' && e.data.offer.ride_id === id, 15000, 'oferta ao d1');
  const d1 = fs(D.d1), d2 = fs(D.d2);
  await denied(getDoc(d1.ref.ride(id)));                         // pré-aceite: só vê o que a oferta mostra
  await allowed(getDoc(d1.ref.offer(o1.data.offer.id)));
  await denied(getDoc(d2.ref.offer(o1.data.offer.id)));          // oferta de outro motorista
  await denied(updateDoc(d2.ref.offer(o1.data.offer.id), { status: 'accepted', responded_at: serverTimestamp() }));
  await denied(updateDoc(d1.ref.ride(id), { status: 'in_progress' }));       // não pula etapas
  await denied(updateDoc(d1.ref.ride(id), { status: 'completed', completed_at: serverTimestamp() }));
  await denied(updateDoc(d1.ref.driver(D.d1.user.id), { ride_id: id }));     // reservar corrida sem aceitar
  await denied(updateDoc(d1.ref.driver(D.d1.user.id), { pending_offer: 'r1_1_77' }));
  await denied(updateDoc(d1.ref.driver(D.d2.user.id), { available: false })); // posição/estado de outro motorista
  await denied(setDoc(d1.ref.ride(77), { id: 77, nurse_id: D.n1.user.id, status: 'searching' })); // motorista não cria corrida
  // aceita de verdade
  const acc = await D.d1.post(`/offers/${o1.data.offer.id}/accept`);
  assert.equal(acc.ride.status, 'accepted');
  await allowed(getDoc(d1.ref.ride(id)));
  await denied(getDoc(d2.ref.ride(id)));
  // não "conserta" o lote: concluir pelas regras sem estar no destino
  await D.d1.post(`/driver/rides/${id}/start`);
  await D.d1.post('/driver/location', at(ORIGIN.lat, ORIGIN.lng));   // longe do destino
  const far = writeBatch(d1.db);
  far.update(d1.ref.ride(id), { status: 'completed', completed_at: serverTimestamp(), completed_by: 'driver', distance_m: 10, distance_source: 'gps' });
  far.update(d1.ref.driver(D.d1.user.id), { ride_id: null });
  await denied(far.commit());
  // nem forjando uma posição fresca perto do destino com data antiga/futura
  const fake = writeBatch(d1.db);
  fake.update(d1.ref.driver(D.d1.user.id), { lat: DEST.lat, lng: DEST.lng, loc_at: new Date(), ride_id: null });
  await denied(fake.commit());                                                   // loc_at precisa ser a hora do servidor
  // concluir sem liberar a trava também é negado
  await D.d1.post('/driver/location', at(DEST.lat, DEST.lng));
  const nolock = writeBatch(d1.db);
  nolock.update(d1.ref.ride(id), { status: 'completed', completed_at: serverTimestamp(), completed_by: 'driver', distance_m: 10, distance_source: 'gps' });
  await denied(nolock.commit());
  // o caminho legítimo funciona
  assert.equal((await D.d1.post(`/driver/rides/${id}/complete`)).ride.status, 'completed');
  // depois de concluída a corrida é imutável para o motorista
  await denied(updateDoc(d1.ref.ride(id), { status: 'in_progress' }));
  await denied(updateDoc(d1.ref.ride(id), { distance_m: 1 }));
});

test('oferta vencida não pode ser aceita; só o servidor define o prazo', async () => {
  await waitFor(async () => (await D.n1.get('/rides/active')).ride === null, 8000, 'sem corrida ativa');
  const made = await D.n1.post('/rides', { origin: ORIGIN, destination: DEST });
  const id = made.ride.id;
  const o = await D.d1.waitEvent((e) => e.type === 'offer' && e.data.offer.ride_id === id, 15000, 'oferta');
  const closed = await D.d1.waitEvent((e) => e.type === 'offer_closed' && e.data.offer_id === o.data.offer.id, 25000, 'oferta vencer'); // d1 deixa vencer (o app fecha sozinho)
  assert.equal(closed.data.reason, 'expired');
  const d1 = fs(D.d1);
  await denied(updateDoc(d1.ref.offer(o.data.offer.id), { status: 'accepted', responded_at: serverTimestamp() }));
  await denied(updateDoc(d1.ref.ride(id), { status: 'accepted', driver_id: D.d1.user.id }));
  await D.n1.post(`/rides/${id}/cancel`);
});

test('trava de uma corrida ativa por enfermeira e numeração sequencial', async () => {
  await waitFor(async () => (await D.n1.get('/rides/active')).ride === null, 8000, 'sem corrida ativa');
  const a = fs(D.n1);
  const base = { nurse_id: D.n1.user.id, nurse_name: 'Ana', nurse_phone: '91999', driver_id: null, driver: null, offer_id: null, status: 'searching', round: 1,
    origin_lat: -1.45, origin_lng: -48.48, origin_address: 'a', dest_lat: -1.45, dest_lng: -48.49, dest_address: 'b', dest_is_ntvs: false, note: '',
    est_distance_m: null, est_duration_s: null, distance_m: null, distance_source: null, accepted_at: null, started_at: null, completed_at: null,
    cancelled_at: null, cancel_reason: '', cancelled_by: '', completed_by: '', attempts: 0, offered_to: [], current_offer: null };
  const mk = (id, extra = {}) => ({ id, ...base, requested_at: serverTimestamp(), search_started_at: serverTimestamp(), search_ms: 30000, ...extra });
  const cur = (await getDoc(a.ref.counter('rides'))).data().n;
  // pular a numeração
  const skip = writeBatch(a.db);
  skip.set(a.ref.counter('rides'), { n: cur + 5 });
  skip.set(a.ref.ride(cur + 5), mk(cur + 5));
  skip.set(a.ref.nurseActive(D.n1.user.id), { ride_id: cur + 5 });
  await denied(skip.commit());
  // criar corrida em nome de outra enfermeira
  const other = writeBatch(a.db);
  other.set(a.ref.counter('rides'), { n: cur + 1 });
  other.set(a.ref.ride(cur + 1), mk(cur + 1, { nurse_id: D.n2.user.id }));
  other.set(a.ref.nurseActive(D.n2.user.id), { ride_id: cur + 1 });
  await denied(other.commit());
  // nome falso / já com motorista / prazo gigante / campos extras
  for (const extra of [{ nurse_name: 'Chefe' }, { driver_id: D.d2.user.id }, { search_ms: 99999999 }, { status: 'completed' }, { admin: true }, { requested_at: new Date(0) }]) {
    const b = writeBatch(a.db);
    b.set(a.ref.counter('rides'), { n: cur + 1 });
    b.set(a.ref.ride(cur + 1), mk(cur + 1, extra));
    b.set(a.ref.nurseActive(D.n1.user.id), { ride_id: cur + 1 });
    await denied(b.commit());
  }
  // a criação correta funciona; a segunda, com a primeira ativa, não
  const ok = await D.n1.post('/rides', { origin: ORIGIN, destination: DEST });
  const dup = writeBatch(a.db);
  dup.set(a.ref.counter('rides'), { n: ok.ride.id + 1 });
  dup.set(a.ref.ride(ok.ride.id + 1), mk(ok.ride.id + 1));
  dup.set(a.ref.nurseActive(D.n1.user.id), { ride_id: ok.ride.id + 1 });
  await denied(dup.commit());
  await D.n1.post(`/rides/${ok.ride.id}/cancel`);
});

test('desativar bloqueia tudo na hora, inclusive o que já estava aberto', async () => {
  const bia = fs(D.n2);
  await allowed(getDoc(bia.ref.user(D.n2.user.id)));
  await D.admin.patch(`/admin/users/${D.n2.user.id}`, { active: false });
  await denied(getDoc(bia.ref.user(D.n2.user.id)));
  await assert.rejects(() => D.n2.post('/rides', { origin: ORIGIN, destination: DEST }), (e) => e.status === 401);
});
