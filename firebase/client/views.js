// Visões JSON idênticas às da API REST (server/rides.js, server/auth.js e server/routes/admin.js),
// montadas a partir dos documentos do Firestore.
import { haversine } from '../../server/util.js';
import { ms } from './context.js';

export function publicUser(u) {
  return {
    id: u.id, login: u.login, name: u.name, role: u.role, phone: u.phone,
    vehicle_model: u.vehicle_model, vehicle_plate: u.vehicle_plate,
    must_change_password: !!u.must_change_password, active: !!u.active,
    created_at: ms(u.created_at), last_login_at: ms(u.last_login_at),
  };
}

export const searchDeadline = (r) => ms(r.search_started_at) + r.search_ms;

/** Visão da corrida para um observador {id, role}. `driverLoc` = posição atual do motorista (quando conhecida). */
export function rideView(r, viewer, driverLoc = null) {
  if (!r) return null;
  const isAdmin = viewer.role === 'admin';
  const committed = r.status === 'accepted' || r.status === 'in_progress' || r.status === 'completed';
  let driverView = null;
  if (r.driver) {
    driverView = { id: r.driver.id, name: r.driver.name, vehicle_model: r.driver.vehicle_model, vehicle_plate: r.driver.vehicle_plate };
    if (isAdmin || viewer.id === r.driver.id || committed) driverView.phone = r.driver.phone;
    if (driverLoc && (r.status === 'accepted' || r.status === 'in_progress')) driverView.location = driverLoc;
  }
  const nurse = { id: r.nurse_id, name: r.nurse_name };
  if (isAdmin || viewer.id === r.nurse_id || (viewer.role === 'driver' && viewer.id === r.driver_id && committed)) nurse.phone = r.nurse_phone;
  return {
    id: r.id,
    status: r.status,
    round: r.round,
    attempts: r.attempts,
    requested_at: ms(r.requested_at),
    search_deadline: searchDeadline(r),
    accepted_at: ms(r.accepted_at),
    started_at: ms(r.started_at),
    completed_at: ms(r.completed_at),
    cancelled_at: ms(r.cancelled_at),
    cancelled_by: r.cancelled_by,
    cancel_reason: r.cancel_reason,
    completed_by: r.completed_by,
    origin: { lat: r.origin_lat, lng: r.origin_lng, address: r.origin_address },
    destination: { lat: r.dest_lat, lng: r.dest_lng, address: r.dest_address, is_ntvs: !!r.dest_is_ntvs },
    note: r.note,
    est_distance_m: r.est_distance_m,
    est_duration_s: r.est_duration_s,
    distance_m: r.distance_m,
    distance_source: r.distance_source,
    nurse,
    driver: driverView,
  };
}

/** Posição do motorista como aparece em rideView().driver.location. */
export const locOf = (ds) => (ds?.lat != null ? { lat: ds.lat, lng: ds.lng, at: ms(ds.loc_at), heading: ds.heading ?? null } : null);

/** `offer` = documento de offers/{id}; `now` = relógio do servidor estimado (ms). */
export function offerView(o, now) {
  return {
    id: o.id,
    ride_id: o.ride_id,
    expires_in_ms: Math.max(0, ms(o.offered_at) + o.duration_ms - now),
    duration_ms: o.duration_ms,
    pickup_distance_m: o.distance_m,
    trip_distance_m: o.trip_distance_m,
    est_distance_m: o.est_distance_m,
    est_duration_s: o.est_duration_s,
    origin: { lat: o.origin_lat, lng: o.origin_lng, address: o.origin_address },
    destination: { lat: o.dest_lat, lng: o.dest_lng, address: o.dest_address, is_ntvs: !!o.dest_is_ntvs },
    nurse_name: o.nurse_name || '',
    note: o.note,
  };
}

/** Campos da oferta que o motorista precisa ver antes de aceitar (a corrida só fica legível para ele depois). */
export function offerSnapshot(r) {
  return {
    origin_lat: r.origin_lat, origin_lng: r.origin_lng, origin_address: r.origin_address,
    dest_lat: r.dest_lat, dest_lng: r.dest_lng, dest_address: r.dest_address, dest_is_ntvs: !!r.dest_is_ntvs,
    note: r.note, est_distance_m: r.est_distance_m ?? null, est_duration_s: r.est_duration_s ?? null,
    trip_distance_m: Math.round(haversine(r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng)),
    nurse_name: r.nurse_name,
  };
}

/** Linha da lista do administrador. */
export const listRow = (r) => {
  const acc = ms(r.accepted_at), started = ms(r.started_at), done = ms(r.completed_at), req = ms(r.requested_at);
  return {
    id: r.id, status: r.status, requested_at: req, accepted_at: acc, started_at: started, completed_at: done,
    nurse_id: r.nurse_id, nurse_name: r.nurse_name, driver_id: r.driver_id ?? null, driver_name: r.driver?.name ?? null,
    vehicle_model: r.driver?.vehicle_model ?? null, vehicle_plate: r.driver?.vehicle_plate ?? null,
    origin_address: r.origin_address, dest_address: r.dest_address, dest_is_ntvs: !!r.dest_is_ntvs,
    distance_m: r.distance_m ?? null, distance_source: r.distance_source ?? null, est_distance_m: r.est_distance_m ?? null,
    duration_s: done && started ? Math.round((done - started) / 1000) : null,
    response_s: acc ? Math.round((acc - req) / 1000) : null,
    cancelled_by: r.cancelled_by, completed_by: r.completed_by,
  };
};
