'use strict';
const dayjs = require('dayjs');
const { Invoice } = require('../models');

/** Delivery bills the customer exactly once, at the approved (booked) price. Runs inside the dispatcher's open transaction (e.transaction) like Laravel's sync listener. */
class GenerateInvoiceOnDelivery {
  static async handle(e) {
    const s = e.shipment;
    const o = e.transaction ? { transaction: e.transaction } : {};
    // paranoid:false: a finance draft invoice for this shipment is hidden from other modules but still owns the shipment (unique link)
    if ((await Invoice.count({ where: { shipment_id: s.id }, paranoid: false, ...o })) > 0) {
      return;
    }
    // an invoice already raised for the booking (priced at submit / quote accepted) is THE invoice: link it to this shipment instead of billing twice
    if (s.booking_id) {
      const [ex] = await Invoice.sequelize.query('SELECT id, shipment_id FROM invoices WHERE booking_id = :b AND deleted_at IS NULL ORDER BY id LIMIT 1', { replacements: { b: s.booking_id }, type: 'SELECT', transaction: o.transaction });
      if (ex) {
        if (!ex.shipment_id) await Invoice.sequelize.query('UPDATE invoices SET shipment_id = :s WHERE id = :i', { replacements: { s: s.id, i: ex.id }, transaction: o.transaction });
        await require('../services/FreightAdminSync').fillInvoice(ex.id, o.transaction).catch(() => {});
        return;
      }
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
    // line items + subtotal / tax so the invoice adds up (the lines are named after the booking's route)
    const [made] = await Invoice.sequelize.query('SELECT id FROM invoices WHERE shipment_id = :s ORDER BY id DESC LIMIT 1', { replacements: { s: s.id }, type: 'SELECT', transaction: o.transaction });
    if (made) { if (s.booking_id) await Invoice.sequelize.query('UPDATE invoices SET booking_id = :b WHERE id = :i AND booking_id IS NULL', { replacements: { b: s.booking_id, i: made.id }, transaction: o.transaction }); await require('../services/FreightAdminSync').fillInvoice(made.id, o.transaction).catch(() => {}); }
  }
}
module.exports = GenerateInvoiceOnDelivery;
