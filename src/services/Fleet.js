'use strict';
const { Op, fn, col } = require('sequelize');
const models = require('../models');
const { Dispatch, Driver, Shipment, Transporter, AppUser: User, Vehicle } = models;
const k = require('../utils/serviceKit');
const php = require('../utils/compat');
const Domain = require('./Domain');

const { fail, dayjs } = k;
const mbLen = (s) => Array.from(s).length;
const tx = (t, o = {}) => ({ ...o, transaction: t });
const D = (v) => dayjs(v);   // Carbon instance of a DB timestamp / date

/**
 * Real relational backing for transporters, vehicles, drivers and dispatch
 * (a dispatch ties one shipment to one vehicle + one driver).
 * Rows keep the column order the existing list screens already use.
 * Writers take an optional trailing open transaction (`outer`).
 */
class Fleet {
  static get MODELS() {
    return { transporters: Transporter, vehicles: Vehicle, drivers: Driver, vehicle_alloc: Dispatch, driver_alloc: Dispatch };
  }

  static handles(ds) {
    return Object.prototype.hasOwnProperty.call(Fleet.MODELS, ds);
  }

  /** Column indexes that are computed and not editable. */
  static readonly(ds) {
    return ({ transporters: [3, 4, 6], vehicles: [3, 6], drivers: [4, 6], vehicle_alloc: [1, 3, 4], driver_alloc: [2, 3, 4] })[ds] || [];
  }

  static async options(ds) {
    switch (ds) {
      case 'transporters': return { 7: Fleet.PARTY_STATUS };
      case 'vehicles': return {
        2: (await Transporter.findAll({ order: [['name', 'ASC']], attributes: ['name'] })).map((x) => x.name),
        7: Fleet.VEHICLE_STATUS,
      };
      case 'drivers': return { 7: Fleet.DRIVER_STATUS };
      case 'vehicle_alloc': return {
        2: (await Vehicle.findAll({ where: { status: 'Available' }, order: [['plate', 'ASC']], attributes: ['plate'] })).map((v) => v.plate),
        5: Fleet.DISPATCH_STATUS,
      };
      case 'driver_alloc': return {
        1: (await Driver.findAll({ where: { status: 'Available' }, order: [['name', 'ASC']], attributes: ['name'] })).map((d) => d.name),
        5: Fleet.DISPATCH_STATUS,
      };
      default: return {};
    }
  }

  // ───────────── read

  static async table(ds) {
    const rows = [];
    const ids = [];
    const M = Fleet.MODELS[ds];
    const order = [['id', 'DESC']];
    switch (ds) {
      case 'transporters': {
        const st = await Fleet.transporterStats();
        const list = await Domain.rows(M, { order });
        const cnt = {};   // withCount('vehicles')
        if (list.length) {
          for (const r of await Vehicle.findAll({ attributes: ['transporter_id', [fn('COUNT', col('id')), 'c']], where: { transporter_id: { [Op.in]: list.map((m) => m.id) } }, group: ['transporter_id'], raw: true })) cnt[r.transporter_id] = parseInt(r.c, 10);
        }
        for (const m of list) {
          rows.push([m.name, m.code, m.country, cnt[m.id] || 0, k.nn(st[m.id] && st[m.id].drivers, 0), php.floatval(m.rating), k.nn(st[m.id] && st[m.id].on_time, ''), m.status]);
          ids.push(m.id);
        }
        break;
      }
      case 'vehicles': {
        const util = await Fleet.utilisation();
        for (const m of await Domain.rows(M, { order, include: [{ association: 'transporter', paranoid: false }] })) {
          const d = await Dispatch.findOne({ where: { vehicle_id: m.id, status: 'Assigned' }, include: [{ association: 'driver', paranoid: false }] });
          rows.push([m.plate, m.type, m.transporter?.name ?? '', d?.driver?.name ?? '—', m.capacity, m.location, util[m.id] ?? 0, m.status]);
          ids.push(m.id);
        }
        break;
      }
      case 'drivers':
        for (const m of await Domain.rows(M, { order })) {
          const d = await Dispatch.findOne({ where: { driver_id: m.id, status: 'Assigned' }, include: [{ association: 'vehicle', paranoid: false }] });
          const trips = await Dispatch.count({ where: { driver_id: m.id, status: 'Completed' } });
          rows.push([m.name, m.code, m.phone, m.licence, d?.vehicle?.plate ?? '—', php.floatval(m.rating), trips, m.status]);
          ids.push(m.id);
        }
        break;
      case 'vehicle_alloc': {
        const Geo = require('../support/Geo');
        for (const m of await Domain.rows(M, { order, include: [{ association: 'shipment', paranoid: false }, { association: 'vehicle', paranoid: false }] })) {
          const km = Geo.roadKm(m.vehicle?.location, m.shipment.origin);
          rows.push([m.shipment.number, m.vehicle?.type ?? '—', m.vehicle?.plate ?? '', km === null || km === undefined ? '—' : `~${km} km`, '', m.status]);
          ids.push(m.id);
        }
        break;
      }
      case 'driver_alloc':
        for (const m of await Domain.rows(M, { order, include: [{ association: 'shipment', paranoid: false }, { association: 'driver', paranoid: false }] })) {
          rows.push([m.shipment.number, m.driver?.name ?? '', m.driver?.licence ?? '—', await Fleet.hoursRested(m), php.floatval(m.driver?.rating ?? 0), m.status]);
          ids.push(m.id);
        }
        break;
    }
    return { rows, ids };
  }

  // ───────────── write (create when id is null)

  static save(ds, id, f, outer = null) {
    return k.transaction(async (t) => {
      switch (ds) {
        case 'transporters': return Fleet.saveTransporter(id, f, t);
        case 'vehicles': return Fleet.saveVehicle(id, f, t);
        case 'drivers': return Fleet.saveDriver(id, f, t);
        case 'vehicle_alloc':
        case 'driver_alloc': return Fleet.saveDispatch(ds, id, f, t);
      }
      throw new Error(`Unhandled match case ${ds}`);
    }, outer);
  }

  static async delete(ds, id, outer = null) {
    await k.transaction(async (t) => {
      const m = await k.findOrFail(Fleet.MODELS[ds], id, tx(t));
      let blocked;
      switch (ds) {
        case 'transporters': blocked = (await Vehicle.count(tx(t, { where: { transporter_id: m.id } }))) > 0 ? 'This transporter still has vehicles. Remove or reassign them first.' : null; break;
        case 'vehicles': blocked = (await Dispatch.count(tx(t, { where: { vehicle_id: id } }))) > 0 ? 'This vehicle has dispatch history. Set it to Maintenance instead of deleting.' : null; break;
        case 'drivers': blocked = (await Dispatch.count(tx(t, { where: { driver_id: id } }))) > 0 ? 'This driver has dispatch history. Suspend the driver instead of deleting.' : null; break;
        default: blocked = m.status === 'Assigned' ? 'Cancel the dispatch before deleting it.' : null;
      }
      blocked && fail(blocked);
      await m.destroy(tx(t));
    }, outer);
  }

  /** Called when a shipment is delivered: close its dispatch and free the vehicle and driver. */
  static async onShipmentDelivered(s, t = null) {
    const d = await Dispatch.findOne(tx(t, { where: { shipment_id: s.id, status: 'Assigned' } }));
    if (!d) {
      return;
    }
    await Fleet.free(d, t);
    await d.update({ status: 'Completed', completed_at: new Date() }, tx(t));
    const Workflow = require('./Workflow');
    await Workflow.record(d, 'Assigned', 'Completed', 'Shipment delivered', null, t);
  }

  // ───────────── derived statistics (computed from dispatch history, never typed in)

  /** Per transporter: distinct drivers who drove its vehicles, and on-time delivery % of completed trips. */
  static async transporterStats() {
    const out = {};
    const done = await Dispatch.findAll({
      where: { status: 'Completed' },
      include: [{ association: 'vehicle', paranoid: false }, { association: 'shipment', paranoid: false }],
    });
    for (const d of await Dispatch.findAll({ where: { driver_id: { [Op.ne]: null } }, include: [{ association: 'vehicle', paranoid: false }] })) {
      const tr = d.vehicle?.transporter_id;
      if (tr) {
        out[tr] = out[tr] || {};
        out[tr].drivers_set = out[tr].drivers_set || {};
        out[tr].drivers_set[d.driver_id] = true;
      }
    }
    for (const d of done) {
      const tr = d.vehicle?.transporter_id;
      if (!tr || !d.shipment?.delivered_at || !d.shipment.eta) continue;
      out[tr] = out[tr] || {};
      out[tr].trips = (out[tr].trips || 0) + 1;
      out[tr].ok = (out[tr].ok || 0) + (!D(d.shipment.delivered_at).isAfter(D(d.shipment.eta).endOf('day')) ? 1 : 0);
    }
    for (const tr of Object.keys(out)) {
      const o = out[tr];
      out[tr].drivers = Object.keys(o.drivers_set || {}).length;
      out[tr].on_time = o.trips ? Math.trunc(php.round(o.ok / o.trips * 100)) : '';
    }
    return out;
  }

  /** Hours the driver rested before this dispatch began (since their previous completed trip); capped at 48 h+. */
  static async hoursRested(d) {
    if (!d.driver_id) {
      return '—';
    }
    const prev = await Dispatch.findOne({
      where: { driver_id: d.driver_id, id: { [Op.ne]: d.id }, status: 'Completed', updated_at: { [Op.lte]: d.created_at } },
      order: [['updated_at', 'DESC']],
    });
    if (!prev) {
      return '—';
    }
    const h = Math.floor(D(d.created_at).diff(D(prev.updated_at), 'hour', true));
    return h >= 48 ? '48 h+' : h + ' h';
  }

  /** Per vehicle: share of the last 30 days spent on a dispatch (open dispatches run until now). */
  static async utilisation() {
    const now = dayjs();
    const from = now.subtract(30, 'day');
    const secs = {};
    for (const d of await Dispatch.findAll({ where: { vehicle_id: { [Op.ne]: null }, status: { [Op.in]: ['Assigned', 'Completed'] } } })) {
      const c = D(d.created_at);
      const a = c.isAfter(from) ? c : from;                                  // created_at->max($from)
      const b = d.status === 'Completed' ? D(d.updated_at) : now;
      if (b.isAfter(a)) secs[d.vehicle_id] = (secs[d.vehicle_id] || 0) + b.diff(a) / 1000;   // diffInSeconds
    }
    const out = {};
    for (const v of Object.keys(secs)) out[v] = Math.trunc(Math.min(100, php.round(secs[v] / (30 * 86400) * 100)));
    return out;
  }

  // ───────────── helpers

  static str(f, i, label, req = true, max = 80) {
    const v = php.trim(k.str(k.nn(f[i], '')));
    if (req && v === '') fail(`${label} is required.`);
    if (mbLen(v) > max) fail(`${label} is too long.`);
    return v === '' ? null : v;
  }

  static oneOf(f, i, label, allowed) {
    const v = Fleet.str(f, i, label);
    allowed.includes(v) || fail(`${label} must be one of: ${allowed.join(', ')}.`);
    return v;
  }

  static rating(f, i) {
    let v = k.nn(f[i], 0);
    v = v === '' ? 0 : v;
    (php.isNumeric(v) && Number(v) >= 0 && Number(v) <= 5) || fail('Rating must be between 0 and 5.');
    return php.round(Number(String(v).trim()), 1);
  }

  static async code(M, prefix, base, given, m, t) {
    if (given && given !== '0') {   // PHP truthiness: '0' is falsy
      (await M.count(tx(t, { paranoid: false, where: { code: given, id: { [Op.ne]: m?.id ?? 0 } } }))) > 0 && fail('ID already exists.');
      return given;
    }
    return prefix + (base + await k.maxId(M, t) + 1);
  }

  static async free(d, t = null) {
    await Vehicle.update({ status: 'Available' }, tx(t, { where: { id: d.vehicle_id, status: 'On Trip' } }));
    await Driver.update({ status: 'Available' }, tx(t, { where: { id: d.driver_id, status: 'On Trip' } }));
  }

  static async saveTransporter(id, f, t) {
    const m = id ? await k.findOrFail(Transporter, id, tx(t)) : Transporter.build();
    const name = Fleet.str(f, 0, 'Transporter name', true, 120);
    (await Transporter.count(tx(t, { paranoid: false, where: { name, id: { [Op.ne]: m.id ?? 0 } } }))) > 0 && fail('A transporter with this name already exists.');
    m.set({
      name, code: await Fleet.code(Transporter, 'TRN-', 20140, Fleet.str(f, 1, 'ID', false, 20), m, t),
      country: Fleet.str(f, 2, 'Country', false, 60), rating: Fleet.rating(f, 5),
      status: Fleet.oneOf(f, 7, 'Status', Fleet.PARTY_STATUS),
    });
    await m.save(tx(t));
    return m;
  }

  static async saveVehicle(id, f, t) {
    const m = id ? await k.findOrFail(Vehicle, id, tx(t)) : Vehicle.build();
    const plate = Fleet.str(f, 0, 'Plate', true, 20).toUpperCase();
    (await Vehicle.count(tx(t, { paranoid: false, where: { plate, id: { [Op.ne]: m.id ?? 0 } } }))) > 0 && fail('A vehicle with this plate already exists.');
    const owner = Fleet.str(f, 2, 'Owner');
    const tr = (await Transporter.findOne(tx(t, { where: { name: owner } }))) || fail('Please choose an existing transporter as owner.');
    const status = Fleet.oneOf(f, 7, 'Status', Fleet.VEHICLE_STATUS);
    // "On Trip" is controlled by dispatch only.
    if (status === 'On Trip' && m.status !== 'On Trip') fail('A vehicle becomes "On Trip" only through dispatch.');
    if (m.status === 'On Trip' && status !== 'On Trip') fail('This vehicle is on an active dispatch. Cancel or complete the dispatch first.');
    m.set({
      plate, type: Fleet.str(f, 1, 'Type', true, 60), transporter_id: tr.id,
      capacity: Fleet.str(f, 4, 'Capacity', false, 40), location: Fleet.str(f, 5, 'Location', false), status,
    });
    await m.save(tx(t));
    return m;
  }

  static async saveDriver(id, f, t) {
    const m = id ? await k.findOrFail(Driver, id, tx(t)) : Driver.build();
    const password = String(k.nn(f[8], ''));
    if (password && password.length < 8) fail('Driver app password must be at least 8 characters.');
    const status = Fleet.oneOf(f, 7, 'Status', Fleet.DRIVER_STATUS);
    if (status === 'On Trip' && m.status !== 'On Trip') fail('A driver becomes "On Trip" only through dispatch.');
    if (m.status === 'On Trip' && status !== 'On Trip') fail('This driver is on an active dispatch. Cancel or complete the dispatch first.');
    m.set({
      name: Fleet.str(f, 0, 'Driver name', true, 120), code: await Fleet.code(Driver, 'DRV-', 30480, Fleet.str(f, 1, 'ID', false, 20), m, t),
      phone: Fleet.str(f, 2, 'Phone', false, 40), licence: Fleet.str(f, 3, 'Licence', false, 60),
      rating: Fleet.rating(f, 5), status,
    });
    await m.save(tx(t));
    if (password) {
      const rawPhone = Fleet.str(f, 2, 'Phone', true, 40);
      const phone = (rawPhone.startsWith('+') ? '+' : '') + rawPhone.replace(/\D/g, '');
      if (!/^\+?\d{8,15}$/.test(phone)) fail('Enter a valid 8 to 15 digit mobile number for Driver app access.');
      let account = m.user_id ? await User.findByPk(m.user_id, tx(t)) : await User.findOne(tx(t, { where: { phone } }));
      if (account && account.account_type !== 'driver' && account.role !== 'driver') fail('This phone number is already used by a non-driver app account.');
      if (account) {
        const other = await Driver.findOne(tx(t, { where: { user_id: account.id, id: { [Op.ne]: m.id } } }));
        if (other) fail('This app account is already linked to another driver.');
        const phoneOwner = await User.findOne(tx(t, { where: { phone, id: { [Op.ne]: account.id } } }));
        if (phoneOwner) fail('This phone number is already used by another app account.');
        await account.update({ name: m.name, phone, password }, tx(t));
      } else {
        const digits = phone.replace(/\D/g, '');
        account = await User.create({ name: m.name, phone, email: `${digits}@phone.ashia.local`, password, role: 'driver', account_type: 'driver', is_active: true, partner_status: 'pending' }, tx(t));
      }
      await m.update({ user_id: account.id }, tx(t));
    }
    return m;
  }

  static async saveDispatch(ds, id, f, t) {
    const Workflow = require('./Workflow');
    const d = id ? await k.findOrFail(Dispatch, id, tx(t)) : Dispatch.build();
    if (!id) {
      const s = (await Shipment.findOne(tx(t, { where: { number: Fleet.str(f, 0, 'Job (shipment no.)') } }))) || fail('Shipment not found.');
      s.status === 'Delivered' && fail('This shipment is already delivered.');
      (await Dispatch.count(tx(t, { where: { shipment_id: s.id } }))) > 0 && fail('This shipment already has a dispatch. Edit that one instead.');
      d.shipment_id = s.id;
    }
    d.status === 'Completed' && fail('This dispatch is completed and cannot be changed.');
    const status = Fleet.oneOf(f, 5, 'Status', Fleet.DISPATCH_STATUS);
    if (!d.isNewRecord && d.status === 'Assigned') {
      await Fleet.free(d, t);   // resources are re-checked and re-taken below
    }
    if (ds === 'vehicle_alloc') {
      const plate = Fleet.str(f, 2, 'Vehicle', false, 20);
      d.vehicle_id = plate ? ((await Vehicle.findOne(tx(t, { where: { plate: plate.toUpperCase() } }))) || fail('Vehicle not found.')).id : null;
    } else {
      const name = Fleet.str(f, 1, 'Driver', false, 120);
      d.driver_id = name ? ((await Driver.findOne(tx(t, { where: { name } }))) || fail('Driver not found.')).id : null;
    }
    if (status === 'Assigned') {
      (d.vehicle_id && d.driver_id) || fail('Assign both a vehicle and a driver before setting the status to Assigned.');
      const v = await k.findOrFail(Vehicle, d.vehicle_id, tx(t));
      const dr = await k.findOrFail(Driver, d.driver_id, tx(t));
      v.status === 'Available' || fail(`Vehicle ${v.plate} is ${v.status}, not available.`);
      dr.status === 'Available' || fail(`Driver ${dr.name} is ${dr.status}, not available.`);
      await v.update({ status: 'On Trip' }, tx(t));
      await dr.update({ status: 'On Trip' }, tx(t));
    }
    const was = d.isNewRecord ? null : d.status;   // getOriginal('status'): the attribute is untouched until the next line
    d.status = status;
    await d.save(tx(t));
    if (status === 'Assigned') {
      await Workflow.markDispatched(d, null, t);
    } else if (was !== status && was) {
      await Workflow.record(d, was, status, null, null, t);
    }
    return d;
  }
}

Fleet.PARTY_STATUS = ['Active', 'Pending', 'Suspended'];
Fleet.VEHICLE_STATUS = ['Available', 'On Trip', 'Maintenance', 'Assigned', 'Active', 'Under Maintenance', 'Compliance Hold', 'Suspended', 'Inactive', 'Retired', 'Pending Registration', 'Under Verification'];
Fleet.DRIVER_STATUS = ['Available', 'On Trip', 'On Leave', 'Suspended'];
Fleet.DISPATCH_STATUS = ['Pending', 'Assigned', 'Cancelled'];

module.exports = Fleet;
