'use strict';
/** Admin > Shipments > Parcel & Express: queue, parcel detail with actions, hubs and settings. */
const Portal = require('../support/Portal');
const P = require('../services/ParcelFlow');
const { sequelize } = require('../models');

const BASE = '/admin/shipments/parcel-express';
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const str = (v) => String(v == null ? '' : v).trim();
const WRITERS = ['super_admin', 'operations_manager', 'dispatcher'];

module.exports = (r, auth, gate) => {
  const write = (req, res, next) => (WRITERS.includes(req.user.role) ? next() : res.status(403).render('auth/denied', { code: 403 }));
  const page = async (req, res, next) => {
    try {
      const m = await Portal.module('shipments'); if (!m) return next();
      const status = str(req.query.status); const id = Number(req.query.id) || 0;
      const rows = await q(`SELECT p.*, b.origin, b.destination, t.name transporter_name FROM parcel_orders p JOIN bookings b ON b.id=p.booking_id LEFT JOIN transporters t ON t.id=p.transporter_id ${status ? 'WHERE p.status=:s' : ''} ORDER BY p.id DESC LIMIT 200`, { s: status });
      const counts = await q('SELECT status, COUNT(*) n FROM parcel_orders GROUP BY status');
      const detail = id ? await P.view(await P.sync(await P.load(id)), 'admin') : null;
      return res.render('screens/parcel', { module: 'shipments', mod: m, slug: 'parcel-express', screen: { title: 'Parcel & Express' }, dash: null, rows, counts, status, detail, statuses: Object.keys(P.NEXT),
        hubs: await q('SELECT * FROM parcel_hubs ORDER BY city, code'), settings: await P.settings(), canWrite: WRITERS.includes(req.user.role), ok: str(req.query.ok), error: str(req.query.error) });
    } catch (e) { return next(e); }
  };
  const back = (req, res, msg, err) => res.redirect(`${BASE}?${req.params.id ? `id=${Number(req.params.id)}&` : ''}${err ? 'error' : 'ok'}=${encodeURIComponent(msg)}`);
  const post = (path, fn, msg) => r.post(`${BASE}${path}`, auth, gate, write, async (req, res, next) => {
    try { await fn(req.body || {}, req, { type: 'admin', id: req.user.id }); return back(req, res, msg); }
    catch (e) { return e.status && e.status < 500 ? back(req, res, Object.values(e.fieldErrors || {}).flat().join(' ') || e.message, true) : next(e); }
  });
  const onParcel = (path, fn, msg) => post(`/:id${path}`, async (b, req, a) => fn(await P.sync(await P.load(req.params.id)), b, a), msg);

  r.get(BASE, auth, gate, page);
  onParcel('/resolve-hold', (p, b, a) => P.resolveHold(p, b, a), 'Hold resolved.');
  onParcel('/authorize-return', (p, b, a) => P.authorizeReturn(p, a, b.note), 'Return authorised.');
  onParcel('/fallback', (p, b, a) => P.decideFallback(p, b, a), 'Fallback decision recorded.');
  onParcel('/cancel', (p, b, a) => P.cancel(p, a, str(b.note) || 'Cancelled by operations'), 'Parcel cancelled.');
  onParcel('/refunded', (p, b, a) => P.markRefunded(p, b.reference, a), 'Refund recorded.');
  onParcel('/settle-claim', (p, b, a) => P.settleClaim(p, b, a), 'Claim settled.');
  onParcel('/reopen', (p, b, a) => P.reopen(p, a, b.note), 'Parcel reopened.');
  onParcel('/reoffer', async (p, b, a) => { if (p.status !== 'PAYMENT_CONFIRMED') throw Object.assign(new Error('Only a parcel waiting for a transporter can be offered again.'), { status: 409 }); await run("UPDATE parcel_orders SET tried='[]' WHERE id=:i", { i: p.id }); await P.offerNext(await P.load(p.id)); }, 'Offered again.');
  post('/hub-scan', (b, req, a) => P.hubScan(b, a), 'Scan recorded.');
  post('/manifest', (b, req, a) => P.reconcileManifest(b.manifest_code, str(b.barcodes).split(/[\s,]+/).filter(Boolean), a), 'Manifest reconciled. Parcels not scanned are now on hold.');
  post('/settings', (b) => P.saveSettings({ ...b, hubs_enabled: b.hubs_enabled ? '1' : '0' }), 'Settings saved.');
  post('/hubs', async (b) => {
    const code = str(b.code).toUpperCase().slice(0, 20); const name = str(b.name).slice(0, 80); const city = str(b.city).slice(0, 80);
    if (!code || !name || !city) throw Object.assign(new Error('Hub code, name and city are required.'), { status: 422 });
    const t = new Date(); const v = { code, name, city, active: !!b.active, t };
    if ((await q('SELECT id FROM parcel_hubs WHERE code=:code', { code })).length) await run('UPDATE parcel_hubs SET name=:name, city=:city, active=:active, updated_at=:t WHERE code=:code', v);
    else await run('INSERT INTO parcel_hubs (code, name, city, active, created_at, updated_at) VALUES (:code,:name,:city,:active,:t,:t)', v);
  }, 'Hub saved.');
};
