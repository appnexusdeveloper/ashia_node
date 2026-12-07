'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { abort, abort_unless, ValidationError } = require('../utils/HttpError');
const { back, expectsJson } = require('../helpers/http');
const models = require('../models');
const { sequelize, Booking, Customer, Driver, Shipment, Transporter, Vehicle } = models;
const Relational = require('../services/Relational');
const Workflow = require('../services/Workflow');
const Marketplace = require('../services/Marketplace');
const Access = require('../support/Access');

// ---------------------------------------------------------------- tiny Laravel-style validator
const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const NUM = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const attr = (k) => k.replace(/_/g, ' ');

async function existsIn(table, col, v) {
  const [rows] = await sequelize.query(`SELECT 1 FROM "${table}" WHERE "${col}" = :v LIMIT 1`, { replacements: { v } });
  return rows.length > 0;
}

/**
 * rules: { field: [ 'required' | 'nullable' | 'string' | 'numeric' | 'integer' | 'date' | 'file'
 *                   | ['max', n] | ['min', n] | ['gt', n] | ['between', a, b] | ['in', [..]]
 *                   | ['exists', table, col] | ['mimes', [..]] ] }
 * Returns only the validated keys (like $request->validate()); files are read via getFile().
 */
async function validate(req, rules) {
  const errors = {};
  const out = {};
  const src = { ...(req.query || {}), ...(req.body || {}) };
  for (const [field, list] of Object.entries(rules)) {
    const has = (n) => list.some((r) => (Array.isArray(r) ? r[0] : r) === n);
    const arg = (n) => list.find((r) => Array.isArray(r) && r[0] === n);
    const isFile = has('file');
    let v = isFile ? getFile(req, field) : src[field];
    if (typeof v === 'string') v = v.trim();
    const fail = (m) => { (errors[field] = errors[field] || []).push(m); };
    const a = attr(field);
    if (blank(v)) {
      if (has('required')) fail(`The ${a} field is required.`);
      else if (!isFile && src[field] !== undefined) out[field] = null;
      continue;
    }
    let bad = false;
    if (isFile) {
      if (!v || typeof v !== 'object') { fail(`The ${a} field must be a file.`); continue; }
      const mimes = arg('mimes');
      if (mimes) {
        const ext = path.extname(v.originalname || '').slice(1).toLowerCase();
        if (!mimes[1].includes(ext)) { fail(`The ${a} field must be a file of type: ${mimes[1].join(', ')}.`); bad = true; }
      }
      const mx = arg('max');
      if (!bad && mx && v.size / 1024 > mx[1]) fail(`The ${a} field must not be greater than ${mx[1]} kilobytes.`);
      if (!errors[field]) out[field] = v;
      continue;
    }
    const numeric = has('numeric') || has('integer');
    if (has('string') && typeof v !== 'string') { fail(`The ${a} field must be a string.`); continue; }
    if (has('integer') && !/^[+-]?\d+$/.test(String(v))) { fail(`The ${a} field must be an integer.`); continue; }
    if (has('numeric') && !NUM.test(String(v))) { fail(`The ${a} field must be a number.`); continue; }
    if (has('date') && Number.isNaN(Date.parse(String(v)))) { fail(`The ${a} field must be a valid date.`); continue; }
    const size = numeric ? Number(v) : String(v).length;
    const unit = numeric ? '' : ' characters';
    const mn = arg('min'), mx = arg('max'), gt = arg('gt'), bt = arg('between');
    if (bt && (size < bt[1] || size > bt[2])) fail(`The ${a} field must be between ${bt[1]} and ${bt[2]}${unit}.`);
    if (mn && size < mn[1]) fail(`The ${a} field must be at least ${mn[1]}${unit}.`);
    if (mx && size > mx[1]) fail(`The ${a} field must not be greater than ${mx[1]}${unit}.`);
    if (gt && !(size > gt[1])) fail(`The ${a} field must be greater than ${gt[1]}.`);
    const inn = arg('in');
    if (inn && !inn[1].map(String).includes(String(v))) fail(`The selected ${a} is invalid.`);
    const ex = arg('exists');
    if (ex && !errors[field] && !(await existsIn(ex[1], ex[2], v))) fail(`The selected ${a} is invalid.`);
    if (!errors[field]) out[field] = v;
  }
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return out;
}

/** UploadedFile for a field: supports multer single()/any()/fields(). */
function getFile(req, name) {
  if (req.file && req.file.fieldname === name) return req.file;
  if (req.files) {
    if (Array.isArray(req.files)) return req.files.find((f) => f.fieldname === name) || null;
    if (req.files[name]) return req.files[name][0] || null;
  }
  return null;
}

async function find(Model, id) {
  const m = /^\d+$/.test(String(id)) ? await Model.findByPk(id) : null; // route model binding: 404 when missing
  abort_unless(m, 404);
  return m;
}

/** JSON endpoints for the order-to-cash workflow; business rules live in Workflow service. */
class WorkflowController {
  static async allow(req, ...modules) {
    let ok = false;
    for (const m of modules) { if (await Access.can(req.user, m)) { ok = true; break; } }
    abort_unless(ok, 403);
  }

  static async shipmentJson(s) {
    await s.reload({ include: [{ association: 'dispatch' }, { association: 'invoice' }] });
    return {
      shipment: s.number, status: s.status, booking_id: s.booking_id, dispatched_at: s.dispatched_at,
      delivered_at: s.delivered_at, invoice: s.invoice ? s.invoice.number : null,
    };
  }

  /** JSON for API callers; a redirect with a flash message for the portal's own forms. */
  static reply(req, res, json, msg, code = 200) {
    if (expectsJson(req)) return res.status(code).json(json);
    req.flash('ok', msg);
    return back(req, res);
  }

  static async storeBooking(req, res, next) {
    try {
      await WorkflowController.allow(req, 'bookings');
      const d = await validate(req, {
        customer_id: ['required', ['exists', 'customers', 'id']], service: ['required', ['in', Relational.SERVICES]],
        origin: ['required', 'string', ['max', 80]], destination: ['required', 'string', ['max', 80]], pickup_date: ['required', 'date'],
        amount: ['required', 'numeric', ['min', 0], ['max', 9999999999]], cargo_description: ['nullable', 'string', ['max', 255]],
        weight_kg: ['nullable', 'numeric', ['gt', 0]], pickup_address: ['nullable', 'string', ['max', 255]], delivery_address: ['nullable', 'string', ['max', 255]],
      });
      const b = await Workflow.createBooking(await find(Customer, d.customer_id), d, req.user);
      return WorkflowController.reply(req, res, { booking: b.number, status: b.status }, `Booking ${b.number} created.`, 201);
    } catch (e) { return next(e); }
  }

  static async approveBooking(req, res, next) {
    try {
      const booking = await find(Booking, req.params.booking);
      await WorkflowController.allow(req, 'bookings');
      const legacy = await sequelize.query('SELECT scope FROM bookings WHERE id = :id', { replacements: { id: booking.id }, type: 'SELECT' });
      const result = legacy[0] && legacy[0].scope
        ? await Workflow.approveLegacyBooking(booking, req.user)
        : await require('../services/BookingOps').approve(booking.id, req.body || {}, { user: req.user, ip: req.ip });
      await booking.reload();
      return WorkflowController.reply(req, res, { booking: booking.number, status: result.status, shipment: null, next_action: legacy[0] && legacy[0].scope ? 'Customer quote acceptance confirms this freight booking and activates its shipment.' : 'Confirm the booking in Bookings & Requests before creating a shipment.' }, `Booking ${booking.number} approved${legacy[0] && legacy[0].scope ? '; awaiting customer quote acceptance.' : '. Confirm it in Bookings & Requests before creating a shipment.'}`);
    } catch (e) { return next(e); }
  }

  static async dispatch(req, res, next) {
    try {
      const shipment = await find(Shipment, req.params.shipment);
      await WorkflowController.allow(req, 'dispatch');
      const d = await validate(req, { transporter_id: ['required', ['exists', 'transporters', 'id']], vehicle_id: ['required', ['exists', 'vehicles', 'id']], driver_id: ['required', ['exists', 'drivers', 'id']] });
      await Workflow.dispatch(shipment, await find(Transporter, d.transporter_id), await find(Vehicle, d.vehicle_id), await find(Driver, d.driver_id), req.user);
      return WorkflowController.reply(req, res, await WorkflowController.shipmentJson(shipment), `Shipment ${shipment.number} dispatched.`, 201);
    } catch (e) { return next(e); }
  }

  static async status(req, res, next) {
    try {
      const shipment = await find(Shipment, req.params.shipment);
      await WorkflowController.allow(req, 'shipments', 'dispatch');
      const d = await validate(req, { status: ['required', ['in', ['In Transit', 'Delayed']]], note: ['nullable', 'string', ['max', 255]] });
      await Workflow.changeShipmentStatus(shipment, d.status, d.note === undefined || d.note === null ? null : d.note, req.user);
      return WorkflowController.reply(req, res, await WorkflowController.shipmentJson(shipment), `Shipment ${shipment.number} marked ${d.status}.`);
    } catch (e) { return next(e); }
  }

  static async deliver(req, res, next) {
    try {
      const shipment = await find(Shipment, req.params.shipment);
      await WorkflowController.allow(req, 'shipments', 'dispatch');
      const d = await validate(req, {
        receiver_name: ['required', 'string', ['max', 120]], receiver_phone: ['nullable', 'string', ['max', 40]],
        pod: ['nullable', 'file', ['mimes', ['jpg', 'jpeg', 'png', 'pdf']], ['max', 5120]], customer_rating: ['nullable', 'integer', ['between', 1, 5]],
      });
      await Workflow.confirmDelivery(shipment, d, getFile(req, 'pod'), req.user);
      return WorkflowController.reply(req, res, await WorkflowController.shipmentJson(shipment), `Shipment ${shipment.number} delivered - invoice generated.`);
    } catch (e) { return next(e); }
  }

  static async tracking(req, res, next) {
    try {
      const shipment = await find(Shipment, req.params.shipment);
      await WorkflowController.allow(req, 'shipments', 'global-ops', 'dispatch');
      return res.json({ shipment: shipment.number, status: shipment.status, history: await Workflow.tracking(shipment) });
    } catch (e) { return next(e); }
  }

  /** Download the proof of delivery uploaded at confirmation (private disk, authorised roles only). */
  static async pod(req, res, next) {
    try {
      const shipment = await find(Shipment, req.params.shipment);
      await WorkflowController.allow(req, 'shipments', 'global-ops', 'dispatch');
      // Laravel "local" disk root = storage/app/private
      const abs = shipment.pod_path ? path.join(__dirname, '..', '..', 'storage', 'app', 'private', shipment.pod_path) : null;
      abort_unless(shipment.pod_path && abs && fs.existsSync(abs), 404, 'No proof of delivery on file.');
      const ext = path.extname(shipment.pod_path).slice(1);
      return res.download(abs, shipment.number + '-POD.' + ext);
    } catch (e) { return next(e); }
  }

  static async readyForDispatch(req, res, next) {
    try {
      await WorkflowController.allow(req, 'dispatch');
      let r = await Workflow.readyForDispatch();
      let rows;
      if (Array.isArray(r)) rows = r;
      else rows = await Shipment.findAll({ ...(r || {}), order: [['id', 'ASC']] });
      const pick = (x) => { const o = typeof x.toJSON === 'function' ? x.toJSON() : x; return { id: o.id, number: o.number, origin: o.origin, destination: o.destination, service: o.service }; };
      rows = rows.map(pick).sort((a, b) => a.id - b.id);
      return res.json(rows);
    } catch (e) { return next(e); }
  }

  // ---------------------------------------------------------------- load marketplace
  static async postLoad(req, res, next) {
    try {
      await WorkflowController.allow(req, 'marketplace');
      const d = await validate(req, { customer_id: ['required', ['exists', 'customers', 'id']], cargo: ['required', 'string', ['max', 255]], origin: ['required', 'string', ['max', 80]], destination: ['required', 'string', ['max', 80]], weight_t: ['required', 'numeric', ['gt', 0]], budget: ['required', 'numeric', ['gt', 0]], closes_at: ['nullable', 'date'], cargo_type: ['nullable', 'string', ['max', 30]], volume_m3: ['nullable', 'numeric', ['min', 0]], packaging: ['nullable', 'string', ['max', 120]], pickup_date: ['nullable', 'date'], delivery_date: ['nullable', 'date'], rate_min: ['nullable', 'numeric', ['min', 0]], rate_max: ['nullable', 'numeric', ['min', 0]], vehicle_type: ['nullable', 'string', ['max', 60]], special_instructions: ['nullable', 'string', ['max', 500]] });
      const l = await Marketplace.postLoad(await find(Customer, d.customer_id), d, req.user);
      return WorkflowController.reply(req, res, { load: l.number, status: l.status }, `Load ${l.number} published.`, 201);
    } catch (e) { return next(e); }
  }

  static async placeBid(req, res, next) {
    try {
      await WorkflowController.allow(req, 'marketplace');
      const d = await validate(req, { transporter_id: ['required', ['exists', 'transporters', 'id']], amount: ['required', 'numeric', ['gt', 0]], eta_days: ['nullable', 'integer', ['min', 1]], note: ['nullable', 'string', ['max', 255]] });
      const b = await Marketplace.placeBid(await find(models.MarketplaceLoad, req.params.load), await find(Transporter, d.transporter_id), d);
      return WorkflowController.reply(req, res, { bid: b.number, status: b.status }, `Bid ${b.number} submitted.`, 201);
    } catch (e) { return next(e); }
  }

  static async awardLoad(req, res, next) {
    try {
      await WorkflowController.allow(req, 'marketplace');
      const r = await Marketplace.award(await find(models.MarketplaceLoad, req.params.load), await find(models.MarketplaceBid, req.params.bid), req.user);
      return WorkflowController.reply(req, res, { load: r.load.number, bid: r.bid.number, booking: r.booking.number, shipment: r.shipment.number }, `Load ${r.load.number} awarded - shipment ${r.shipment.number} is ready for dispatch.`);
    } catch (e) { return next(e); }
  }

  static async rejectBid(req, res, next) {
    try {
      await WorkflowController.allow(req, 'marketplace');
      const b = await Marketplace.rejectBid(await find(models.MarketplaceBid, req.params.bid));
      return WorkflowController.reply(req, res, { bid: b.number, status: b.status }, `Bid ${b.number} rejected.`);
    } catch (e) { return next(e); }
  }

  static async registerDevice(req, res, next) {
    try {
      await WorkflowController.allow(req, 'customers');
      const d = await validate(req, { customer_id: ['required', ['exists', 'customers', 'id']], token: ['required', 'string', ['min', 8], ['max', 255]], platform: ['nullable', 'string', ['max', 12]] });
      await require('../services/Push').register(d.customer_id, d.token, d.platform);
      return WorkflowController.reply(req, res, { registered: true }, 'Device registered for push notifications.', 201);
    } catch (e) { return next(e); }
  }

  static async counterBid(req, res, next) {
    try {
      await WorkflowController.allow(req, 'marketplace');
      const d = await validate(req, { amount: ['required', 'numeric', ['gt', 0]] });
      const b = await Marketplace.counter(await find(models.MarketplaceBid, req.params.bid), d.amount);
      return WorkflowController.reply(req, res, { bid: b.number, status: b.status, rounds: b.rounds }, `Counteroffer sent on ${b.number}.`);
    } catch (e) { return next(e); }
  }

  static async cancelLoad(req, res, next) {
    try {
      await WorkflowController.allow(req, 'marketplace');
      const l = await Marketplace.cancel(await find(models.MarketplaceLoad, req.params.load));
      return WorkflowController.reply(req, res, { load: l.number, status: l.status }, `Load ${l.number} cancelled.`);
    } catch (e) { return next(e); }
  }
}

module.exports = WorkflowController;
