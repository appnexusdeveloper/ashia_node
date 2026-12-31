'use strict';
/** Parcel & Express endpoints for the Customer, Transporter and Driver apps, under /api/v1. Rules live in services/ParcelFlow. */
const P = require('../services/ParcelFlow');
const { ApiError, ok } = require('../utils/apiResponse');
const { sequelize } = require('../models');
const { customerOf } = require('../controllers/Api/CustomerAppController');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const list = async (where, r, audience) => Promise.all((await q(`SELECT * FROM parcel_orders WHERE ${where} ORDER BY promised_at, id DESC LIMIT 100`, r)).map(async (p) => P.view(await P.sync(p), audience)));

module.exports = (v1, authApi, limit) => {
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const route = (m, path, fn) => v1[m](path, authApi, wrap(fn));
  const uid = (req) => (req.body || {}).event_id || req.get('Idempotency-Key');
  const files = (req, optional) => require('../controllers/Api/DriverAppController').files(req, { optional, allowed: ['png', 'jpg', 'webp', 'pdf'], field: 'photo' });

  // ── Customer ──
  const own = async (req) => { const c = await customerOf(req.apiUser); const p = await P.load(req.params.id); if (Number(p.customer_id) !== Number(c.id)) throw new ApiError(404, 'Parcel not found.'); return { p: await P.sync(p), actor: { type: 'customer', id: c.id } }; };
  const mine = (path, fn, m = 'post') => route(m, `/customer/parcels/:id${path}`, async (req, res) => { const { p, actor } = await own(req); const out = await fn(p, actor, req); return ok(res, out && out.status ? await P.view(out, 'customer') : out); });
  route('get', '/customer/parcels', async (req, res) => { const c = await customerOf(req.apiUser); return ok(res, await list('customer_id=:c', { c: c.id }, 'customer')); });
  mine('', (p) => p, 'get');
  mine('/revised-quote', (p, a, req) => P.answerRevised(p, [true, 'true'].includes((req.body || {}).approve), a));
  mine('/cancel', (p, a, req) => P.cancel(p, a, (req.body || {}).reason));
  mine('/delivery-address', (p, a, req) => P.changeAddress(p, req.body || {}, a, require('../controllers/Api/BookingFlowController').parcelDistanceKm));
  mine('/reschedule', async (p, a, req) => {
    const date = String((req.body || {}).date || '');
    if (!['ASSIGNED', 'PICKUP_FAILED', 'FAILED_ATTEMPT'].includes(p.status)) throw new ApiError(409, 'This parcel cannot be rescheduled now.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < new Date().toISOString().slice(0, 10)) throw new ApiError(422, 'The given data was invalid.', { date: ['Choose today or a later date.'] });
    await sequelize.query('UPDATE parcel_orders SET promised_at=:d, updated_at=:t WHERE id=:i', { replacements: { d: new Date(`${date}T18:00:00Z`), t: new Date(), i: p.id } });
    await sequelize.query("INSERT INTO parcel_events (parcel_id, from_status, action, actor_type, actor_id, note, conflict, created_at, updated_at) VALUES (:p,:s,'rescheduled','customer',:a,:n,:f,:t,:t)", { replacements: { p: p.id, s: p.status, a: a.id, n: date, f: false, t: new Date() } });
    return P.load(p.id);
  });
  mine('/claim', (p, a, req) => { if (!['DELIVERED', 'PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'FAILED_ATTEMPT'].includes(p.status)) throw new ApiError(409, 'A claim cannot be raised at this stage.'); const b = req.body || {}; if (p.status !== 'DELIVERED') return P.hold(p, { ...b, type: b.type || 'damaged' }, a); if (!String(b.reason || '').trim()) throw new ApiError(422, 'The given data was invalid.', { reason: ['Describe the problem.'] }); return sequelize.query("UPDATE parcel_orders SET claim_status='Open', claim_note=:n WHERE id=:i", { replacements: { n: String(b.reason).slice(0, 255), i: p.id } }).then(() => P.load(p.id)); });

  // ── Transporter ──
  const partner = async (req) => require('../controllers/Api/PartnerAppController').partnerOf(req);
  const theirs = async (req, t) => { const p = await P.load(req.params.id); if (Number(p.transporter_id) !== Number(t.id) && Number(p.offered_to) !== Number(t.id)) throw new ApiError(404, 'Parcel not found.'); return P.sync(p); };
  route('get', '/partner/parcels/opportunities', async (req, res) => { const t = await partner(req); return ok(res, await list("offered_to=:t AND status='PAYMENT_CONFIRMED' AND offer_deadline>:now", { t: t.id, now: new Date() }, 'partner')); });
  route('get', '/partner/parcels', async (req, res) => { const t = await partner(req); const s = String(req.query.status || ''); return ok(res, await list(`transporter_id=:t${s ? ' AND status=:s' : ''}`, { t: t.id, s }, 'partner')); });
  route('get', '/partner/parcels/earnings', async (req, res) => { const t = await partner(req); return ok(res, await q(`SELECT p.number, p.status, p.settlement_status, c.fare, c.commission, c.net, c.currency FROM parcel_orders p JOIN booking_commissions c ON c.booking_id=p.booking_id AND c.status='ACTIVE' WHERE p.transporter_id=:t ORDER BY p.id DESC LIMIT 100`, { t: t.id })); });
  route('get', '/partner/parcels/:id', async (req, res) => { const t = await partner(req); return ok(res, await P.view(await theirs(req, t), 'partner')); });
  /** Accept and assign several parcels to one driver run. Each parcel succeeds or fails on its own. */
  route('post', '/partner/parcels/assign', async (req, res) => {
    const t = await partner(req); const b = req.body || {}; const ids = [].concat(b.parcel_ids || []).slice(0, 50);
    if (!ids.length) throw new ApiError(422, 'The given data was invalid.', { parcel_ids: ['Choose at least one parcel.'] });
    const code = `RUN-${Number(b.driver_id) || 0}-${Date.now().toString(36).toUpperCase()}`; const assigned = []; const failed = [];
    for (const id of ids) { try { await theirs({ params: { id } }, t); assigned.push((await P.accept(id, t.id, b.driver_id, { type: 'partner', id: t.id }, code)).number); } catch (e) { if (!e.status || e.status >= 500) throw e; failed.push({ parcel_id: id, message: Object.values(e.fieldErrors || {}).flat()[0] || e.message }); } }
    return ok(res, { run_code: assigned.length ? code : null, assigned, failed });
  });
  route('post', '/partner/parcels/:id/decline', async (req, res) => { const t = await partner(req); const p = await theirs(req, t); if (Number(p.offered_to) !== Number(t.id)) throw new ApiError(409, 'This parcel is not offered to you.'); await P.release(p, t.id, { type: 'partner', id: t.id }, (req.body || {}).reason || 'Declined'); return ok(res, { declined: true }); });
  route('post', '/partner/parcels/hub-scan', async (req, res) => { const t = await partner(req); return ok(res, await P.view(await P.hubScan(req.body || {}, { type: 'partner', id: t.id }, uid(req)), 'partner')); });
  route('post', '/partner/parcels/manifest-arrival', async (req, res) => { const t = await partner(req); const b = req.body || {}; return ok(res, await P.reconcileManifest(b.manifest_code, b.barcodes, { type: 'partner', id: t.id })); });

  // ── Driver ──
  const driver = async (req) => require('../controllers/Api/DriverAppController').driverOf(req);
  const stop = (path, action, fn) => route('post', `/driver/parcels/:id/${path}`, async (req, res) => {
    const d = await driver(req); const p0 = await P.load(req.params.id); if (Number(p0.driver_id) !== Number(d.id)) throw new ApiError(404, 'Parcel not found.');
    const actor = { type: 'driver', id: d.id };
    const out = await P.once(p0.id, uid(req), actor, action, (p, key) => fn(p, req.body || {}, req, actor, key));
    return ok(res, out && out.number ? { ...(await P.view(out, 'driver')), duplicate: !!out.duplicate } : out);
  });
  route('get', '/driver/parcels/run', async (req, res) => { const d = await driver(req); return ok(res, await list("driver_id=:d AND status NOT IN ('CLOSED','CANCELLED','EXPIRED','DELIVERED','RETURNED')", { d: d.id }, 'driver')); });
  stop('pickup', 'picked_up', (p, b, req, a, k) => P.pickup(p, b, files(req, true), a, k));
  stop('pickup-failed', 'pickup_failed', (p, b, req, a, k) => P.pickupFailed(p, b, files(req, true), a, k));
  stop('out-for-delivery', 'out_for_delivery', (p, b, req, a, k) => P.startDelivery(p, a, k));
  stop('otp', 'otp_sent', (p, b, req, a) => P.sendOtp(p, a));
  stop('otp-fallback', 'otp_fallback_requested', (p, b, req, a) => P.requestFallback(p, b, files(req, true), a));
  stop('deliver', 'delivered', (p, b, req, a, k) => P.deliver(p, b, files(req, true), a, k));
  stop('failed-attempt', 'failed_attempt', (p, b, req, a, k) => P.failAttempt(p, b, files(req, true), a, k));
  stop('hold', 'hold', (p, b, req, a, k) => { if (['damaged', 'lost'].includes(b.type) && !files(req, true).length) throw new ApiError(422, 'The given data was invalid.', { photo: ['A photo is required for damaged or lost parcels.'] }); return P.hold(p, b, a, k); });
  stop('return/start', 'returning', (p, b, req, a, k) => P.move(p, 'RETURNING', a, { action: 'returning', uid: k }));
  stop('return/complete', 'returned', (p, b, req, a, k) => P.returned(p, b, files(req, true), a, k));
};
