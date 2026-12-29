'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const k = require('../utils/serviceKit');
const php = require('../utils/compat');
const { Op, literal } = require('sequelize');
const models = require('../models');

const MORPH = 'App\\Models\\';
/** Model::getMorphClass() (Laravel default: the fully qualified class name; no morph map is registered) */
const morphClass = (m) => MORPH + (typeof m === 'string' ? m : m.constructor.name);

/**
 * The order-to-cash chain as explicit, transactional operations:
 *   Customer → Booking → (approve) Shipment → (dispatch) Vehicle+Driver → Tracking → Delivery → Invoice
 * Both the dedicated endpoints and the generic list/edit screens go through here,
 * so a rule is enforced once no matter where the change is made.
 *
 * Every method that writes accepts an optional trailing `tx` (open Sequelize transaction) so it can join the
 * caller's transaction (Eloquent reused the connection's current transaction implicitly).
 */
/** Only staff (users table) can be stored as the actor: customer / app-account ids are different records and would break the user_id foreign key. */
async function staffId(user, tx) {
  if (!user || !user.id) return null;
  const [r] = await models.sequelize.query('SELECT id FROM users WHERE id = :id', { replacements: { id: user.id }, type: 'SELECT', transaction: tx });
  return r ? user.id : null;
}
class Workflow {
  // ───────────── history / audit

  static async record(subject, from, to, note = null, u = null, tx = null) {
    const user = u || k.authUser();
    await models.StatusHistory.create({
      subject_type: morphClass(subject), subject_id: subject.id,
      from_status: from, to_status: to, note, user_id: await staffId(user, tx),
    }, { transaction: tx });
    if (subject.constructor.name === 'Shipment') await require('./ShipmentOps').mirrorLegacy(subject.id, from, to, note, (await staffId(user, tx)) ? user : null, tx);   // keep the Shipments timeline/audit complete for changes made through older screens
  }

  static async audit(event, page, id, tx = null) {
    const user = k.authUser();
    const req = require('../support/requestContext').request();
    const now = new Date();
    await models.sequelize.getQueryInterface().bulkInsert('action_log', [{
      user_id: await staffId(user, tx), event, label: php.ucfirst(event) + ` #${id}`,
      page, context: req && req.ip ? req.ip : null, created_at: now, updated_at: now,
    }], { transaction: tx });
  }

  static fail(msg) { return k.fail(msg); }

  // ───────────── 1. customer → booking

  static async createBooking(c, d, u = null, outer = null) {
    return k.transaction(async (t) => {
      c = await k.findOrFail(models.Customer, c.id, k.lock(t));
      c.status === 'Active' || Workflow.fail('Suspended customers cannot place new bookings.');
      // Credit control: a customer with a credit account cannot book while on hold or beyond the limit.
      const credit = (await models.sequelize.query('SELECT credit_limit, status FROM credit_accounts WHERE customer_id = :c AND deleted_at IS NULL', { replacements: { c: c.id }, type: 'SELECT', transaction: t }))[0];
      if (credit) {
        credit.status === 'On Hold' && Workflow.fail('The customer credit account is on hold. Clear the outstanding balance or contact Finance.');
        const [{ v }] = await models.sequelize.query('SELECT COALESCE(SUM(amount - paid), 0) AS v FROM invoices WHERE customer_id = :c AND deleted_at IS NULL AND paid < amount', { replacements: { c: c.id }, type: 'SELECT', transaction: t });
        Number(v) + Number(k.nn(d.amount, 0)) > Number(credit.credit_limit) && Workflow.fail('This booking would exceed the customer credit limit (' + php.number_format(credit.credit_limit) + ').');
      }
      for (const key of ['origin', 'destination']) {
        php.trim(k.str(k.nn(d[key], ''))) !== '' || Workflow.fail(php.ucfirst(key) + ' is required.');
      }
      php.mb_strtolower(php.trim(d.origin)) !== php.mb_strtolower(php.trim(d.destination)) || Workflow.fail('Pickup and delivery locations must differ.');
      require('./Relational').SERVICES.includes(k.nn(d.service, '')) || Workflow.fail('Please choose a valid service.');
      (php.isNumeric(k.nn(d.amount, null)) && Number(d.amount) >= 0) || Workflow.fail('Price must be a positive number.');
      const w = k.nn(d.weight_kg, '');
      (w === '' || (php.isNumeric(w) && Number(w) > 0)) || Workflow.fail('Weight must be greater than zero.');
      (d.pickup_date !== undefined && d.pickup_date !== null) || Workflow.fail('Pickup date is required.');
      const pickup = k.parseDay(d.pickup_date);

      const b = await models.Booking.create({
        number: 'BKG-' + (92000 + await k.maxId(models.Booking, t) + 1), customer_id: c.id,
        service: d.service, origin: php.trim(d.origin), destination: php.trim(d.destination),
        pickup_date: pickup, amount: d.amount, status: 'Pending',
        cargo_description: k.nn(d.cargo_description, null), weight_kg: w === '' ? null : w,
        pickup_address: k.nn(d.pickup_address, null), delivery_address: k.nn(d.delivery_address, null),
      }, { transaction: t });
      await Workflow.record(b, null, 'Pending', 'Booking created', u, t);
      await Workflow.audit('booking created', 'bookings', b.id, t);
      return b;
    }, outer);
  }

  // ───────────── 2. booking → shipment

  /** Approve a booking and create (once) its shipment. Safe to call repeatedly. */
  static async approveBooking(b, u = null, status = 'Approved', outer = null) {
    if (!outer && status === 'Approved') { const g = await require('./Wallets').gate(b.id); g.blocked && Workflow.fail(g.reason); }   // payment gate (ENFORCE_PAYMENT_GATE=1)
    return k.transaction(async (t) => {
      b = await k.findOrFail(models.Booking, b.id, k.lock(t));
      b.status === 'Rejected' && Workflow.fail('A rejected booking cannot be approved.');
      if (!['Approved', 'Confirmed'].includes(b.status)) {
        await Workflow.record(b, b.status, status, 'Booking approved', u, t);
        await b.update({ status, approved_at: new Date() }, { transaction: t });
      }
      let s = await models.Shipment.findOne({ where: { booking_id: b.id }, transaction: t });
      if (!s) {
        s = await models.Shipment.create({
          number: 'TRP-' + (78000 + await k.maxId(models.Shipment, t) + 1), booking_id: b.id,
          customer_id: b.customer_id, service: b.service, origin: b.origin, destination: b.destination,
          eta: k.dayjs.utc(k.ymd(b.pickup_date)).add(3, 'day').format('YYYY-MM-DD'), value: b.amount, status: 'Pending',
        }, { transaction: t });
        await Workflow.record(s, null, 'Pending', `Created from booking ${b.number}`, u, t);
        await Workflow.audit('shipment created', 'shipments', s.id, t);
        await k.dispatchEvent('BookingApproved', b, t);
      }
      return s;
    }, outer);
  }

  /** Staff decision for the older customer-freight flow. It approves the validated request but
   * leaves shipment creation for the customer's explicit quote acceptance. */
  static async approveLegacyBooking(b, u = null, outer = null) {
    return k.transaction(async (t) => {
      b = await k.findOrFail(models.Booking, b.id, k.lock(t));
      const legacy = await models.sequelize.query('SELECT scope FROM bookings WHERE id = :id', { replacements: { id: b.id }, type: 'SELECT', transaction: t });
      if (!legacy[0] || !legacy[0].scope) Workflow.fail('This booking must use the Bookings & Requests approval workflow.');
      b.status === 'Rejected' && Workflow.fail('A rejected booking cannot be approved.');
      if (!['Pending', 'Approved'].includes(b.status)) Workflow.fail(`A ${b.status} booking cannot be approved from the customer-freight review flow.`);
      if (b.status !== 'Approved') {
        await Workflow.record(b, b.status, 'Approved', 'Customer-freight booking approved; awaiting quote acceptance', u, t);
        await b.update({ status: 'Approved', approved_at: new Date() }, { transaction: t });
        await Workflow.audit('booking approved', 'bookings', b.id, t);
      }
      return b;
    }, outer);
  }

  // ───────────── 3. shipment → dispatch (allocation)

  /**
   * Shipments that can be allocated now: pending and without an active dispatch.
   * Returns Sequelize find options ({ where }) to be passed to Shipment.findAll / Domain.rows (merge order/include as needed).
   */
  static readyForDispatch() {
    const alias = models.sequelize.getQueryInterface().queryGenerator.quoteIdentifier('Shipment');
    return {
      where: {
        status: 'Pending',
        [Op.and]: literal(`NOT EXISTS (SELECT 1 FROM dispatches WHERE dispatches.shipment_id = ${alias}.id AND dispatches.status IN ('Assigned', 'Completed'))`),
      },
    };
  }

  static async dispatch(s, tr, v, dr, u = null, outer = null) {
    if (!outer && s && s.booking_id) { const g = await require('./Wallets').gate(s.booking_id); g.blocked && Workflow.fail(g.reason); }   // payment gate
    return k.transaction(async (t) => {
      s = await k.findOrFail(models.Shipment, s.id, k.lock(t));
      s.status === 'Pending' || Workflow.fail(`Shipment ${s.number} is ${s.status} and cannot be dispatched.`);
      tr = await k.findOrFail(models.Transporter, tr.id, { transaction: t });
      tr.status === 'Active' || Workflow.fail(`Transporter ${tr.name} is not active.`);
      v = await k.findOrFail(models.Vehicle, v.id, k.lock(t));
      dr = await k.findOrFail(models.Driver, dr.id, k.lock(t));
      k.sameId(v.transporter_id, tr.id) || Workflow.fail(`Vehicle ${v.plate} does not belong to ${tr.name}.`);
      v.status === 'Available' || Workflow.fail(`Vehicle ${v.plate} is ${v.status}, not available.`);
      await require('./VehicleClasses').assertFits(s.booking_id, v.id, t).catch((e) => Workflow.fail(e.message));
      dr.status === 'Available' || Workflow.fail(`Driver ${dr.name} is ${dr.status}, not available.`);

      const d = (await models.Dispatch.findOne({ where: { shipment_id: s.id }, ...k.lock(t) })) || models.Dispatch.build({ shipment_id: s.id });
      ['Assigned', 'Completed'].includes(d.isNewRecord ? null : d.status) && Workflow.fail('This shipment already has an active dispatch.');
      d.set({ vehicle_id: v.id, driver_id: dr.id, status: 'Assigned' });
      await d.save({ transaction: t });
      await v.update({ status: 'On Trip' }, { transaction: t });
      await dr.update({ status: 'On Trip' }, { transaction: t });
      await Workflow.markDispatched(d, u, t);
      return d;
    }, outer);
  }

  /** Shared tail of every allocation: stamp the dispatch, move the shipment into transit, log, notify. */
  static async markDispatched(d, u = null, tx = null) {
    const vehicle = d.vehicle_id ? await models.Vehicle.findByPk(d.vehicle_id, { paranoid: false, transaction: tx }) : null;
    const driver = d.driver_id ? await models.Driver.findByPk(d.driver_id, { paranoid: false, transaction: tx }) : null;
    const s = await models.Shipment.findByPk(d.shipment_id, { paranoid: false, transaction: tx });
    await d.update({ transporter_id: vehicle ? vehicle.transporter_id : null, dispatched_at: k.nn(d.dispatched_at, new Date()) }, { transaction: tx });
    if (s.status === 'Pending') {
      await s.update({ status: 'In Transit', dispatched_at: d.dispatched_at }, { transaction: tx });
      await Workflow.record(s, 'Pending', 'In Transit', `Dispatched with ${vehicle ? k.nn(vehicle.plate, '') : ''} / ${driver ? k.nn(driver.name, '') : ''}`, u, tx);
    }
    await Workflow.record(d, null, 'Assigned', null, u, tx);
    await Workflow.audit('shipment dispatched', 'dispatch', d.id, tx);
    await k.dispatchEvent('ShipmentDispatched', d, tx);
  }

  // ───────────── 4. tracking

  static async changeShipmentStatus(s, to, note = null, u = null, outer = null) {
    await k.transaction(async (t) => {
      s = await k.findOrFail(models.Shipment, s.id, k.lock(t));
      ['In Transit', 'Delayed'].includes(to) || Workflow.fail('Use delivery confirmation to deliver a shipment.');
      ['In Transit', 'Delayed'].includes(s.status) || Workflow.fail(`A ${s.status} shipment cannot be set to ${to}.`);
      if (s.status !== to) {
        await Workflow.record(s, s.status, to, note, u, t);
        await s.update({ status: to }, { transaction: t });
      }
    }, outer);
  }

  // ───────────── 5. delivery

  /**
   * `pod` is an uploaded file (multer object: { path | buffer, originalname, mimetype }) or null.
   * Stored on the "local" disk (storage/app/private/pod/<random>.<ext>) like UploadedFile::store('pod', 'local').
   */
  static async confirmDelivery(s, d, pod = null, u = null, outer = null) {
    const name = php.trim(k.str(k.nn(d.receiver_name, '')));
    name !== '' || Workflow.fail('Receiver name is required.');
    return k.transaction(async (t) => {
      s = await k.findOrFail(models.Shipment, s.id, k.lock(t));
      s.status === 'Delivered' && Workflow.fail(`Shipment ${s.number} is already delivered.`);
      ['In Transit', 'Delayed'].includes(s.status) || Workflow.fail(`Shipment ${s.number} has not been dispatched yet.`);
      await require('./Customs').assertDeliverable(s, s.service, 'Delivered', t);
      const podPath = pod ? Workflow.storePod(pod) : null;
      const user = u || k.authUser();
      await s.update({
        receiver_name: php.mb_substr(name, 0, 120), receiver_phone: k.nn(d.receiver_phone, null),
        pod_path: podPath, delivery_confirmed_by: user ? user.id : null,
        customer_rating: k.truthy(k.nn(d.customer_rating, null)) ? d.customer_rating : null,
      }, { transaction: t });
      await Workflow.markDelivered(s, u, `Received by ${name}`, t);
      await s.reload({ transaction: t });
      return s;
    }, outer);
  }

  /** UploadedFile::store('pod', 'local'): random 40-char name + guessed extension. Returns 'pod/<name>'. */
  static storePod(file) {
    const ext = (path.extname(file.originalname || '') || '').replace('.', '').toLowerCase()
      || ({ 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[file.mimetype] || '');
    const rand = crypto.randomBytes(30).toString('base64').replace(/[^A-Za-z0-9]/g, '').padEnd(40, 'x').slice(0, 40);
    const rel = 'pod/' + rand + (ext ? '.' + ext : '');
    const root = path.resolve(__dirname, '..', '..', 'storage', 'app', 'private');
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (file.buffer) fs.writeFileSync(dest, file.buffer);
    else if (file.path) fs.copyFileSync(file.path, dest);
    return rel;
  }

  /** Single exit to Delivered: status, timestamp, history and the delivery event (fleet release + invoicing). */
  static async markDelivered(s, u = null, note = null, tx = null) {
    const from = s.status;
    if (from !== 'Delivered') {
      await s.update({ status: 'Delivered', delivered_at: k.nn(s.delivered_at, new Date()) }, { transaction: tx });
      await Workflow.record(s, from, 'Delivered', note, u, tx);
      await Workflow.audit('shipment delivered', 'shipments', s.id, tx);
    }
    await k.dispatchEvent('ShipmentDelivered', s, tx);   // listeners are idempotent
  }

  /** Tracking trail (oldest first) for a shipment: its own changes plus its dispatch's. */
  static async tracking(s) {
    const disp = s.dispatch !== undefined && s.dispatch !== null && typeof s.dispatch === 'object'
      ? s.dispatch : await models.Dispatch.findOne({ where: { shipment_id: s.id } });
    const ids = disp ? [disp.id] : [];
    const or = [{ subject_type: morphClass(s), subject_id: s.id }];
    if (ids.length) or.push({ subject_type: morphClass('Dispatch'), subject_id: { [Op.in]: ids } });
    const hist = await models.StatusHistory.findAll({ include: [{ association: 'user' }], where: { [Op.or]: or }, order: [['id', 'ASC']] });
    return hist.map((h) => ({
      at: h.created_at ? k.dayjs.utc(h.created_at).format('YYYY-MM-DDTHH:mm:ss[+00:00]') : null,
      subject: String(h.subject_type).split('\\').pop(),
      from: h.from_status, to: h.to_status, note: h.note, by: h.user ? h.user.name : null,
    }));
  }
}

module.exports = Workflow;
