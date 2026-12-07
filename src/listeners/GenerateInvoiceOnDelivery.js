'use strict';
const dayjs = require('dayjs');
const { Invoice } = require('../models');

/** Delivery bills the customer exactly once, at the approved (booked) price. Runs inside the dispatcher's open transaction (e.transaction) like Laravel's sync listener. */
class GenerateInvoiceOnDelivery {
  static async handle(e) {
    const s = e.shipment;
    const o = e.transaction ? { transaction: e.transaction } : {};
    if ((await Invoice.count({ where: { shipment_id: s.id }, ...o })) > 0) {
      return;
    }
    const max = await Invoice.max('id', { paranoid: false, ...o });
    const n = 9000 + (parseInt(max, 10) || 0) + 1;
    const booking = s.booking_id ? (s.booking !== undefined ? s.booking : await s.getBooking(o)) : null;
    const amount = booking && booking.amount !== null && booking.amount !== undefined ? booking.amount : s.value;
    let days = 30; try { const [ca] = await Invoice.sequelize.query('SELECT due_days, terms_type FROM credit_accounts WHERE customer_id = :c AND deleted_at IS NULL', { replacements: { c: s.customer_id }, type: 'SELECT', transaction: o.transaction }); if (ca && ca.terms_type && Number.isInteger(Number(ca.due_days))) days = Number(ca.due_days); } catch (e) { /* default terms */ }
    await Invoice.create({
      number: 'INV-2026-' + n, customer_id: s.customer_id, shipment_id: s.id,
      issued_on: dayjs().format('YYYY-MM-DD'), due_on: dayjs().add(days, 'day').format('YYYY-MM-DD'), amount,
    }, o);
  }
}
module.exports = GenerateInvoiceOnDelivery;
