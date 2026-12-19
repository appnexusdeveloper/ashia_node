'use strict';
const { Op, QueryTypes, fn, col } = require('sequelize');
const models = require('../models');
const { sequelize, Customer, Booking, Shipment, Invoice } = models;
const k = require('../utils/serviceKit');
const php = require('../utils/compat');
const Domain = require('./Domain');

const { fail, dayjs } = k;
const mbLen = (s) => Array.from(s).length;
const tx = (t, o = {}) => ({ ...o, transaction: t });

/**
 * Real relational backing for the core order-to-cash chain:
 * Customer -> Booking -> Shipment -> Invoice.
 * Presents rows in the same column order the generic list/table UI already uses,
 * and enforces the business rules between the entities.
 *
 * Writers take an optional trailing open transaction (`outer`) and thread it through every query.
 */
class Relational {
  // `delayed` is a read-only report over the same shipments table (late or flagged-delayed active shipments), not a separate register.
  static get MODELS() { return { customers: Customer, bookings: Booking, shipments: Shipment, invoices: Invoice, delayed: Shipment }; }

  static handles(ds) {
    return Object.prototype.hasOwnProperty.call(Relational.MODELS, ds);
  }

  /** Column indexes that are computed / auto-generated and not editable. */
  static readonly(ds) {
    return ({ customers: [4, 5], bookings: [0], shipments: [0], invoices: [0, 5, 6], delayed: [0, 1, 2, 3, 4, 5, 6] })[ds] || [];
  }

  /** Column index => allowed values, loaded from the database where relevant. */
  static async options(ds) {
    const cust = async () => (await Customer.findAll({ where: { status: 'Active' }, order: [['name', 'ASC']], attributes: ['name'] })).map((c) => c.name).filter((n, i, all) => all.indexOf(n) === i);
    switch (ds) {
      case 'customers': return { 6: Relational.KYC, 7: Relational.CUSTOMER_STATUS };
      case 'bookings': return { 1: await cust(), 2: Relational.SERVICES, 6: Relational.BOOKING_STATUS };
      case 'shipments': return { 1: await cust(), 3: Relational.SHIPMENT_SERVICES, 4: Relational.SHIPMENT_STATUS };
      case 'invoices': return { 1: await cust() };
      default: return {};
    }
  }

  // ───────────── read

  static async table(ds) {
    await Relational.ensureSeeded();
    const d = (v) => (v ? k.fmtMdY(v) : '—');
    const M = Relational.MODELS[ds];
    const order = [['id', 'DESC']];
    const inc = [{ association: 'customer', paranoid: false }];
    const rows = [];
    const ids = [];
    if (ds === 'delayed') return Relational.delayedTable();
    switch (ds) {
      case 'customers': {
        const list = await Domain.rows(M, { order });
        const cid = list.map((m) => m.id);
        const shipCount = {}; const invSum = {};
        if (cid.length) {
          for (const r of await Shipment.findAll({ attributes: ['customer_id', [fn('COUNT', col('id')), 'c']], where: { customer_id: { [Op.in]: cid } }, group: ['customer_id'], raw: true })) shipCount[r.customer_id] = parseInt(r.c, 10);   // withCount('shipments')
          for (const r of await Invoice.findAll({ attributes: ['customer_id', [fn('SUM', col('amount')), 's']], where: { customer_id: { [Op.in]: cid } }, group: ['customer_id'], raw: true })) invSum[r.customer_id] = r.s;   // withSum('invoices', 'amount')
        }
        for (const m of list) {
          rows.push([m.name, m.code, m.phone, m.city, shipCount[m.id] || 0, parseFloat(invSum[m.id]) || 0, m.kyc_status, m.status]);
          ids.push(m.id);
        }
        break;
      }
      case 'bookings':
        for (const m of await Domain.rows(M, { order, include: inc })) {
          rows.push([m.number, m.customer.name, m.service, `${m.origin} → ${m.destination}`, d(m.pickup_date), m.amount, m.status, m.load_type || '', m.handling || '', m.offer_code || '']);
          ids.push(m.id);
        }
        break;
      case 'shipments':
        for (const m of await Domain.rows(M, { order, include: inc })) {
          rows.push([m.number, m.customer.name, `${m.origin} → ${m.destination}`, m.service, m.status, d(m.eta), m.value, m.containers || 0]);
          ids.push(m.id);
        }
        break;
      case 'invoices':
        for (const m of await Domain.rows(M, { order, include: inc })) {
          rows.push([m.number, m.customer.name, d(m.issued_on), d(m.due_on), m.amount, m.paid, m.status]);
          ids.push(m.id);
        }
        break;
    }
    return { rows, ids };
  }

  /** Active shipments that are late (past their expected delivery date), flagged Delayed, or due within a day. Columns: Shipment, Customer, Route, Delay, Reason, Risk, Driver. */
  static async delayedTable() {
    const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const ACTIVE = ['Created', 'Confirmed', 'Pending', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'On Hold', 'Delivery Attempted', 'Delayed'];
    const list = ACTIVE.map((s) => `'${s}'`).join(', ');
    const sql = `SELECT s.id, s.number, c.name AS customer, s.origin, s.destination, s.status, s.eta, d.name AS driver,
      (SELECT h.remarks FROM shipment_status_history h WHERE h.shipment_id = s.id AND h.to_status = 'Delayed' ORDER BY h.id DESC LIMIT 1) AS reason
      FROM shipments s LEFT JOIN customers c ON c.id = s.customer_id LEFT JOIN drivers d ON d.id = s.driver_id
      WHERE s.deleted_at IS NULL AND s.status IN (${list}) AND (s.status = 'Delayed' OR s.eta <= :tomorrow)
      ORDER BY s.eta ASC, s.id DESC`;
    const rows = []; const ids = []; const today = day(0);
    for (const r of await Domain.rows({ sql, replacements: { tomorrow: day(1) } })) {
      const eta = r.eta ? new Date(r.eta).toISOString().slice(0, 10) : null;
      const late = eta ? Math.round((Date.parse(today) - Date.parse(eta)) / 86400000) : 0;
      const delay = late > 0 ? `${late} d late` : (r.status === 'Delayed' ? 'Flagged delayed' : 'Due within 24h');
      const reason = r.reason || (late > 0 ? 'Past expected delivery date' : (r.status === 'Delayed' ? 'Flagged by operations' : 'Due within 24 hours'));
      const risk = late >= 3 ? 'Critical' : (late >= 1 ? 'High' : (r.status === 'Delayed' ? 'Medium' : 'At Risk'));
      rows.push([r.number, r.customer || '—', `${r.origin || '—'} → ${r.destination || '—'}`, delay, reason, risk, r.driver || '—']); ids.push(r.id);
    }
    return { rows, ids };
  }

  // ───────────── write (create when id is null)

  static async save(ds, id, f, outer = null) {
    if (ds === 'delayed') fail('Delayed shipments are derived from the shipments list. Change the shipment itself instead.');
    await Relational.ensureSeeded();
    return k.transaction(async (t) => {
      switch (ds) {
        case 'customers': return Relational.saveCustomer(id, f, t);
        case 'bookings': return Relational.saveBooking(id, f, t);
        case 'shipments': return Relational.saveShipment(id, f, t);
        case 'invoices': return Relational.saveInvoice(id, f, t);
      }
      throw new Error(`Unhandled match case ${ds}`);
    }, outer);
  }

  static async delete(ds, id, outer = null) {
    if (ds === 'delayed') fail('Delayed shipments are derived from the shipments list and cannot be deleted here.');
    await k.transaction(async (t) => {
      const m = await k.findOrFail(Relational.MODELS[ds], id, tx(t));
      let blocked = null;
      switch (ds) {
        case 'customers':
          blocked = ((await Booking.count(tx(t, { where: { customer_id: m.id } }))) > 0 || (await Invoice.count(tx(t, { where: { customer_id: m.id } }))) > 0)
            ? 'This customer has bookings or invoices. Suspend the account instead of deleting it.' : null;
          break;
        case 'bookings':
          blocked = (await Shipment.count(tx(t, { where: { booking_id: m.id } }))) > 0 ? 'This booking already has a shipment and cannot be deleted.' : null;
          break;
        case 'shipments':
          blocked = (await Invoice.count(tx(t, { where: { shipment_id: m.id } }))) > 0 ? 'This shipment has been invoiced and cannot be deleted.' : null;
          break;
        case 'invoices':
          blocked = (Number(m.paid) > 0 || (await models.Payment.count(tx(t, { where: { invoice_id: m.id } }))) > 0) ? 'Invoices with payments cannot be deleted.' : null;
          break;
      }
      if (blocked) {
        fail(blocked);
      }
      await m.destroy(tx(t));
    }, outer);
  }

  static str(f, i, label, req = true, max = 80) {
    const v = php.trim(k.str(k.nn(f[i], '')));
    if (req && v === '') fail(`${label} is required.`);
    if (mbLen(v) > max) fail(`${label} is too long.`);
    return v === '' ? null : v;
  }

  static oneOf(f, i, label, allowed) {
    const v = Relational.str(f, i, label);
    allowed.includes(v) || fail(`${label} must be one of: ${allowed.join(', ')}.`);
    return v;
  }

  static money(f, i, label) {
    const v = k.nn(f[i], '');
    (php.isNumeric(v) && Number(v) >= 0 && Number(v) < 1e10) || fail(`${label} must be a positive number.`);
    return Number(String(v).trim());
  }

  /** Returns a 'YYYY-MM-DD' day (Carbon::parse(..)->startOfDay()), or null. */
  static date(f, i, label, req = true) {
    const v = php.trim(k.str(k.nn(f[i], '')));
    if (v === '' || v === '—') {
      req && fail(`${label} is required.`);
      return null;
    }
    try {
      return k.parseDay(v);
    } catch (e) {
      fail(`${label} is not a valid date.`);
    }
  }

  static async customer(f, i, t) {
    const c = await Customer.findOne(tx(t, { where: { name: Relational.str(f, i, 'Customer') } }));
    return c || fail('Please choose an existing customer.');
  }

  static route(f, i) {
    const parts = k.str(k.nn(f[i], '')).split('->').join('→').split('→').map((p) => php.trim(p));
    (parts.length === 2 && parts[0] !== '' && parts[1] !== '') || fail('Route must look like "Douala → Yaoundé".');
    return parts;
  }

  /** prefix . (base + (int) Model::withTrashed()->max('id') + 1) */
  static async nextNumber(M, prefix, base, t) {
    return prefix + (base + await k.maxId(M, t) + 1);
  }

  static async saveCustomer(id, f, t) {
    const m = id ? await k.findOrFail(Customer, id, tx(t)) : Customer.build();
    const code = Relational.str(f, 1, 'Customer ID', false, 20) ?? await Relational.nextNumber(Customer, 'CUS-', 10480, t);
    (await Customer.count(tx(t, { paranoid: false, where: { code, id: { [Op.ne]: m.id ?? 0 } } }))) > 0 && fail('Customer ID already exists.');
    m.set({
      name: Relational.str(f, 0, 'Customer name', true, 120), code,
      phone: Relational.str(f, 2, 'Phone', false, 40), city: Relational.str(f, 3, 'City', false),
      kyc_status: Relational.oneOf(f, 6, 'KYC', Relational.KYC), status: Relational.oneOf(f, 7, 'Status', Relational.CUSTOMER_STATUS),
    });
    await m.save(tx(t));
    return m;
  }

  static optInt(f, i, label) {
    const v = String(f[i] ?? '').trim();
    if (v === '') return 0;
    (/^\d+$/.test(v) && Number(v) < 1e6) || fail(`${label} must be a whole number.`);
    return Number(v);
  }

  static optEnum(f, i, label, list) {
    const v = String(f[i] ?? '').trim();
    if (v === '') return null;
    list.includes(v) || fail(`${label} must be one of: ${list.join(', ')}.`);
    return v;
  }

  static async offer(f, i, t) {
    const v = String(f[i] ?? '').trim().toUpperCase();
    if (v === '') return null;
    const [o] = await sequelize.query("SELECT status, valid_until FROM offers WHERE UPPER(code) = :c AND deleted_at IS NULL", { replacements: { c: v }, type: 'SELECT', transaction: t || null });
    o || fail('Unknown offer code.');
    o.status === 'Active' || fail('This offer code is not active.');
    return v;
  }

  static async saveBooking(id, f, t) {
    const Workflow = require('./Workflow');
    const m = id ? await k.findOrFail(Booking, id, tx(t)) : Booking.build();
    const was = m.status ?? null;
    const cust = await Relational.customer(f, 1, t);
    if (!id && cust.status !== 'Active') fail('Suspended customers cannot place new bookings.');
    const [o, dst] = Relational.route(f, 3);
    const status = Relational.oneOf(f, 6, 'Status', Relational.BOOKING_STATUS);
    if (id && (await Shipment.count(tx(t, { where: { booking_id: m.id } }))) > 0) {
      status === 'Rejected' && fail('A shipment already exists for this booking; it cannot be rejected.');
      !k.sameId(cust.id, m.customer_id) && fail('The customer cannot be changed once a shipment exists.');
    }
    m.set({
      number: m.number || await Relational.nextNumber(Booking, 'BKG-', 92000, t),
      customer_id: cust.id, service: Relational.oneOf(f, 2, 'Service', Relational.SERVICES),
      origin: o, destination: dst, pickup_date: Relational.date(f, 4, 'Pickup date'),
      amount: Relational.money(f, 5, 'Amount'), status,
      load_type: Relational.optEnum(f, 7, 'Load type', ['FTL', 'LTL']), handling: Relational.optEnum(f, 8, 'Handling', ['None', 'Permit', 'Escort', 'Permit + Escort']),
      offer_code: await Relational.offer(f, 9, t),
    });
    await m.save(tx(t));

    if (was !== status) {
      await Workflow.record(m, was, status, was ? null : 'Booking created', null, t);
    }
    // Workflow: an approved booking becomes a shipment (exactly once).
    if (['Approved', 'Confirmed'].includes(status)) {
      m.approved_at || await m.update({ approved_at: new Date() }, tx(t));
      await Workflow.approveBooking(m, null, status, t);
    }
    return m;
  }

  static async saveShipment(id, f, t) {
    const Workflow = require('./Workflow');
    const Customs = require('./Customs');
    const m = id ? await k.findOrFail(Shipment, id, tx(t)) : Shipment.build();
    const was = m.status ?? null;
    const cust = await Relational.customer(f, 1, t);
    const [o, dst] = Relational.route(f, 2);
    // Statuses owned by the shipment workflow (dispatch, hold, cancel...) are kept as-is when editing, but cannot be set here.
    const keep = id && m.status && !Relational.SHIPMENT_STATUS.includes(m.status) && php.trim(k.str(k.nn(f[4], ''))) === m.status;
    const wanted = php.trim(k.str(k.nn(f[4], '')));
    if (!keep && Relational.WORKFLOW_STATUS.includes(wanted)) fail(`Status "${wanted}" is set by the shipment workflow (dispatch / milestone / cancel actions), not from this form.`);
    const status = keep ? m.status : Relational.oneOf(f, 4, 'Status', Relational.SHIPMENT_STATUS);
    if (id && (await Invoice.count(tx(t, { where: { shipment_id: m.id } }))) > 0) {
      status !== 'Delivered' && fail('An invoiced shipment must stay Delivered.');
      !k.sameId(cust.id, m.customer_id) && fail('The customer cannot be changed once the shipment is invoiced.');
    }
    const service = Relational.oneOf(f, 3, 'Service', Relational.SHIPMENT_SERVICES);
    m.status !== 'Delivered' && await Customs.assertDeliverable(m, service, status, t);   // cross-border shipments need customs clearance
    m.set({
      number: m.number || await Relational.nextNumber(Shipment, 'TRP-', 78000, t),
      customer_id: cust.id, service,
      origin: o, destination: dst, eta: Relational.date(f, 5, 'ETA', false),
      value: Relational.money(f, 6, 'Value'), status,
      containers: Relational.optInt(f, 7, 'Containers'),
      delivered_at: status === 'Delivered' ? (m.delivered_at ?? new Date()) : null,
    });
    await m.save(tx(t));

    if (was !== status) {
      await Workflow.record(m, was, status, was ? null : 'Shipment created', null, t);
      status === 'Delivered' && await Workflow.markDelivered(m, null, null, t);
    } else if (status === 'Delivered') {
      await k.dispatchEvent('ShipmentDelivered', m, t);   // idempotent: frees fleet / invoices once
    }
    return m;
  }

  static async saveInvoice(id, f, t) {
    const m = id ? await k.findOrFail(Invoice, id, tx(t)) : Invoice.build();
    const amount = Relational.money(f, 4, 'Amount');
    const paid = !m.isNewRecord ? Number(m.paid) : 0.0;   // paid is computed from payments (see Billing)
    paid > amount && fail('Amount cannot be lower than the payments already received (' + paid + ').');
    const issued = Relational.date(f, 2, 'Issued date');
    const due = Relational.date(f, 3, 'Due date');
    due < issued && fail('Due date cannot be before the issue date.');   // 'YYYY-MM-DD' strings compare chronologically
    m.set({
      number: m.number || await Relational.nextNumber(Invoice, 'INV-2026-', 9000, t),
      customer_id: (await Relational.customer(f, 1, t)).id, issued_on: issued, due_on: due, amount, paid,
    });
    await m.save(tx(t));
    return m;
  }

  // ───────────── seed (once) - goes through the same workflow code as the UI

  static async ensureSeeded() {
    if (Relational._done) return;
    Relational._done = true;
    let demo;
    try { demo = !!require('../config').app.demo_seed; } catch (e) { demo = ['1', 'true', 'on', 'yes'].includes(String(process.env.ASHIA_DEMO_SEED || '').toLowerCase()); }
    if (!demo) return;   // never generate fake business records unless explicitly enabled
    const ex = await sequelize.query('SELECT 1 AS x FROM dataset_meta WHERE dataset = :d', { type: QueryTypes.SELECT, replacements: { d: 'relational_core' } });
    if (ex.length) return;
    await sequelize.query('INSERT INTO dataset_meta (dataset, seeded_at) VALUES (:d, :t)', { replacements: { d: 'relational_core', t: dayjs.utc().format('YYYY-MM-DD HH:mm:ss') } });

    const { ValidationError } = require('../validators/Validator');
    const Mock = require('../support/Mock');
    php.mt_srand(2026);
    for (const r of (await Mock.table('customers', 10)).rows) {
      await Relational.save('customers', null, [r[0], '', r[2], r[3], '', '', r[6] === 'Expired' ? 'Expired' : r[6], r[7] === 'Suspended' ? 'Suspended' : 'Active']);
    }
    const names = (await Customer.findAll({ where: { status: 'Active' }, attributes: ['name'] })).map((c) => c.name);
    const cities = ['Douala', 'Yaoundé', 'Bafoussam', 'Garoua', 'Libreville', 'Bangui', 'Kribi'];
    const flow = ['Pending', 'Under Review', 'Approved', 'Approved', 'Confirmed', 'Rejected'];
    for (let i = 0; i < 14; i++) {
      const a = cities[i % 7];
      let b = cities[(i + 2 + i % 3) % 7];
      const status = flow[i % 6];
      b === a && (b = 'Kribi');
      await Relational.save('bookings', null, [
        '', names[i % names.length], Relational.SERVICES[i % 3], `${a} → ${b}`,
        dayjs.utc(k.todayYmd()).add(i - 8, 'day').format('YYYY-MM-DD'), php.mt_rand(600, 24000), status,
      ]);
    }
    const ships = await Shipment.findAll({ order: [['id', 'ASC']], include: [{ association: 'customer', paranoid: false }] });
    for (let n = 0; n < ships.length; n++) {   // move some shipments along their lifecycle
      const s = ships[n];
      const st = ['Delivered', 'In Transit', 'Delayed', 'Delivered', 'Pending'][n % 5];
      try {
        await Relational.save('shipments', s.id, ['', s.customer.name, `${s.origin} → ${s.destination}`, s.service, st, k.ymd(s.eta), s.value]);
      } catch (e) {
        if (!(e instanceof ValidationError)) throw e;
        // e.g. cross-border shipment without customs clearance stays where it is
      }
    }
    const invs = await Invoice.findAll({ order: [['id', 'ASC']], include: [{ association: 'customer', paranoid: false }] });
    for (let n = 0; n < invs.length; n++) {      // some payments
      const inv = invs[n];
      const paid = [inv.amount, 0, Number(inv.amount) / 2][n % 3];
      await Relational.save('invoices', inv.id, ['', inv.customer.name, k.ymd(inv.issued_on), k.ymd(inv.due_on), inv.amount, paid]);
    }
  }
}

Relational.SERVICES = ['Road Freight', 'International', 'Air Freight', 'Sea Freight', 'Warehousing'];
// Shipments also carry the domestic (in-country) service; bookings do not.
Relational.SHIPMENT_SERVICES = [...Relational.SERVICES, 'Domestic'];
// Lifecycle statuses managed by the shipment workflow; shown (read-only intent) on edit so existing shipments keep their status.
Relational.WORKFLOW_STATUS = ['Created', 'Confirmed', 'Pending Pickup', 'Picked Up', 'Dispatched', 'Arrived at Hub', 'Out for Delivery', 'Delivery Attempted', 'On Hold', 'Cancelled', 'Failed'];
Relational.BOOKING_STATUS = ['Pending', 'Under Review', 'Approved', 'Confirmed', 'Rejected'];
Relational.SHIPMENT_STATUS = ['Pending', 'In Transit', 'Delayed', 'Delivered'];
Relational.KYC = ['Pending', 'Verified', 'Expired'];
Relational.CUSTOMER_STATUS = ['Active', 'Suspended'];
Relational._done = false;

module.exports = Relational;
