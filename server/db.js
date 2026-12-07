/**
 * Camada de banco independente de plataforma. O servidor é escrito contra esta interface síncrona:
 *   - Node.js            → backend "node:sqlite" (server/db-node.js)
 *   - Cloudflare Workers → SQLite do Durable Object (cloudflare/do-sqlite.js)
 * Um backend precisa expor: prepare(sql) → { get, all, run }, exec(sql), tx(fn) e close().
 * `run` devolve { changes, lastInsertRowid }. Tudo é síncrono, então cada transição é atômica.
 */
let backend = null;
export function useBackend(b) { backend = b; }

export const db = {
  prepare: (sql) => backend.prepare(sql),
  exec: (sql) => backend.exec(sql),
  close: () => backend?.close?.(),
};

/** Transação reentrante. */
export const tx = (fn) => backend.tx(fn);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  login TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','nurse','driver')),
  phone TEXT NOT NULL DEFAULT '',
  vehicle_model TEXT NOT NULL DEFAULT '',
  vehicle_plate TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS driver_state (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  available INTEGER NOT NULL DEFAULT 0,
  lat REAL, lng REAL, accuracy REAL, heading REAL, speed REAL,
  loc_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nurse_id INTEGER NOT NULL REFERENCES users(id),
  driver_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('searching','accepted','in_progress','completed','cancelled','no_driver')),
  round INTEGER NOT NULL DEFAULT 1,
  origin_lat REAL NOT NULL, origin_lng REAL NOT NULL, origin_address TEXT NOT NULL DEFAULT '',
  dest_lat REAL NOT NULL, dest_lng REAL NOT NULL, dest_address TEXT NOT NULL DEFAULT '',
  dest_is_ntvs INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  est_distance_m INTEGER, est_duration_s INTEGER,
  distance_m INTEGER, distance_source TEXT,
  requested_at INTEGER NOT NULL,
  search_deadline INTEGER NOT NULL,
  accepted_at INTEGER, started_at INTEGER, completed_at INTEGER, cancelled_at INTEGER,
  cancel_reason TEXT NOT NULL DEFAULT '', cancelled_by TEXT NOT NULL DEFAULT '',
  completed_by TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rides_status ON rides(status);
CREATE INDEX IF NOT EXISTS idx_rides_nurse ON rides(nurse_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_rides_driver ON rides(driver_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_rides_requested ON rides(requested_at);
CREATE TABLE IF NOT EXISTS ride_offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ride_id INTEGER NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
  driver_id INTEGER NOT NULL REFERENCES users(id),
  round INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','declined','expired','cancelled','released')),
  distance_m INTEGER,
  offered_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  responded_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_offers_ride ON ride_offers(ride_id, round);
CREATE INDEX IF NOT EXISTS idx_offers_pending ON ride_offers(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_offers_driver ON ride_offers(driver_id, status);
CREATE TABLE IF NOT EXISTS ride_points (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ride_id INTEGER NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
  lat REAL NOT NULL, lng REAL NOT NULL, accuracy REAL, speed REAL,
  phase TEXT NOT NULL CHECK (phase IN ('pickup','trip')),
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_points_ride ON ride_points(ride_id, ts);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

/** Cria as tabelas que faltam. Chamar uma vez na inicialização, depois de useBackend(). */
export function initDb() {
  backend.exec(SCHEMA);
  cache = null;
}

export const DEFAULT_SETTINGS = {
  offer_timeout_sec: 30, // tempo que cada motorista tem para aceitar
  search_timeout_sec: 120, // tempo total procurando motorista antes de desistir
  arrival_radius_m: 200, // distância ao destino para liberar "Concluir corrida"
  location_max_age_sec: 600, // localização mais antiga que isso tira o motorista da fila
  ntvs_name: 'Núcleo Técnico de Vigilância em Saúde',
  ntvs_short: 'NTVS',
  ntvs_address: '',
  ntvs_lat: null,
  ntvs_lng: null,
};

let cache = null;
export function getSettings() {
  if (cache) return cache;
  const out = { ...DEFAULT_SETTINGS };
  for (const row of db.prepare('SELECT key, value FROM settings').all()) {
    if (row.key in DEFAULT_SETTINGS) {
      try { out[row.key] = JSON.parse(row.value); } catch { /* mantém o padrão */ }
    }
  }
  cache = out;
  return out;
}
export function setSettings(patch) {
  const up = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  tx(() => { for (const [k, v] of Object.entries(patch)) up.run(k, JSON.stringify(v)); });
  cache = null;
}
export function getRaw(key) {
  return db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? null;
}
export function setRaw(key, value) {
  db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}
