'use strict';
/** Transporter scoping for Driver Administration. A user with users.scope_transporter_id only reaches that transporter's drivers and records. */
const { sequelize } = require('../../models');
const one = async (sql, r) => (await sequelize.query(sql, { replacements: r, type: 'SELECT' }))[0] || null;

const OWNER = { // path segment -> how to find the owning transporter of /segment/:id
  drivers: 'SELECT transporter_id t FROM drivers WHERE id = :id',
  applications: 'SELECT transporter_id t FROM driver_applications WHERE id = :id',
  licences: 'SELECT d.transporter_id t FROM driver_licences x JOIN drivers d ON d.id = x.driver_id WHERE x.id = :id',
  documents: 'SELECT d.transporter_id t FROM driver_document_records x JOIN drivers d ON d.id = x.driver_id WHERE x.id = :id',
  shifts: 'SELECT d.transporter_id t FROM driver_shifts x JOIN drivers d ON d.id = x.driver_id WHERE x.id = :id',
  leaves: 'SELECT d.transporter_id t FROM driver_leaves x JOIN drivers d ON d.id = x.driver_id WHERE x.id = :id',
  incidents: 'SELECT d.transporter_id t FROM driver_safety_incidents x JOIN drivers d ON d.id = x.driver_id WHERE x.id = :id',
  suspensions: 'SELECT d.transporter_id t FROM driver_suspensions x JOIN drivers d ON d.id = x.driver_id WHERE x.id = :id',
  assignments: "SELECT d.transporter_id t FROM dispatch_assignments x JOIN drivers d ON d.id = x.ref_id WHERE x.id = :id AND x.kind = 'Driver'",
};
// Portal-wide pages with no per-transporter filter: closed to scoped users (they use the driver pages instead).
const GLOBAL = new Set(['settings', 'gps-devices', 'sweep', 'audit-logs', 'summary', 'analytics', 'performance', 'reports', 'calendar', 'availability', 'dispatch-requests', 'eligible-drivers', 'eligible-vehicles', 'incidents', 'suspensions', 'licences', 'documents', 'shifts', 'leaves', 'assignments']);

async function of(user) { if (!user) return null; const r = await one('SELECT scope_transporter_id t FROM users WHERE id = :id', { id: user.id }); return r && r.t ? Number(r.t) : null; }
const deny = (res, code, msg) => res.status(code).json({ success: false, message: msg });

/** Express middleware, mounted after auth. */
async function guard(req, res, next) {
  try {
    const tid = await of(req.user); req.user.transporter_scope = tid; if (!tid) return next();
    const parts = req.path.split('/').filter(Boolean); const seg = parts[0]; const rid = /^\d+$/.test(parts[1] || '') ? Number(parts[1]) : null;
    if (seg === 'reference') return next(); // trimmed by reference() below
    if (rid && OWNER[seg]) { const o = await one(OWNER[seg], { id: rid }); if (!o || Number(o.t) !== tid) return deny(res, 404, 'Not found.'); if (req.method !== 'GET' && req.body && req.body.transporter_id !== undefined) req.body.transporter_id = tid; return next(); }
    if (seg === 'drivers' && !rid) { // list / export / create
      if (req.method === 'GET') { req.query.transporter_id = String(tid); return next(); }
      req.body = req.body || {}; req.body.transporter_id = tid; return next();
    }
    if (seg === 'applications' && !rid) { if (req.method === 'GET') req.query.transporter_id = String(tid); else { req.body = req.body || {}; req.body.transporter_id = tid; } return next(); }
    if (GLOBAL.has(seg)) { // collection pages: allowed only for one of the user's own drivers
      const did = Number(req.query.driver_id || (req.body && req.body.driver_id) || 0);
      if (did && ['licences', 'documents', 'shifts', 'leaves', 'incidents', 'suspensions'].includes(seg)) { const o = await one(OWNER.drivers, { id: did }); if (o && Number(o.t) === tid) return next(); }
      return deny(res, 403, 'This page covers all transporters and is not available to a transporter-scoped account. Open a driver instead.');
    }
    return next();
  } catch (e) { return next(e); }
}

/** Trim reference data for a scoped user so other transporters' names and drivers are not exposed. */
function trimReference(ref, tid) {
  if (!tid) return ref;
  return { ...ref, transporters: ref.transporters.filter((x) => Number(x.id) === tid), drivers: ref.drivers.filter((x) => Number(x.transporter_id) === tid), vehicles: ref.vehicles.filter((x) => Number(x.transporter_id) === tid) };
}
module.exports = { guard, of, trimReference };
