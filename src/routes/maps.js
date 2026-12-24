'use strict';
// Google Maps server-side proxy for the mobile apps and admin: /api/maps/{config,geocode,reverse,autocomplete,directions}
// The key stays in GOOGLE_MAPS_API_KEY (.env). Apps never need it for these calls.
const router = require('express').Router();
const KEY = () => process.env.GOOGLE_MAPS_API_KEY || '';
// Search is limited to the service area (+ NG / IN, which have rate cards). Configure with MAPS_COUNTRIES="CM,GA,..." or MAPS_COUNTRIES="*" for no limit;
// a single request can override it for testing with ?country=IN (or ?country=IN,NG, or ?country=any).
const DEFAULT_CC = 'CM,GA,CF,TD,CG,CD,GQ,NG,IN';
const ccList = (v) => String(v || '').split(/[,|\s]+/).map((x) => x.trim().toUpperCase()).filter((x) => /^[A-Z]{2}$/.test(x));
const allowed = () => (String(process.env.MAPS_COUNTRIES || '').trim() === '*' ? [] : ccList(process.env.MAPS_COUNTRIES || DEFAULT_CC));
const toComponents = (list) => list.map((c) => 'country:' + c.toLowerCase()).join('|');
const countriesFor = (req) => { const q = String(req.query.country || req.query.countries || '').trim(); if (/^(any|all|\*)$/i.test(q)) return []; const l = ccList(q); return l.length ? l : allowed(); };
const COUNTRIES = (req) => toComponents(countriesFor(req));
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

router.get('/config', (req, res) => res.json({ success: true, data: { enabled: !!KEY(), default_center: { lat: 4.5, lng: 13 }, default_zoom: 5, countries: allowed().length ? allowed() : 'any', override: 'add ?country=IN (or ?country=any) to /autocomplete and /geocode to search elsewhere' } }));
router.get('/geocode', (req, res) => need(res, req.query.address, 'address') && call(res, 'geocode', { address: req.query.address, components: countriesFor(req).length === 1 ? COUNTRIES(req) : '' }));   // the geocoder takes ONE country filter; several = no filter
router.get('/reverse', (req, res) => need(res, req.query.lat, 'lat') && need(res, req.query.lng, 'lng') && call(res, 'geocode', { latlng: req.query.lat + ',' + req.query.lng }));
// Google allows at most 5 countries in one Places Autocomplete request: a longer list is searched in batches of 5 and the predictions merged.
const fetchJson = async (path, params) => { const u = new URL('https://maps.googleapis.com/maps/api/' + path + '/json'); Object.entries({ ...params, key: KEY() }).forEach(([k, v]) => v != null && v !== '' && u.searchParams.set(k, v)); return (await fetch(u, { signal: AbortSignal.timeout(8000) })).json(); };
router.get('/autocomplete', async (req, res) => {
  if (!need(res, req.query.q, 'q')) return;
  if (!KEY()) return res.status(503).json({ success: false, message: 'Google Maps key not configured' });
  const list = countriesFor(req); const groups = []; for (let i = 0; i < list.length; i += 5) groups.push(list.slice(i, i + 5));
  if (!groups.length) groups.push([]);   // no country limit
  try {
    const out = await Promise.all(groups.map((g) => fetchJson('place/autocomplete', { input: req.query.q, components: toComponents(g), language: req.query.lang === 'fr' ? 'fr' : 'en' })));
    const bad = out.find((d) => d.status && !['OK', 'ZERO_RESULTS'].includes(d.status));
    if (bad && out.every((d) => !['OK'].includes(d.status))) return res.status(502).json({ success: false, message: bad.error_message || bad.status });
    const seen = new Set(); const predictions = out.flatMap((d) => d.predictions || []).filter((p) => !seen.has(p.place_id) && seen.add(p.place_id));
    return res.json({ success: true, data: { status: predictions.length ? 'OK' : 'ZERO_RESULTS', predictions } });
  } catch (e) { return res.status(502).json({ success: false, message: 'Maps service unavailable' }); }
});
router.get('/directions', (req, res) => need(res, req.query.origin, 'origin') && need(res, req.query.destination, 'destination') && call(res, 'directions', { origin: req.query.origin, destination: req.query.destination, waypoints: req.query.waypoints }));
module.exports = router;
