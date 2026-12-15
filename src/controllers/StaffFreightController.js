'use strict';
/** Admin-side freight workflow (session auth, JSON): booking review, itemised quotation, customs clearance, shipment location events.
 *  Reuses Workflow.approveBooking / dispatch / deliver from WorkflowController; every change notifies the customer in-app. */
const { abort_unless } = require('../utils/HttpError');
const models = require('../models');
const Workflow = require('../services/Workflow');
const Access = require('../support/Access');
const { notify } = require('./Api/CustomerFreightController');

const { sequelize } = models;
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const one = async (sql, r) => (await q(sql, r))[0];
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const str = (v) => (v == null ? '' : String(v).trim());
const bad = (res, errors, code = 422) => res.status(code).json({ message: 'The given data was invalid.', errors });
const guard = (fn, mod) => async (req, res, next) => { try { abort_unless(await Access.can(req.user, mod), 403); return await fn(req, res); } catch (e) { return next(e); } };
const LINES = ['freight', 'pickup', 'packaging', 'handling', 'customs', 'insurance', 'additional', 'taxes'];
const CUSTOMS_FLOW = { Requested: ['Documents Pending', 'In Progress', 'Rejected'], 'Documents Pending': ['Requested', 'In Progress', 'Rejected'], 'In Progress': ['Documents Pending', 'Cleared', 'Rejected'], Cleared: [], Rejected: [] };

/** Smart Warehouse link: "Received at Warehouse" opens a WMS receipt (ASN) for the shipment's booking; later container info is copied onto it. Never blocks the milestone. */
async function linkWarehouse(s, m, set, req) {
  try {
    if (!s.booking_id) return null; const E = require('../services/OrderEngine');
    const has = await one('SELECT id FROM wms_receipts WHERE po_ref=(SELECT number FROM bookings WHERE id=:b) AND deleted_at IS NULL', { b: s.booking_id });
    if (!has && m !== 'Received at Warehouse') return null;
    return await E.ensureReceipt({ bookingId: s.booking_id, userId: req.user && req.user.id, warehouseId: req.body.warehouse_id, containerNo: set.container_no });
  } catch (e) { return null; }
}
const parse = (v) => { try { return typeof v === 'object' ? v || {} : JSON.parse(v || '{}'); } catch (e) { return {}; } };
const MILESTONES = ['Booking Confirmed', 'Pickup Scheduled', 'Pickup Completed', 'Received at Warehouse', 'Packaging Completed', 'Container Assigned', 'Shipment Dispatched', 'In Transit', 'Arrived at Destination', 'Customs Clearance Pending', 'Customs Clearance In Progress', 'Customs Cleared', 'Out for Delivery'];

module.exports = {
  /** POST /admin/workflow/shipments/:id/milestone {milestone, location, container_no, container_type} - forward-only; Delivered stays with the deliver endpoint. */
  milestone: guard(async (req, res) => {
    const s = await models.Shipment.findByPk(req.params.id); if (!s) return bad(res, { shipment: ['Not found.'] }, 404);
    const m = str(req.body.milestone); const i = MILESTONES.indexOf(m);
    if (i < 0) return bad(res, { milestone: ['Unknown milestone. Delivery is confirmed with the deliver action.'] });
    if (['Delivered', 'Cancelled'].includes(s.status)) return bad(res, { milestone: [`A ${s.status} shipment cannot change milestone.`] }, 409);
    const prev = (await one('SELECT milestone FROM shipments WHERE id=:i', { i: s.id })).milestone; const cur = MILESTONES.indexOf(prev || '');
    if (i <= cur) return bad(res, { milestone: [`Cannot move back from "${prev}" to "${m}".`] }, 409);
    const set = { milestone: m, updated_at: new Date() }; const loc = str(req.body.location).slice(0, 120); if (loc) set.current_location = loc;
    if (m === 'Container Assigned') { const no = str(req.body.container_no).toUpperCase(); if (!/^[A-Z]{4}[0-9]{7}$/.test(no)) return bad(res, { container_no: ['Container number must look like ABCD1234567.'] }); set.container_no = no; set.container_type = str(req.body.container_type).slice(0, 10) || null; }
    await run(`UPDATE shipments SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')} WHERE id=:id`, { ...set, id: s.id });
    await Workflow.record(s, s.status, s.status, `${m}${loc ? ' @ ' + loc : ''}${set.container_no ? ' (' + set.container_no + ')' : ''}`, req.user);
    if (s.customer_id) await notify(s.customer_id, 'shipment', 'Shipment update', `${s.number}: ${m}`, { shipment: s.number });
    const receipt = await linkWarehouse(s, m, set, req);
    res.json({ shipment: s.number, milestone: m, warehouse_receipt: receipt });
  }, 'shipments'),

  /** POST /admin/workflow/bookings/:id/review {action: reject|request_info|note, note} */
  review: guard(async (req, res) => {
    const b = await one('SELECT * FROM bookings WHERE id=:i AND deleted_at IS NULL', { i: req.params.id }); if (!b) return bad(res, { booking: ['Not found.'] }, 404);
    const action = str(req.body.action); const note = str(req.body.note).slice(0, 500);
    if (!['reject', 'request_info', 'note'].includes(action)) return bad(res, { action: ['action must be reject, request_info or note.'] });
    if (action !== 'note' && !note) return bad(res, { note: ['A note/reason is required.'] });
    if (action !== 'note' && !['Pending', 'Info Requested'].includes(b.status)) return bad(res, { status: [`A ${b.status} booking cannot be ${action === 'reject' ? 'rejected' : 'sent back for information'}.`] }, 409);
    const to = action === 'reject' ? 'Rejected' : action === 'request_info' ? 'Info Requested' : b.status;
    await run('UPDATE bookings SET status=:s, admin_note=:n, info_request=:ir, updated_at=:t WHERE id=:i', { s: to, n: note || b.admin_note, ir: action === 'request_info' ? note : b.info_request, t: new Date(), i: b.id });
    if (to !== b.status) await Workflow.record(await models.Booking.findByPk(b.id), b.status, to, note, req.user);
    if (action === 'reject') await notify(b.customer_id, 'booking', 'Booking rejected', `Booking ${b.number} was rejected: ${note}`, { booking: b.number });
    if (action === 'request_info') await notify(b.customer_id, 'booking', 'Additional information requested', `Booking ${b.number}: ${note}`, { booking: b.number });
    res.json({ booking: b.number, status: to });
  }, 'bookings'),

  /** POST /admin/workflow/bookings/:id/quotation {lines:{freight,...}, currency, valid_until, terms} */
  quotation: guard(async (req, res) => {
    const b = await one('SELECT * FROM bookings WHERE id=:i AND deleted_at IS NULL', { i: req.params.id }); if (!b) return bad(res, { booking: ['Not found.'] }, 404);
    if (['Rejected', 'Cancelled'].includes(b.status)) return bad(res, { booking: [`A ${b.status} booking cannot be quoted.`] }, 409);
    const lines = {}; let total = 0; const errs = {};
    for (const k of LINES) { const v = Number((req.body.lines || {})[k] || 0); if (!(v >= 0)) errs[`lines.${k}`] = ['Must be zero or more.']; lines[k] = v; total += v; }
    if (!(lines.freight > 0)) errs['lines.freight'] = ['Freight charges are required.'];
    let cur = (str(req.body.currency) || '').toUpperCase(); try { cur = require('../support/CurrencyRule').forBooking(b, cur).currency; } catch (e) { if (e.fieldErrors) Object.assign(errs, e.fieldErrors); else throw e; }
    const vu = str(req.body.valid_until); if (!/^\d{4}-\d{2}-\d{2}$/.test(vu) || vu < new Date().toISOString().slice(0, 10)) errs.valid_until = ['A future valid_until date (YYYY-MM-DD) is required.'];
    if (Object.keys(errs).length) return bad(res, errs);
    await run("UPDATE quotations SET deleted_at=:t, updated_at=:t WHERE booking_id=:b AND status='Under Review' AND (amount IS NULL OR amount=0)", { t: new Date(), b: b.id });   // the auto-created placeholder is replaced by this priced quotation
    await run("UPDATE quotations SET status='Superseded', updated_at=:t WHERE booking_id=:b AND status='Approved'", { t: new Date(), b: b.id });
    const [{ n }] = await q('SELECT COUNT(*) n FROM quotations'); const num = `QT-${String(7000 + Number(n) + 1)}`; const t = new Date();
    await run("INSERT INTO quotations (number, customer_id, service, route, amount, valid_until, status, booking_id, lines, currency, terms, created_at, updated_at) VALUES (:n,:c,:s,:r,:a,:v,'Approved',:b,:l,:cu,:te,:t,:t)",
      { n: num, c: b.customer_id, s: b.service, r: `${b.origin} - ${b.destination}`.slice(0, 120), a: total, v: vu, b: b.id, l: JSON.stringify(lines), cu: cur, te: str(req.body.terms).slice(0, 500) || null, t });
    await run('UPDATE bookings SET amount=:a, updated_at=:t WHERE id=:i', { a: total, t, i: b.id });
    await notify(b.customer_id, 'quote', 'Quotation received', `Quotation ${num} (${total} ${cur}) for booking ${b.number} is ready.`, { quotation: num, booking: b.number });
    res.status(201).json({ quotation: num, total, currency: cur });
  }, 'bookings'),

  /** POST /admin/workflow/customs/:id {status, charges, currency, missing_docs, notes} */
  customs: guard(async (req, res) => {
    const c = await one('SELECT * FROM customs_declarations WHERE id=:i AND deleted_at IS NULL', { i: req.params.id }); if (!c) return bad(res, { customs: ['Not found.'] }, 404);
    const set = {}; const errs = {}; const b = req.body || {};
    if (b.status !== undefined && b.status !== c.status) { if (!(CUSTOMS_FLOW[c.status] || []).includes(b.status)) errs.status = [`Cannot move customs from ${c.status} to ${b.status}.`]; else set.status = b.status; }
    if (b.charges !== undefined && b.charges !== '') { if (!(Number(b.charges) >= 0)) errs.charges = ['Charges must be zero or more.']; else { set.charges = Number(b.charges); set.currency = (str(b.currency) || c.currency || 'XAF').toUpperCase().slice(0, 3); } }
    if (b.missing_docs !== undefined) set.missing_docs = str(b.missing_docs).slice(0, 500) || null;
    if (b.notes !== undefined) set.notes = str(b.notes).slice(0, 500) || null;
    if (Object.keys(errs).length) return bad(res, errs, errs.status ? 409 : 422);
    if (!Object.keys(set).length) return bad(res, { customs: ['Nothing to update.'] });
    if (set.status === 'Cleared') set.completed_at = new Date();
    if (set.missing_docs && !set.status && ['Requested', 'In Progress'].includes(c.status)) set.status = 'Documents Pending';
    await run(`UPDATE customs_declarations SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:t WHERE id=:id`, { ...set, t: new Date(), id: c.id });
    if (c.customer_id) await notify(c.customer_id, 'customs', 'Customs clearance update', `${c.number}: ${set.status || c.status}${set.missing_docs ? ` - documents needed: ${set.missing_docs}` : ''}${set.status === 'Cleared' ? ' - clearance complete.' : ''}`, { customs: c.number });
    res.json({ number: c.number, status: set.status || c.status });
  }, 'international'),

  /** POST /admin/workflow/shipments/:id/location {location, milestone} - records a real tracking event. */
  location: guard(async (req, res) => {
    const s = await models.Shipment.findByPk(req.params.id); if (!s) return bad(res, { shipment: ['Not found.'] }, 404);
    const loc = str(req.body.location).slice(0, 120); const note = str(req.body.milestone).slice(0, 200);
    if (!loc) return bad(res, { location: ['A location is required.'] });
    await run('UPDATE shipments SET current_location=:l, updated_at=:t WHERE id=:i', { l: loc, t: new Date(), i: s.id });
    await Workflow.record(s, s.status, s.status, `${note || 'Location update'} @ ${loc}`, req.user);
    if (s.customer_id) await notify(s.customer_id, 'shipment', 'Shipment update', `${s.number}: ${note || 'Location update'} (${loc})`, { shipment: s.number });
    res.json({ shipment: s.number, location: loc });
  }, 'shipments'),
};

module.exports.CUSTOMS_FLOW = CUSTOMS_FLOW;
