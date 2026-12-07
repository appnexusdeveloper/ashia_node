'use strict';
const k = require('../utils/serviceKit');
const php = require('../utils/compat');
const { Op, fn, col } = require('sequelize');
const models = require('../models');
const Domain = require('./Domain');

/**
 * Driver payouts. Columns: [Payout, Driver, Trips, Allowance, Bonus, Net, Method, Status]
 * Creating a payout claims every completed dispatch of that driver that no payout has claimed yet (Trips).
 * Net = allowance + bonus. Pending -> Approved | Cancelled; Approved -> Paid | Cancelled (finance reverses before payment) (final).
 * Cancelling releases the trips. Only Super Admin / Finance Manager may approve, cancel or pay.
 */
class DriverPayouts {
  static METHODS = ['Bank', 'MTN MoMo', 'Orange Money', 'Cash'];
  static STATUS = ['Pending', 'Approved', 'Paid', 'Cancelled'];
  static DECIDERS = ['super_admin', 'finance_manager'];

  static handles(ds) { return ds === 'driver_pay'; }

  static readonly(ds) { return [0, 2, 5]; }

  static async options(ds) {
    const d = await models.Driver.findAll({ attributes: ['name'], where: { status: { [Op.ne]: 'Suspended' } }, order: [['name', 'ASC']] });
    return { 1: d.map((x) => x.name), 6: DriverPayouts.METHODS, 7: DriverPayouts.STATUS };
  }

  static async table(ds) {
    const rows = [];
    const ids = [];
    const list = await Domain.rows(models.DriverPayout, { include: [{ association: 'driver', paranoid: false }], order: [['id', 'DESC']] });
    // withCount('dispatches')
    const counts = {};
    if (list.length) {
      const c = await models.Dispatch.findAll({ attributes: ['driver_payout_id', [fn('COUNT', col('id')), 'n']], where: { driver_payout_id: list.map((p) => p.id) }, group: ['driver_payout_id'], raw: true });
      for (const r of c) counts[String(r.driver_payout_id)] = Number(r.n);
    }
    for (const p of list) {
      rows.push([p.number, p.driver.name, counts[String(p.id)] || 0, p.allowance, p.bonus, p.net(), p.method, p.status]);
      ids.push(p.id);
    }
    return { rows, ids };
  }

  static async save(ds, id, f, outer = null) {
    return k.transaction(async (t) => {
      const p = id ? await k.findOrFail(models.DriverPayout, id, k.lock(t)) : models.DriverPayout.build({});
      const user = k.authUser();
      const old = id ? k.nn(p.status, 'Pending') : 'Pending';
      const status = DriverPayouts.pick(k.nn(f[7], ''), 'Status', DriverPayouts.STATUS, id ? old : 'Pending');
      id && ['Paid', 'Cancelled'].includes(old) && DriverPayouts.fail(`A ${old} payout is final and cannot be changed.`);
      if (status !== old) {
        (user && await k.gateAllows(user, 'portal.decide-finance')) || DriverPayouts.fail('Only a Super Admin or Finance Manager can approve, cancel or pay payouts.');
        ({ 'Pending': ['Approved', 'Cancelled'], 'Approved': ['Paid', 'Cancelled'] }[old] || []).includes(status) || DriverPayouts.fail(`A payout cannot move from ${old} to ${status}.`);
      } else if (old === 'Approved') {
        DriverPayouts.fail('An approved payout cannot be edited. Mark it Paid or cancel it first.');
      }
      !id && status !== 'Pending' && DriverPayouts.fail('New payouts start as Pending.');

      const allow = k.nn(f[3], '');
      (php.isNumeric(allow) && Number(allow) >= 0 && Number(allow) < 1e10) || DriverPayouts.fail('Allowance must be zero or more.');
      const bonus = k.nn(f[4], '') === '' ? 0 : f[4];
      (php.isNumeric(bonus) && Number(bonus) >= 0 && Number(bonus) < 1e10) || DriverPayouts.fail('Bonus must be zero or more.');
      Number(allow) + Number(bonus) > 0 || DriverPayouts.fail('The payout amount must be greater than zero.');

      let trips;
      if (!id) {
        const dr = (await models.Driver.findOne({ where: { name: php.trim(k.str(k.nn(f[1], ''))) }, transaction: t })) || DriverPayouts.fail('Please choose an existing driver.');
        dr.status === 'Suspended' && DriverPayouts.fail(`Driver ${dr.name} is suspended.`);
        trips = (await models.Dispatch.findAll({ attributes: ['id'], where: { driver_id: dr.id, status: 'Completed', driver_payout_id: null }, ...k.lock(t) })).map((d) => d.id);
        trips.length === 0 && DriverPayouts.fail('This driver has no completed trips waiting for payout.');
        p.driver_id = dr.id;
      } else {
        const drv = await models.Driver.findByPk(p.driver_id, { paranoid: false, transaction: t });
        php.trim(k.str(k.nn(f[1], ''))) === drv.name || DriverPayouts.fail('The driver of a payout cannot be changed.');
      }

      p.set({
        number: p.number || 'DPY-' + (30500 + await k.maxId(models.DriverPayout, t) + 1),
        allowance: allow, bonus, status, method: DriverPayouts.pick(k.nn(f[6], ''), 'Method', DriverPayouts.METHODS),
        decided_by: status !== old ? user.id : p.decided_by,
      });
      await p.save({ transaction: t });

      if (!id) {
        await models.Dispatch.update({ driver_payout_id: p.id }, { where: { id: trips }, transaction: t });
      } else if (status === 'Cancelled') {
        await models.Dispatch.update({ driver_payout_id: null }, { where: { driver_payout_id: p.id }, transaction: t });
      }
      return p;
    }, outer);
  }

  static async delete(ds, id, outer = null) {
    await k.transaction(async (t) => {
      const p = await k.findOrFail(models.DriverPayout, id, { transaction: t });
      ['Pending', 'Cancelled'].includes(p.status) || DriverPayouts.fail('Approved and paid payouts are part of the books and cannot be deleted.');
      await models.Dispatch.update({ driver_payout_id: null }, { where: { driver_payout_id: p.id }, transaction: t });
      await p.destroy({ transaction: t });
    }, outer);
  }

  static fail(msg) { return k.fail(msg); }

  static pick(v, label, allowed, def = null) { return k.pick(v, label, allowed, def); }
}

module.exports = DriverPayouts;
