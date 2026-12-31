'use strict';
/** Route wiring for the cross-border mobile endpoints (customer / transporter / driver apps). Logic lives in services/CrossBorderApp. */
const { ApiError, ok } = require('../utils/apiResponse');
const A = require('../services/CrossBorderApp');
const { sequelize } = require('../models');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const body = (req) => req.body || {};
const idemKey = (req) => body(req).idempotency_key || req.get('Idempotency-Key') || undefined;

/** Public lookups: GET /corridors, /document-requirements, /permit-types. */
function lookups(v1, wrap) {
  v1.get('/corridors', wrap(async (req, res) => ok(res, await A.corridorsList(req.query))));
  v1.get('/document-requirements', wrap(async (req, res) => ok(res, await A.documentRequirements({ corridor: req.query.corridor || req.query.corridor_id, cargo: req.query.cargo }))));
  v1.get('/permit-types', wrap(async (req, res) => ok(res, await A.permitTypes())));
}

/** Customer app. `own(req, bookingId)` resolves the signed-in customer's booking or throws 404. */
function customer(v1, authApi, wrap, FR) {
  const CA = require('../controllers/Api/CustomerAppController');
  const own = async (req, id) => { const c = await CA.customerOf(req.apiUser); const [b] = await q('SELECT id FROM bookings WHERE id = :i AND customer_id = :c', { i: id, c: c.id }); if (!b) throw new ApiError(404, 'Booking not found.'); return b; };
  const XB_KEYS = ['corridor_id', 'customs_responsibility', 'declared_value', 'declared_currency', 'consignee_tax_id', 'import_permit_ref'];
  /** PATCH booking: saves the cross-border fields; when nothing else was sent the booking is not re-submitted. */
  const bookingFields = wrap(async (req, res, next) => {
    const b = body(req); if (!XB_KEYS.some((k) => b[k] !== undefined)) return next();
    const bk = await own(req, req.params.id); const [row] = await q('SELECT status FROM bookings WHERE id = :i', { i: bk.id });
    if (['Cancelled', 'Rejected'].includes(row.status)) throw new ApiError(409, `A ${row.status} booking cannot be changed.`, {}, 'CONFLICT');
    await A.saveBookingFields(bk.id, b);
    if (Object.keys(b).every((k) => XB_KEYS.includes(k))) {
      const [x] = await q('SELECT id, number, status, corridor_id, customs_responsibility, declared_value, declared_currency, consignee_tax_id_enc, import_permit_ref FROM bookings WHERE id = :i', { i: bk.id });
      return ok(res, { ...x, consignee_tax_id: require('../services/CrossBorderFlow').mask(x.consignee_tax_id_enc), consignee_tax_id_enc: undefined, customs_responsibility: (await A.recGet('customs_responsibility', 'booking', bk.id)) || (x.customs_responsibility ? { import: x.customs_responsibility } : null), declared_value: x.declared_value != null ? Number(x.declared_value) : null }, 'Booking updated.');
    }
    return next();
  });
  v1.patch('/customer/freight/bookings/:id', authApi, bookingFields, wrap(FR.updateBooking));
  v1.patch('/bookings/:id', authApi, bookingFields, wrap(FR.updateBooking));
  v1.get('/bookings/:id/compliance-documents', authApi, wrap(async (req, res) => { await own(req, req.params.id); ok(res, await A.compliance(req.params.id, req.query.cargo)); }));
  v1.get('/bookings/:id/compliance', authApi, wrap(async (req, res) => { await own(req, req.params.id); ok(res, await A.compliance(req.params.id, req.query.cargo)); }));
  // Booking document upload (multipart: doc_code + file). Canonical path: POST /bookings/:id/compliance/documents; /bookings/:id/documents also accepts doc_code (otherwise it is the freight document upload).
  const upload = async (req, res) => { await own(req, req.params.id); ok(res, await A.uploadComplianceDoc(req.params.id, body(req), A.saveFiles(req, { scope: 'xb/booking' })), 'Document uploaded; it is now under review.', 201); };
  v1.post('/bookings/:id/compliance/documents', authApi, wrap(upload));
  v1.post('/bookings/:id/documents', authApi, (req, res, next) => (body(req).doc_code || body(req).code ? wrap(upload)(req, res, next) : wrap(FR.uploadBookingDoc)(req, res, next)));
  v1.get('/bookings/:id/extra-charges', authApi, wrap(async (req, res) => { await own(req, req.params.id); ok(res, await A.customerCharges(req.params.id)); }));
  v1.post('/extra-charges/:id/customer-decision', authApi, wrap(async (req, res) => ok(res, await A.customerDecision(req.params.id, (bid) => own(req, bid), { ...body(req), idempotency_key: idemKey(req) }), 'Decision recorded.')));
}

/** Transporter app (sec = authenticated partner route; r/authApi/wrap for middleware-style routes). */
function partner(sec, r, authApi, wrap, H) {
  const T = async (req) => (await H.partnerOf(req)).id;
  sec('get', '/partner/corridors', async (req, res) => ok(res, await A.partnerCorridors(await T(req))));
  sec('post', '/partner/corridors', async (req, res) => ok(res, await A.applyCorridor(await T(req), body(req).corridor_id), 'Corridor submitted for approval.', 201));
  sec('get', '/partner/permits', async (req, res) => ok(res, await A.providerPermits(await T(req))));
  sec('post', '/partner/permits', async (req, res) => ok(res, await A.addProviderPermit(await T(req), body(req), A.saveFiles(req, { scope: 'xb/permit' })), 'Permit saved.', 201));
  sec('get', '/partner/vehicles/:id/permits', async (req, res) => ok(res, await A.vehiclePermits(await T(req), req.params.id)));
  sec('post', '/partner/vehicles/:id/permits', async (req, res) => ok(res, await A.addVehiclePermit(await T(req), req.params.id, body(req), A.saveFiles(req, { scope: 'xb/permit' })), 'Vehicle permit saved.', 201));
  sec('get', '/partner/drivers/:id/travel-documents', async (req, res) => ok(res, await A.driverDocs(await T(req), req.params.id)));
  sec('post', '/partner/drivers/:id/travel-documents', async (req, res) => ok(res, await A.addDriverDoc(await T(req), req.params.id, body(req), A.saveFiles(req, { scope: 'xb/travel' })), 'Travel document saved.', 201));
  sec('get', '/partner/jobs/:id/legs', async (req, res) => ok(res, await A.legsOfJob(await T(req), req.params.id)));
  sec('post', '/partner/legs/:id/assignments', async (req, res) => ok(res, await A.legAssignment(await T(req), req.params.id, body(req)), 'Assignment updated.'));
  sec('get', '/partner/legs/:id/available-resources', async (req, res) => ok(res, await A.availableResources(await T(req), req.params.id)));
  sec('post', '/partner/legs/:id/handover-plan', async (req, res) => ok(res, await A.planHandover(await T(req), req.params.id, body(req)), 'Handover planned.', 201));
  sec('get', '/partner/legs/:id/handover', async (req, res) => ok(res, await A.legHandover(await T(req), req.params.id)));
  sec('post', '/partner/legs/:id/extra-charges', async (req, res) => ok(res, await A.legExtraCharge(await T(req), req.params.id, body(req), A.saveFiles(req, { scope: 'xb/charge' }), idemKey(req)), 'Extra charge submitted for approval.', 201));
  sec('get', '/partner/legs/:id/extra-charges', async (req, res) => ok(res, await A.legExtraCharges(await T(req), req.params.id)));
  sec('get', '/partner/earnings/legs', async (req, res) => ok(res, await A.legPayouts(await T(req))));
  // Quote on a load: accept the cross-border fields; the extras are stored against the created quote.
  r.post('/partner/opportunities/:id/quotes', authApi, wrap(async (req, res, next) => {
    const b = body(req); const xb = ['execution_pattern', 'relay_handover_point', 'partner_transporter', 'freight', 'border_fees', 'transit_fees', 'tolls', 'brokerage', 'permit_costs', 'insurance_cost', 'waiting_rate_per_day', 'free_days_per_border', 'transit_days', 'border_dwell_days', 'validity_date'];
    if (!xb.some((k) => b[k] !== undefined)) return next();
    const n = A.normalizeQuote(b); const extras = n.xb_extras; delete n.xb_extras; req.body = { ...b, amount: n.amount ?? b.amount, currency: n.currency ?? b.currency, validity_days: b.validity_days || (b.validity_date ? Math.max(1, Math.ceil((new Date(b.validity_date) - new Date()) / 864e5)) : undefined), eta_days: b.eta_days || b.transit_days };
    const json = res.json.bind(res); res.json = (out) => { if (out && out.success && out.data && out.data.id) A.recSet('quote_extras', 'bid', out.data.id, extras).catch(() => {}); return json(out); };
    next();
  }));
}

/** Driver app (trip id = assignment id). */
function driver(sec, H) {
  const trip = async (req) => { const a = await H.asg(req); if (!a.shipment_id) throw new ApiError(422, 'This trip has no shipment.'); return a; };
  const xbTrip = async (req) => { const a = await trip(req); if (!(await A.isCrossBorder(a.shipment_id))) throw new ApiError(409, 'This trip has no border crossing.', { cross_border: false }, 'NOT_CROSS_BORDER'); return a; };
  sec('get', '/trips/:id/border-events', async (req, res) => ok(res, await A.borderEvents((await trip(req)).shipment_id)));
  sec('post', '/trips/:id/border-events', async (req, res) => { const a = await xbTrip(req); const r = await A.recordBorderEvent(a.shipment_id, { ...body(req), idempotency_key: idemKey(req) }, await H.stateOf(a)); ok(res, r.event, r.duplicate ? 'Event already recorded.' : 'Border event recorded.', r.duplicate ? 200 : 201); });
  sec('post', '/trips/:id/border-events/evidence', async (req, res) => { await trip(req); const f = A.saveFiles(req, { optional: false, scope: 'xb/border' }); ok(res, { files: f.map(({ ref, name, size }) => ({ ref, name, size })), evidence: f.map((x) => x.ref) }, 'Evidence uploaded.', 201); });
  sec('get', '/trips/:id/cross-border-checklist', async (req, res) => ok(res, await A.checklistGet((await xbTrip(req)).shipment_id)));
  sec('post', '/trips/:id/cross-border-checklist', async (req, res) => ok(res, await A.checklistSave((await xbTrip(req)).shipment_id, body(req), A.saveFiles(req, { scope: 'xb/checklist' })), 'Checklist item saved.', 201));
  sec('post', '/trips/:id/customs-release', async (req, res) => ok(res, await A.customsRelease((await xbTrip(req)).shipment_id, body(req), A.saveFiles(req, { scope: 'xb/release' })), 'Customs release submitted.', 201));
  sec('get', '/legs/:id/handover-code', async (req, res) => { await H.driverOf(req); ok(res, await A.driverHandoverCode(req.driver.id, req.params.id)); });
  sec('get', '/legs/:id/handover', async (req, res) => { await H.driverOf(req); ok(res, await A.driverHandoverGet(req.driver.id, req.params.id)); });
  sec('post', '/legs/:id/handover', async (req, res) => { await H.driverOf(req); ok(res, await A.driverHandoverPost(req.driver.id, req.params.id, body(req)), 'Handover recorded.'); });
}
/** Gate: delivery proof is refused on a cross-border trip until customs release is saved. Returns an ApiError to throw, or null. */
async function podGate(H, req) { const a = await H.asg(req); if (a.shipment_id && await A.isCrossBorder(a.shipment_id) && !(await A.customsReleased(a.shipment_id))) return new ApiError(409, 'Proof of delivery is blocked until the office verifies the customs release.', {}, 'CUSTOMS_RELEASE_REQUIRED'); return null; }

module.exports = { lookups, customer, partner, driver, podGate };
