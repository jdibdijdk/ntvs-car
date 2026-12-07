import { Router } from 'express';
import { db } from '../db.js';
import { requireRole, requireAuth } from '../auth.js';
import { HttpError, cleanText, intParam, isNum, parsePoint } from '../util.js';
import { activeRideForNurse, cancelRide, createRide, getRide, retryRide, rideView } from '../rides.js';

export const router = Router();

/* ── Enfermagem ── */
router.post('/rides', requireRole('nurse'), (req, res) => {
  const origin = parsePoint(req.body?.origin, 'origem');
  const destination = parsePoint(req.body?.destination, 'destino');
  if (!origin.address) origin.address = 'Minha localização';
  if (!destination.address) destination.address = 'Destino no mapa';
  const note = cleanText(req.body?.note, 280);
  const est = (v, max) => (isNum(v) && v >= 0 && v <= max ? Math.round(v) : null);
  const ride = createRide(req.user, {
    origin, destination, note,
    est_distance_m: est(req.body?.est_distance_m, 500_000),
    est_duration_s: est(req.body?.est_duration_s, 86_400),
  });
  res.status(201).json({ ride: rideView(ride, req.user) });
});

router.get('/rides/active', requireRole('nurse'), (req, res) => {
  const r = activeRideForNurse(req.user.id);
  res.json({ ride: r ? rideView(r, req.user) : null });
});

router.post('/rides/:id/cancel', requireRole('nurse'), (req, res) => {
  const r = cancelRide('nurse', req.user, Number(req.params.id), cleanText(req.body?.reason, 200));
  res.json({ ride: rideView(r, req.user) });
});

router.post('/rides/:id/retry', requireRole('nurse'), (req, res) => {
  const r = retryRide(req.user, Number(req.params.id));
  res.json({ ride: rideView(r, req.user) });
});

/* ── Histórico (enfermeiro: suas corridas; motorista: as que atendeu) ── */
router.get('/rides', requireRole('nurse', 'driver'), (req, res) => {
  const limit = intParam(req.query.limit, 30, 1, 100);
  const before = intParam(req.query.before, Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER);
  const col = req.user.role === 'nurse' ? 'nurse_id' : 'driver_id';
  const rows = db.prepare(`SELECT * FROM rides WHERE ${col}=? AND id<? AND status IN ('completed','cancelled','no_driver')
    ORDER BY id DESC LIMIT ?`).all(req.user.id, before, limit + 1);
  const more = rows.length > limit;
  res.json({ rides: rows.slice(0, limit).map((r) => rideView(r, req.user)), more });
});

router.get('/rides/:id', requireAuth(), (req, res) => {
  const r = getRide(Number(req.params.id));
  const mine = r && (r.nurse_id === req.user.id || r.driver_id === req.user.id || req.user.role === 'admin');
  if (!mine) throw new HttpError(404, 'not_found', 'Corrida não encontrada.');
  res.json({ ride: rideView(r, req.user) });
});
