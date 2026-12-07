'use strict';
const k = require('../utils/serviceKit');
const php = require('../utils/compat');
const { Op } = require('sequelize');
const models = require('../models');
const Domain = require('./Domain');

/**
 * Shipment complaints and damage/loss claims.
 *  complaints: [Complaint, Shipment, Customer, Category, Raised, Owner, Status]
 *  claims    : [Claim, Shipment, Claimant, Type, Claimed (USD), Assessed (USD), Insurer, Status]
 * The customer / claimant is always taken from the shipment.
 * Complaints: Open -> In Progress -> Resolved (final); Escalated can be raised from any open state.
 * Claims: Pending -> Under Review -> Approved | Rejected (final). Only Super Admin / Finance Manager
 * decide a claim and set the assessed amount.
 */
class Support {
  static MODELS = { complaints: 'Complaint', claims: 'Claim' };
  static CATEGORIES = ['Delay', 'Damage', 'Conduct', 'Billing', 'Wrong delivery'];
  static C_STATUS = ['Open', 'In Progress', 'Escalated', 'Resolved'];
  static TYPES = ['Damage', 'Loss', 'Theft', 'Delay penalty'];
  static CL_STATUS = ['Pending', 'Under Review', 'Approved', 'Rejected'];
  static DECIDERS = ['super_admin', 'finance_manager'];

  static handles(ds) { return Object.prototype.hasOwnProperty.call(Support.MODELS, ds); }

  static readonly(ds) { return [0, 2]; }

  static async options(ds) {
    const ships = async () => (await models.Shipment.findAll({ attributes: ['number'], where: { status: { [Op.ne]: 'Pending' } }, order: [['id', 'DESC']] })).map((s) => s.number);
    if (ds === 'complaints') {
      const all = (await models.Shipment.findAll({ attributes: ['number'], order: [['id', 'DESC']] })).map((s) => s.number);
      const users = (await models.User.findAll({ attributes: ['name'], where: { is_active: true }, order: [['name', 'ASC']] })).map((u) => u.name);
      return { 1: all, 3: Support.CATEGORIES, 5: users, 6: Support.C_STATUS };
    }
    return { 1: await ships(), 3: Support.TYPES, 7: Support.CL_STATUS };
  }

  static async table(ds) {
    const rows = [];
    const ids = [];
    if (ds === 'complaints') {
      for (const c of await Domain.rows(models.Complaint, { include: [{ association: 'shipment', paranoid: false }, { association: 'customer', paranoid: false }, { association: 'owner' }], order: [['id', 'DESC']] })) {
        rows.push([c.number, c.shipment.number, c.customer.name, c.category, k.fmtMdY(c.raised_on), (c.owner ? c.owner.name : null) ?? '', c.status]);
        ids.push(c.id);
      }
    } else {
      for (const c of await Domain.rows(models.Claim, { include: [{ association: 'shipment', paranoid: false }, { association: 'customer', paranoid: false }], order: [['id', 'DESC']] })) {
        rows.push([c.number, c.shipment.number, c.customer.name, c.type, c.claimed, k.nn(c.assessed, 0), c.insurer, c.status]);
        ids.push(c.id);
      }
    }
    return { rows, ids };
  }

  static async save(ds, id, f, outer = null) {
    return k.transaction((t) => ds === 'complaints' ? Support.saveComplaint(id, f, t) : Support.saveClaim(id, f, t), outer);
  }

  static async delete(ds, id) {
    const m = await k.findOrFail(models[Support.MODELS[ds]], id);
    ['Open', 'Pending'].includes(m.status) || Support.fail('Only items that have not been worked on can be deleted.');
    await m.destroy();
  }

  // ───────────── helpers

  static fail(msg) { return k.fail(msg); }

  static pick(v, label, allowed, def = null) { return k.pick(v, label, allowed, def); }

  static async shipment(number, t) {
    return (await models.Shipment.findOne({ where: { number: php.trim(k.str(number)) }, transaction: t })) || Support.fail('Please choose an existing shipment.');
  }

  static async saveComplaint(id, f, t) {
    const m = id ? await k.findOrFail(models.Complaint, id, k.lock(t)) : models.Complaint.build({});
    const old = id ? k.nn(m.status, 'Open') : 'Open';
    old === 'Resolved' && Support.fail('A resolved complaint is final and cannot be changed.');
    const status = Support.pick(k.nn(f[6], ''), 'Status', Support.C_STATUS, old);
    !id && status !== 'Open' && Support.fail('New complaints start as Open.');
    if (status !== old) {
      const ok = { 'Open': ['In Progress', 'Escalated'], 'In Progress': ['Resolved', 'Escalated'], 'Escalated': ['In Progress', 'Resolved'] }[old] || [];
      ok.includes(status) || Support.fail(`A complaint cannot move from ${old} to ${status}.`);
    }
    const ship = await Support.shipment(k.nn(f[1], ''), t);
    id && !k.sameId(m.shipment_id, ship.id) && Support.fail('The shipment of a complaint cannot be changed.');
    const owner = php.trim(k.str(k.nn(f[5], ''))) === '' ? null : ((await models.User.findOne({ where: { name: php.trim(f[5]) }, transaction: t })) || Support.fail('Please choose an existing user as owner.'));
    status !== 'Open' && !owner && Support.fail('Assign an owner before working on a complaint.');
    const date = php.trim(k.str(k.nn(f[4], ''))) === '' ? k.todayYmd() : k.parseDay(f[4]);   // Carbon::parse throws (500) on garbage, like PHP
    k.isFutureDay(date) && Support.fail('The date cannot be in the future.');
    m.set({
      number: m.number || 'CMP-' + (30200 + await k.maxId(models.Complaint, t) + 1),
      shipment_id: ship.id, customer_id: ship.customer_id, category: Support.pick(k.nn(f[3], ''), 'Category', Support.CATEGORIES),
      raised_on: date, owner_id: owner ? owner.id : null, status,
    });
    await m.save({ transaction: t });
    return m;
  }

  static async saveClaim(id, f, t) {
    const m = id ? await k.findOrFail(models.Claim, id, k.lock(t)) : models.Claim.build({});
    const user = k.authUser();
    const decider = !!(user && await k.gateAllows(user, 'portal.decide-finance'));
    const old = id ? k.nn(m.status, 'Pending') : 'Pending';
    ['Approved', 'Rejected'].includes(old) && Support.fail((old === 'Approved' ? 'An' : 'A') + ` ${old} claim is final and cannot be changed.`);
    const status = Support.pick(k.nn(f[7], ''), 'Status', Support.CL_STATUS, old);
    !id && status !== 'Pending' && Support.fail('New claims start as Pending.');
    if (status !== old) {
      const ok = { 'Pending': ['Under Review'], 'Under Review': ['Approved', 'Rejected'] }[old] || [];
      ok.includes(status) || Support.fail(`A claim cannot move from ${old} to ${status}.`);
      ['Approved', 'Rejected'].includes(status) && !decider && Support.fail('Only a Super Admin or Finance Manager can approve or reject claims.');
    }
    const ship = await Support.shipment(k.nn(f[1], ''), t);
    ship.status === 'Pending' && Support.fail('A claim can only be raised on a shipment that has been dispatched.');
    id && !k.sameId(m.shipment_id, ship.id) && Support.fail('The shipment of a claim cannot be changed.');
    const type = Support.pick(k.nn(f[3], ''), 'Type', Support.TYPES);
    (await models.Claim.count({ where: { shipment_id: ship.id, type, status: { [Op.in]: ['Pending', 'Under Review'] }, id: { [Op.ne]: k.nn(m.id, 0) } }, transaction: t })) > 0
      && Support.fail(`An open ${type} claim already exists for this shipment.`);
    const claimed = k.nn(f[4], '');
    (php.isNumeric(claimed) && Number(claimed) > 0 && Number(claimed) < 1e10) || Support.fail('Claimed amount must be greater than zero.');
    Number(claimed) > Number(ship.value) && Support.fail('The claim cannot exceed the shipment value (' + php.number_format(ship.value, 2) + ').');

    const assessed = k.nn(f[5], '') === '' || php.floatval(f[5]) == 0 ? null : f[5];
    if (assessed !== null) {
      (php.isNumeric(assessed) && Number(assessed) > 0 && Number(assessed) <= Number(claimed)) || Support.fail('The assessed amount must be positive and not exceed the claimed amount.');
      (php.floatval(assessed) !== php.floatval(m.assessed)) && !decider && Support.fail('Only a Super Admin or Finance Manager can set the assessed amount.');
    }
    status === 'Approved' && assessed === null && Support.fail('Set the assessed amount before approving a claim.');
    m.set({
      number: m.number || 'CLM-' + (50140 + await k.maxId(models.Claim, t) + 1),
      shipment_id: ship.id, customer_id: ship.customer_id, type, claimed, assessed,
      insurer: php.trim(k.str(k.nn(f[6], ''))) || null, status,
      decided_by: ['Approved', 'Rejected'].includes(status) ? user.id : m.decided_by,
    });
    await m.save({ transaction: t });
    return m;
  }
}

module.exports = Support;
