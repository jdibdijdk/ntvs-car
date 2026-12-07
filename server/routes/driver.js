import { Router } from 'express';
import { requireRole } from '../auth.js';
import { HttpError, isLat, isLng, isNum } from '../util.js';
import {
  acceptOffer, completeRide, declineOffer, driverSnapshot, releaseRide, setAvailability, startRide, updateLocation, rideView, getRide,
} from '../rides.js';

export const router = Router();
router.use('/driver', requireRole('driver'));
router.use('/offers', requireRole('driver'));

function parseLoc(b) {
  if (!b || !isLat(b.lat) || !isLng(b.lng)) throw new HttpError(400, 'invalid_location', 'Localização inválida.');
  const opt = (v, max) => (isNum(v) && v >= 0 && v <= max ? v : null);
  return { lat: b.lat, lng: b.lng, accuracy: opt(b.accuracy, 100_000), heading: opt(b.heading, 360), speed: opt(b.speed, 400) };
}

router.get('/driver/state', (req, res) => res.json(driverSnapshot(req.user.id)));

router.put('/driver/availability', (req, res) => {
  const available = req.body?.available === true;
  res.json(setAvailability(req.user, available, available ? parseLoc(req.body.location) : null));
});

router.post('/driver/location', (req, res) => res.json(updateLocation(req.user, parseLoc(req.body))));

router.post('/offers/:id/accept', (req, res) => {
  const r = acceptOffer(req.user, Number(req.params.id));
  res.json({ ride: rideView(r, req.user) });
});
router.post('/offers/:id/decline', (req, res) => res.json(declineOffer(req.user, Number(req.params.id))));

router.post('/driver/rides/:id/start', (req, res) => res.json({ ride: rideView(startRide(req.user, Number(req.params.id)), req.user) }));
router.post('/driver/rides/:id/complete', (req, res) => res.json({ ride: rideView(completeRide(req.user, Number(req.params.id)), req.user) }));
router.post('/driver/rides/:id/release', (req, res) => {
  res.json(releaseRide(req.user, Number(req.params.id)));
});
router.get('/driver/rides/:id', (req, res) => {
  const r = getRide(Number(req.params.id));
  if (!r || r.driver_id !== req.user.id) throw new HttpError(404, 'not_found', 'Corrida não encontrada.');
  res.json({ ride: rideView(r, req.user) });
});
