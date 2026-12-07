// Dados de DEMONSTRAÇÃO para testar o app localmente (não use em produção).
//   npm run seed:demo      → cria 1 enfermeira, 3 motoristas e um local fictício do NTVS.
// Todas as contas usam a senha "demo1234" e não exigem troca no primeiro acesso.
import { config } from '../server/config.js';
import { db, initDb, setSettings, useBackend } from '../server/db.js';
import { openNodeBackend } from '../server/db-node.js';
import { hashPassword } from '../server/auth.js';

useBackend(openNodeBackend(config.dbPath));
initDb();

const PASSWORD = 'demo1234';
const users = [
  { login: 'enfermeira', name: 'Ana Beatriz Souza', role: 'nurse', phone: '(00) 90000-0001' },
  { login: 'motorista1', name: 'Carlos Henrique Lima', role: 'driver', phone: '(00) 90000-0002', vehicle_model: 'Fiat Mobi branco', vehicle_plate: 'DEM1A11' },
  { login: 'motorista2', name: 'Marta Oliveira', role: 'driver', phone: '(00) 90000-0003', vehicle_model: 'Chevrolet Onix prata', vehicle_plate: 'DEM2B22' },
  { login: 'motorista3', name: 'Paulo Ricardo Alves', role: 'driver', phone: '(00) 90000-0004', vehicle_model: 'Renault Kwid vermelho', vehicle_plate: 'DEM3C33' },
];
const hash = await hashPassword(PASSWORD);
for (const u of users) {
  if (db.prepare('SELECT 1 FROM users WHERE login=?').get(u.login)) continue;
  const info = db.prepare(`INSERT INTO users(login,name,role,phone,vehicle_model,vehicle_plate,password_hash,must_change_password,active,created_at) VALUES (?,?,?,?,?,?,?,0,1,?)`)
    .run(u.login, u.name, u.role, u.phone, u.vehicle_model || '', u.vehicle_plate || '', hash, Date.now());
  if (u.role === 'driver') db.prepare('INSERT OR IGNORE INTO driver_state(user_id, available, updated_at) VALUES (?,0,?)').run(Number(info.lastInsertRowid), Date.now());
}
// Local FICTÍCIO só para a demonstração — o administrador deve marcar o endereço real em Sistema.
setSettings({ ntvs_lat: -1.4558, ntvs_lng: -48.4902, ntvs_address: 'Endereço de demonstração — defina o real em Sistema' });
console.log(`Demo pronta. Usuários: ${users.map((u) => u.login).join(', ')} · senha: ${PASSWORD}`);
