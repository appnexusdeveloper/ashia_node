'use strict';
// Public reference endpoints (static geographic data, no auth): /api/locations/{countries,states,cities}
const router = require('express').Router();
const L = require('../services/Locations');
const G = require('../services/GeoMaster');

const ok = (res, data) => { res.set('Cache-Control', 'public, max-age=60'); res.json({ success: true, count: data.length, data }); };
const bad = (res, status, message) => res.status(status).json({ success: false, message, data: [] });

router.get('/countries', (req, res) => ok(res, G.activeCountries()));
router.get('/states', async (req, res, next) => {
  try {
    const cc = req.query.country_code || req.query.country;
    if (!cc) return bad(res, 422, 'country_code is required');
    const list = await G.states(cc);
    return list ? ok(res, list) : bad(res, 404, 'Unknown country');
  } catch (e) { return next(e); }
});
router.get('/cities', async (req, res, next) => {
  try {
    const cc = req.query.country_code || req.query.country;
    if (!cc) return bad(res, 422, 'country_code is required');
    const list = await G.cities(cc, req.query.state_code || req.query.state);
    if (list === null) return bad(res, 404, 'Unknown country');
    if (list === undefined) return bad(res, 404, 'Unknown state/region for this country');
    return ok(res, list);
  } catch (e) { return next(e); }
});
module.exports = router;
