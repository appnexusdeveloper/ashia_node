'use strict';
const k = require('../utils/serviceKit');
const { number_format, round } = require('../utils/compat');
const { Op, col } = require('sequelize');
const models = require('../models');
const Domain = require('./Domain');

/**
 * Payments against invoices. An invoice's "paid" amount is always the sum of its
 * successful payments, so it can never drift from the payment records.
 * Column order matches the Transactions screen:
 * [Transaction, Invoice, Customer, Method, Amount, Fee, Time, Status]
 */
class Billing {
  static METHODS = ['Orange Money', 'MTN MoMo', 'Card', 'Bank Transfer', 'Cash'];
  static STATUS = ['Success', 'Pending', 'Failed'];

  static handles(ds) { return ds === 'transactions'; }

  static readonly(ds) { return [0, 2]; }   // number and customer are generated / taken from the invoice

  static async options(ds) {
    const inv = await models.Invoice.findAll({ attributes: ['number'], where: { paid: { [Op.lt]: col('amount') } }, order: [['id', 'DESC']], limit: 500 });
    return { 1: inv.map((i) => i.number), 3: Billing.METHODS, 7: Billing.STATUS };
  }

  static async table(ds) {
    const rows = [];
    const ids = [];
    for (const p of await Domain.rows(models.Payment, { include: [{ association: 'invoice', paranoid: false }, { association: 'customer', paranoid: false }], order: [['id', 'DESC']] })) {
      const [bk] = await models.sequelize.query('SELECT COALESCE(b.currency, \'XAF\') AS currency FROM invoices i LEFT JOIN shipments s ON s.id=i.shipment_id LEFT JOIN bookings b ON b.id=COALESCE(i.booking_id,s.booking_id) WHERE i.id=:id', { replacements: { id: p.invoice_id }, type: 'SELECT' }).catch(() => [{ currency: 'XAF' }]);
      rows.push([p.number, p.invoice.number, p.customer.name, p.method, p.amount, p.fee, bk.currency || 'XAF', k.fmtMdY(p.paid_on), p.status]);
      ids.push(p.id);
    }
    return { rows, ids };
  }

  static async save(ds, id, f, outer = null) {
    return k.transaction(async (t) => {
      const p = id ? await k.findOrFail(models.Payment, id, { transaction: t }) : models.Payment.build({});
      const number = k.php.trim(k.str(k.nn(f[1], '')));
      const inv = (await models.Invoice.findOne({ where: { number }, ...k.lock(t) })) || Billing.fail('Please choose an existing invoice.');
      id && !k.sameId(p.invoice_id, inv.id) && Billing.fail('The invoice of a payment cannot be changed.');
      const method = Billing.oneOf(k.nn(f[3], ''), 'Method', Billing.METHODS);
      const status = Billing.oneOf(k.nn(f[7], ''), 'Status', Billing.STATUS);
      const amount = k.nn(f[4], '');
      (k.php.isNumeric(amount) && Number(amount) > 0 && Number(amount) < 1e10) || Billing.fail('Amount must be greater than zero.');
      const fee = k.nn(f[5], '') === '' ? 0 : f[5];
      (k.php.isNumeric(fee) && Number(fee) >= 0 && Number(fee) < Number(amount)) || Billing.fail('Fee must be zero or more and less than the amount.');
      const date = Billing.date(k.str(k.nn(f[6], '')));

      if (status === 'Success') {
        const others = Number(await models.Payment.sum('amount', { where: { invoice_id: inv.id, status: 'Success', id: { [Op.ne]: k.nn(p.id, 0) } }, transaction: t })) || 0;
        round(others + Number(amount), 2) > round(Number(inv.amount), 2)
          && Billing.fail('Payment exceeds the outstanding balance (' + number_format(inv.amount - others, 2) + ').');
      }
      p.set({
        number: p.number || 'TXN-' + (48900 + await k.maxId(models.Payment, t) + 1),
        invoice_id: inv.id, customer_id: inv.customer_id, method,
        amount, fee, paid_on: date, status,
      });
      await p.save({ transaction: t });
      await Billing.recalc(inv, t);
      return p;
    }, outer);
  }

  static async delete(ds, id, outer = null) {
    await k.transaction(async (t) => {
      const p = await k.findOrFail(models.Payment, id, { transaction: t });
      p.status === 'Success' && Billing.fail('A successful payment cannot be deleted. Record a correction instead (set it to Failed).');
      await p.destroy({ transaction: t });
    }, outer);
  }

  static async recalc(inv, t) {
    const sum = Number(await models.Payment.sum('amount', { where: { invoice_id: inv.id, status: 'Success' }, transaction: t })) || 0;
    await inv.update({ paid: sum }, { transaction: t });
    // An invoice raised for an accepted quote belongs to a booking: once it is fully paid the booking is Confirmed.
    try {
      const sq = require('../models').sequelize;
      const [row] = await sq.query('SELECT booking_id FROM invoices WHERE id = :i', { replacements: { i: inv.id }, type: 'SELECT', transaction: t });
      const [lk] = await sq.query('SELECT COALESCE(i.booking_id, s.booking_id) bid FROM invoices i LEFT JOIN shipments s ON s.id = i.shipment_id WHERE i.id = :i', { replacements: { i: inv.id }, type: 'SELECT', transaction: t });
      if (lk && lk.bid) {   // keep the booking's payment_status in step with its invoices
        const [tot] = await sq.query('SELECT COALESCE(SUM(i.amount),0) a, COALESCE(SUM(i.paid),0) p FROM invoices i LEFT JOIN shipments s ON s.id = i.shipment_id WHERE (i.booking_id = :b OR s.booking_id = :b) AND i.deleted_at IS NULL', { replacements: { b: lk.bid }, type: 'SELECT', transaction: t });
        const a = Number(tot.a); const p = Number(tot.p); const ps = a > 0 && p >= a ? 'Paid' : p > 0 ? 'Partially Paid' : 'Unpaid';
        await sq.query("UPDATE bookings SET payment_status = :ps WHERE id = :b AND COALESCE(payment_status,'') NOT IN ('Refund Pending','Refunded')", { replacements: { ps, b: lk.bid }, transaction: t });
        if (ps === 'Paid') {
          const [bk] = await sq.query('SELECT status FROM bookings WHERE id=:b', { replacements: { b: lk.bid }, type: 'SELECT', transaction: t });
          if (bk && ['Pending', 'Submitted', 'Under Review'].includes(bk.status)) {
            await sq.query("UPDATE bookings SET status='Pending Approval', approval_status='Pending', approval_level=COALESCE(approval_level,1), updated_at=:n WHERE id=:b", { replacements: { b: lk.bid, n: new Date() }, transaction: t });
            await sq.query("INSERT INTO booking_status_history (booking_id,kind,from_status,to_status,action,remarks,performed_by,user_name,user_role,created_at) VALUES (:b,'status',:f,'Pending Approval','Payment received; awaiting approval',NULL,NULL,'Customer / system','system',:n)", { replacements: { b: lk.bid, f: bk.status, n: new Date() }, transaction: t });
          }
        }
      }
      if (row && row.booking_id && sum > 0 && sum >= Number(inv.amount)) await sq.query("UPDATE bookings SET status = 'Confirmed', updated_at = :n WHERE id = :b AND status = 'Approved'", { replacements: { b: row.booking_id, n: new Date() }, transaction: t });
      if (row && row.booking_id && sum > 0 && sum >= Number(inv.amount)) await sq.query("UPDATE quotations SET status = 'Accepted', updated_at = :n WHERE booking_id = :b AND deleted_at IS NULL AND status IN ('Pending','Under Review','Approved','Quoted')", { replacements: { b: row.booking_id, n: new Date() } }).catch(() => {});   // a paid, confirmed booking never leaves its quote "Under review"
    } catch (e) { /* the booking link is optional */ }
    const settle = () => Billing.recordMarketplacePayments(inv.id).catch((e) => console.error('[earnings] payment not recorded', inv.id, e.message));
    if (t) t.afterCommit(settle); else await settle();
    const air = () => require('./AirFreight').onInvoice(inv.id).catch((e) => console.error('[air] payment sync:', inv.id, e.message));
    if (t) t.afterCommit(() => { air(); }); else await air();
  }

  /** Customer-selected bookings: every successful payment (app, back office or bank transfer) reaches the marketplace ledger. Idempotent on the payment number. */
  static async recordMarketplacePayments(invoiceId) {
    const [x] = await models.sequelize.query('SELECT booking_id FROM invoices WHERE id = :i', { replacements: { i: invoiceId }, type: 'SELECT' });
    if (!x || !x.booking_id || !(await require('./Earnings').snapshotOf(x.booking_id))) return;
    for (const p of await models.Payment.findAll({ where: { invoice_id: invoiceId, status: 'Success' } })) await require('./SmartAlert').recordVerifiedPayment(x.booking_id, p.number, p.amount);
  }

  static fail(msg) { return k.fail(msg); }

  static oneOf(v, label, allowed) { return k.oneOf(v, label, allowed); }

  static date(v) {
    v = k.php.trim(v);
    if (v === '') {
      return k.todayYmd();
    }
    try {
      return k.parseDay(v);
    } catch (e) {
      Billing.fail('Date is not valid.');
    }
  }
}

module.exports = Billing;
