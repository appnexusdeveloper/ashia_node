'use strict';
// Public reference endpoints (static geographic data, no auth): /api/locations/{countries,states,cities}
const router = require('express').Router();
const L = require('../services/Locations');

const ok = (res, data) => { res.set('Cache-Control', 'public, max-age=86400'); res.json({ success: true, count: data.length, data }); };
const bad = (res, status, message) => res.status(status).json({ success: false, message, data: [] });

router.get('/countries', (req, res) => ok(res, L.countries()));
router.get('/states', (req, res) => {
  const cc = req.query.country_code || req.query.country;
  if (!cc) return bad(res, 422, 'country_code is required');
  const list = L.states(cc);
  return list ? ok(res, list) : bad(res, 404, 'Unknown country');
});
router.get('/cities', (req, res) => {
  const cc = req.query.country_code || req.query.country;
  if (!cc) return bad(res, 422, 'country_code is required');
  const list = L.cities(cc, req.query.state_code || req.query.state);
  if (list === null) return bad(res, 404, 'Unknown country');
  if (list === undefined) return bad(res, 404, 'Unknown state/region for this country');
  return ok(res, list);
});
module.exports = router;
