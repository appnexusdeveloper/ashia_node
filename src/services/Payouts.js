'use strict';
const k = require('../utils/serviceKit');
const php = require('../utils/compat');
const { Op, fn, col } = require('sequelize');
const models = require('../models');
const Domain = require('./Domain');

/**
 * Transporter payouts.
 * Columns: [Payout, Transporter, Trips, Gross, Commission, Net, Method, Status]
 * Creating a payout claims every completed dispatch of that transporter that has not
 * been paid out yet (Trips). Pending -> Approved | Cancelled; Approved -> Paid | Cancelled (finance reverses before payment).
 * Cancelling releases the trips so they can be included in a new payout.
 * Only Super Admin / Finance Manager may approve, cancel or pay.
 */
class Payouts {
  static METHODS = ['Bank Transfer', 'MTN MoMo', 'Orange Money', 'Cash'];
  static STATUS = ['Pending', 'Approved', 'Paid', 'Cancelled', 'Disputed'];
  static DECIDERS = ['super_admin', 'finance_manager'];

  static handles(ds) { return ds === 'transporter_pay'; }

  static readonly(ds) { return [0, 2, 5]; }

  static async options(ds) {
    const tr = await models.Transporter.findAll({ attributes: ['name'], where: { status: 'Active' }, order: [['name', 'ASC']] });
    return { 1: tr.map((x) => x.name), 6: Payouts.METHODS, 7: Payouts.STATUS };
  }

  static async table(ds) {
    const rows = [];
    const ids = [];
    const list = await Domain.rows(models.TransporterPayout, { include: [{ association: 'transporter', paranoid: false }], order: [['id', 'DESC']] });
    // withCount('dispatches')
    const counts = {};
    if (list.length) {
      const c = await models.Dispatch.findAll({ attributes: ['payout_id', [fn('COUNT', col('id')), 'n']], where: { payout_id: list.map((p) => p.id) }, group: ['payout_id'], raw: true });
      for (const r of c) counts[String(r.payout_id)] = Number(r.n);
    }
    for (const p of list) {
      rows.push([p.number, p.transporter.name, counts[String(p.id)] || 0, p.gross, p.commission, p.net(), p.method, p.status]);
      ids.push(p.id);
    }
    return { rows, ids };
  }

  static async save(ds, id, f, outer = null) {
    let statusPush = null;
    let walletCredit = null;   // a payout marked Paid is credited to the partner's wallet once the transaction has committed
    const saved = await k.transaction(async (t) => {
      const p = id ? await k.findOrFail(models.TransporterPayout, id, k.lock(t)) : models.TransporterPayout.build({});
      const user = k.authUser();
      const old = id ? k.nn(p.status, 'Pending') : 'Pending';
      const status = Payouts.pick(k.nn(f[7], ''), 'Status', Payouts.STATUS, id ? old : 'Pending');
      if (id && ['Paid', 'Cancelled'].includes(old)) {
        Payouts.fail(`A ${old} payout is final and cannot be changed.`);
      }
      if (status !== old) {
        (user && await k.gateAllows(user, 'portal.decide-finance')) || Payouts.fail('Only a Super Admin or Finance Manager can approve, cancel or pay payouts.');
        ({ 'Pending': ['Approved', 'Cancelled', 'Disputed'], 'Approved': ['Paid', 'Cancelled', 'Disputed'], 'Disputed': ['Pending', 'Cancelled'] }[old] || []).includes(status) || Payouts.fail(`A payout cannot move from ${old} to ${status}.`);
      } else if (old === 'Approved') {
        Payouts.fail('An approved payout cannot be edited. Mark it Paid or cancel it first.');
      }
      !id && status !== 'Pending' && Payouts.fail('New payouts start as Pending.');

      const gross = k.nn(f[3], '');
      (php.isNumeric(gross) && Number(gross) > 0 && Number(gross) < 1e10) || Payouts.fail('Gross amount must be greater than zero.');
      const comm = k.nn(f[4], '') === '' ? 0 : f[4];
      (php.isNumeric(comm) && Number(comm) >= 0 && Number(comm) <= Number(gross)) || Payouts.fail('Commission must be zero or more and not exceed the gross amount.');

      let trips;
      if (!id) {
        const tr = (await models.Transporter.findOne({ where: { name: php.trim(k.str(k.nn(f[1], ''))) }, transaction: t })) || Payouts.fail('Please choose an existing transporter.');
        tr.status === 'Active' || Payouts.fail(`Transporter ${tr.name} is ${tr.status}.`);
        trips = (await Payouts.unpaidTrips(tr.id, t)).map((d) => d.id);
        trips.length === 0 && Payouts.fail('This transporter has no completed trips waiting for payout.');
        p.transporter_id = tr.id;
      } else {
        const trn = await models.Transporter.findByPk(p.transporter_id, { paranoid: false, transaction: t });
        php.trim(k.str(k.nn(f[1], ''))) === trn.name || Payouts.fail('The transporter of a payout cannot be changed.');
      }

      p.set({
        number: p.number || 'TPY-' + (30500 + await k.maxId(models.TransporterPayout, t) + 1),
        gross, commission: comm, status,
        method: Payouts.pick(k.nn(f[6], ''), 'Method', Payouts.METHODS),
        decided_by: status !== old ? user.id : p.decided_by,
      });
      await p.save({ transaction: t });
      if (status !== old && id) statusPush = { tid: p.transporter_id, id: p.id, number: p.number, status };
      if (status === 'Paid' && old !== 'Paid') walletCredit = { partner: p.transporter_id, amount: Number(gross) - Number(comm), number: p.number, user };

      if (!id) {
        await models.Dispatch.update({ payout_id: p.id }, { where: { id: trips }, transaction: t });
      } else if (status === 'Cancelled') {
        await models.Dispatch.update({ payout_id: null }, { where: { payout_id: p.id }, transaction: t });   // release the trips
      }
      return p;
    }, outer);
    if (statusPush && !outer) require('./PartnerAppAdmin').pushEvent(statusPush.tid, { type: 'settlement', entity: 'settlement', id: statusPush.id, status: String(statusPush.status).toLowerCase() }, `Settlement ${statusPush.status}`, `Settlement ${statusPush.number} is now ${statusPush.status}.`).catch(() => {});
    // a marketplace trip earning already released to the wallet is never credited a second time
    if (walletCredit) { const [x] = await models.sequelize.query("SELECT COALESCE(SUM(t.amount),0) v FROM wallet_transactions t JOIN wallets w ON w.id = t.wallet_id WHERE w.owner_type = 'partner' AND w.owner_id = :p AND t.source = 'earning' AND t.mode = :m AND t.booking_id IN (SELECT s.booking_id FROM dispatches d JOIN shipments s ON s.id = d.shipment_id WHERE d.payout_id = :i)", { replacements: { p: walletCredit.partner, m: require('../support/PaymentMode').mode(), i: saved.id }, type: 'SELECT' }); walletCredit.amount = Math.max(0, Math.round((walletCredit.amount - Number(x.v)) * 100) / 100); }
    if (walletCredit && !outer && walletCredit.amount > 0) await require('./Wallets').move('partner', walletCredit.partner, 'credit', walletCredit.amount, { source: 'payout', reference: walletCredit.number, actor: { id: walletCredit.user && walletCredit.user.id, name: walletCredit.user && walletCredit.user.name, role: walletCredit.user && walletCredit.user.role }, note: `Payout ${walletCredit.number} paid` }).catch((e) => console.error('[wallet] payout credit failed', e.message));
    return saved;
  }

  static async delete(ds, id, outer = null) {
    await k.transaction(async (t) => {
      const p = await k.findOrFail(models.TransporterPayout, id, { transaction: t });
      ['Pending', 'Cancelled'].includes(p.status) || Payouts.fail('Approved and paid payouts are part of the books and cannot be deleted.');
      await models.Dispatch.update({ payout_id: null }, { where: { payout_id: p.id }, transaction: t });
      await p.destroy({ transaction: t });
    }, outer);
  }

  /** Completed dispatches of a transporter's vehicles that no payout has claimed (locked FOR UPDATE; resolves to rows with `id`). */
  static async unpaidTrips(transporterId, t) {
    const lockOpt = models.sequelize.getDialect() === 'postgres'
      ? { transaction: t, lock: { level: t.LOCK.UPDATE, of: models.Dispatch } }
      : { transaction: t, lock: t.LOCK.UPDATE };
    return models.Dispatch.findAll({
      attributes: ['id'],
      include: [{ association: 'vehicle', attributes: [], required: true, paranoid: false, where: { transporter_id: transporterId } }],
      where: { status: 'Completed', payout_id: null, shipment_id: { [Op.or]: [null, { [Op.notIn]: models.sequelize.literal("(SELECT s.id FROM shipments s JOIN booking_commissions c ON c.booking_id = s.booking_id AND c.status = 'ACTIVE')") }] } },   // customer-selected bookings are paid through the wallet
      ...lockOpt,
    });
  }

  static fail(msg) { return k.fail(msg); }

  static pick(v, label, allowed, def = null) { return k.pick(v, label, allowed, def); }
}

module.exports = Payouts;
