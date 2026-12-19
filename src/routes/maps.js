'use strict';
// Google Maps server-side proxy for the mobile apps and admin: /api/maps/{config,geocode,reverse,autocomplete,directions}
// The key stays in GOOGLE_MAPS_API_KEY (.env). Apps never need it for these calls.
const router = require('express').Router();
const KEY = () => process.env.GOOGLE_MAPS_API_KEY || '';
const COUNTRIES = 'country:cm|country:ga|country:cf|country:td|country:cg|country:cd|country:gq|country:ng|country:in';
const hits = new Map();
router.use((req, res, next) => {   // 60 req/min per IP
  const k = req.ip, now = Date.now(), h = (hits.get(k) || []).filter((t) => now - t < 60000);
  if (h.length >= 60) return res.status(429).json({ success: false, message: 'Too many map requests' });
  h.push(now); hits.set(k, h); next();
});
const call = async (res, path, params) => {
  if (!KEY()) return res.status(503).json({ success: false, message: 'Google Maps key not configured' });
  try {
    const u = new URL('https://maps.googleapis.com/maps/api/' + path + '/json');
    Object.entries({ ...params, key: KEY() }).forEach(([k, v]) => v != null && v !== '' && u.searchParams.set(k, v));
    const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
    const d = await r.json();
    if (d.status && !['OK', 'ZERO_RESULTS'].includes(d.status)) return res.status(502).json({ success: false, message: d.error_message || d.status });
    return res.json({ success: true, data: d });
  } catch (e) { return res.status(502).json({ success: false, message: 'Maps service unavailable' }); }
};
const need = (res, v, n) => (v == null || v === '') ? (res.status(422).json({ success: false, message: n + ' is required' }), false) : true;

router.get('/config', (req, res) => res.json({ success: true, data: { enabled: !!KEY(), default_center: { lat: 4.5, lng: 13 }, default_zoom: 5, countries: ['CM', 'GA', 'CF', 'TD', 'CG', 'CD', 'GQ', 'NG', 'IN'] } }));
router.get('/geocode', (req, res) => need(res, req.query.address, 'address') && call(res, 'geocode', { address: req.query.address, components: COUNTRIES.replace(/\|/g, '|').replace(/country:/g, 'country:') }));
router.get('/reverse', (req, res) => need(res, req.query.lat, 'lat') && need(res, req.query.lng, 'lng') && call(res, 'geocode', { latlng: req.query.lat + ',' + req.query.lng }));
router.get('/autocomplete', (req, res) => need(res, req.query.q, 'q') && call(res, 'place/autocomplete', { input: req.query.q, components: COUNTRIES, language: req.query.lang === 'fr' ? 'fr' : 'en' }));
router.get('/directions', (req, res) => need(res, req.query.origin, 'origin') && need(res, req.query.destination, 'destination') && call(res, 'directions', { origin: req.query.origin, destination: req.query.destination, waypoints: req.query.waypoints }));
module.exports = router;
