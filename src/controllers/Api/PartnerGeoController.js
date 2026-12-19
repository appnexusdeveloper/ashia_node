'use strict';
/** Transporter app maps: fleet positions, depots (geofences) and geofence events. */
const H = require('./PartnerAppController');
const G = require('../../services/FleetGeo');
const { ApiError, ok } = require('../../utils/apiResponse');
const { sequelize } = require('../../models');
const E = (f, m) => new ApiError(422, 'The given data was invalid.', { [f]: [m] });
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });

function depotBody(b, cur) {
  const out = {};
  const name = b.name !== undefined ? String(b.name).trim() : cur && cur.name; if (!name) throw E('name', 'The name field is required.'); if (name.length > 120) throw E('name', 'The name may not be greater than 120 characters.'); out.name = name;
  for (const [k, max] of [['lat', 90], ['lng', 180]]) { const v = b[k] !== undefined ? b[k] : cur && cur[k]; if (v === undefined || v === null || v === '' || !Number.isFinite(Number(v))) throw E(k, `The ${k} field is required and must be a number.`); if (Math.abs(Number(v)) > max) throw E(k, `The ${k} must be between -${max} and ${max}.`); out[k] = Number(v); }
  const r = b.radius_m !== undefined && b.radius_m !== null && b.radius_m !== '' ? Number(b.radius_m) : cur ? Number(cur.radius_m) : 250;
  if (!Number.isFinite(r) || r < 25 || r > 50000) throw E('radius_m', 'The radius must be between 25 and 50000 metres.'); out.radius_m = Math.round(r);
  const TYPES = ['yard', 'hub', 'fuel', 'border', 'customer', 'parking', 'other'];
  const type = b.type !== undefined ? String(b.type).toLowerCase() : (cur && cur.type) || 'yard'; if (!TYPES.includes(type)) throw E('type', `The type must be one of: ${TYPES.join(', ')}.`); out.type = type;
  for (const [k, max] of [['address', 255], ['notes', 500]]) { const v = b[k] !== undefined ? (b[k] === null ? null : String(b[k]).trim()) : (cur ? cur[k] : null); if (v && v.length > max) throw E(k, `The ${k} may not be greater than ${max} characters.`); out[k] = v || null; }
  return out;
}

const C = {
  async positions(req, res) {
    const t = await H.partnerOf(req); const tripOf = {};
    for (const j of await H.allJobs(req)) if (j.vehicle_id && ['assigned', 'ready', ...H.MOVING].includes(j.status)) tripOf[j.vehicle_id] = j.id;
    ok(res, await G.positions(t.id, tripOf));
  },
  async depotList(req, res) { const t = await H.partnerOf(req); ok(res, (await G.depots(t.id)).map(G.depotView)); },
  async depotShow(req, res) { const t = await H.partnerOf(req); const d = await G.depotOwn(t.id, req.params.id); if (!d) throw new ApiError(404, 'Depot not found.'); ok(res, G.depotView(d)); },
  async depotCreate(req, res) {
    const t = await H.partnerOf(req); const d = depotBody(req.body || {}); const n = new Date();
    if ((await q('SELECT COUNT(*) AS c FROM partner_depots WHERE transporter_id = :t AND deleted_at IS NULL', { t: t.id }))[0].c >= 200) throw new ApiError(409, 'A transporter can have at most 200 depots.');
    await sequelize.query('INSERT INTO partner_depots (transporter_id, name, type, address, notes, lat, lng, radius_m, created_at, updated_at) VALUES (:t,:n,:ty,:ad,:no,:la,:ln,:r,:at,:at)', { replacements: { t: t.id, n: d.name, ty: d.type, ad: d.address, no: d.notes, la: d.lat, ln: d.lng, r: d.radius_m, at: n } });
    const [row] = await q('SELECT * FROM partner_depots WHERE transporter_id = :t ORDER BY id DESC LIMIT 1', { t: t.id }); ok(res, G.depotView(row), 'Depot added.', 201);
  },
  async depotUpdate(req, res) {
    const t = await H.partnerOf(req); const cur = await G.depotOwn(t.id, req.params.id); if (!cur) throw new ApiError(404, 'Depot not found.'); const d = depotBody(req.body || {}, cur);
    await sequelize.query('UPDATE partner_depots SET name=:n, type=:ty, address=:ad, notes=:no, lat=:la, lng=:ln, radius_m=:r, updated_at=:at WHERE id=:i', { replacements: { n: d.name, ty: d.type, ad: d.address, no: d.notes, la: d.lat, ln: d.lng, r: d.radius_m, at: new Date(), i: cur.id } });
    ok(res, G.depotView(await G.depotOwn(t.id, cur.id)), 'Depot updated.');
  },
  async depotDelete(req, res) { const t = await H.partnerOf(req); const cur = await G.depotOwn(t.id, req.params.id); if (!cur) throw new ApiError(404, 'Depot not found.'); await sequelize.query('UPDATE partner_depots SET deleted_at = :n WHERE id = :i', { replacements: { n: new Date(), i: cur.id } }); ok(res, {}, 'Depot deleted.'); },
  async events(req, res) { const t = await H.partnerOf(req); const rows = await G.events(t.id, req.query); const page = Math.max(1, parseInt(req.query.page, 10) || 1); const per = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20)); ok(res, { items: rows.slice((page - 1) * per, page * per), meta: { page, per_page: per, total: rows.length, last_page: Math.max(1, Math.ceil(rows.length / per)) } }); },
};
module.exports = C;
