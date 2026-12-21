'use strict';
/** Live panels for the executive dashboard: parcels, quote requests, payments and bookings waiting for approval (current state, not date-filtered). */
const { sequelize } = require('../models');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' }).catch(() => []);
const one = async (sql, r) => (await q(sql, r))[0] || {};
const num = (v) => Number(v) || 0;
const PARCEL = "b.service = 'Parcel Express' AND b.deleted_at IS NULL";

/** A service code (domestic_road_freight_ftl) is shown by its name (Road Freight FTL). */
const svcName = (v) => { try { const s = require('../controllers/Api/ServiceCatalogueController').CATALOGUE.find((x) => x.id === v || x.code === v); return s ? s.name : v; } catch (e) { return v; } };
async function data() {
  const parcel = await one(`SELECT COUNT(*) total, SUM(CASE WHEN b.status = 'Pending' THEN 1 ELSE 0 END) pending, SUM(CASE WHEN b.status NOT IN ('Cancelled','Rejected') THEN b.amount ELSE 0 END) revenue FROM bookings b WHERE ${PARCEL}`);
  const parcels = await q(`SELECT b.id, b.number, b.origin, b.destination, b.weight_kg, b.amount, b.currency, b.status, b.payment_status FROM bookings b WHERE ${PARCEL} ORDER BY b.id DESC LIMIT 5`);

  const quoteCount = await one("SELECT SUM(CASE WHEN t.status IN ('Pending','Under Review') THEN 1 ELSE 0 END) waiting, SUM(CASE WHEN t.status = 'Approved' THEN 1 ELSE 0 END) quoted, SUM(CASE WHEN t.status = 'Accepted' THEN 1 ELSE 0 END) accepted FROM quotations t WHERE t.deleted_at IS NULL");
  const quotes = await q("SELECT t.number, t.route, t.status, t.amount, t.currency, c.name customer, b.number booking_no FROM quotations t LEFT JOIN customers c ON c.id = t.customer_id LEFT JOIN bookings b ON b.id = t.booking_id WHERE t.deleted_at IS NULL AND t.status IN ('Pending','Under Review') ORDER BY t.id DESC LIMIT 5");

  const pay = await one("SELECT SUM(CASE WHEN b.payment_status = 'Paid' THEN 1 ELSE 0 END) paid, SUM(CASE WHEN b.payment_status = 'Partially Paid' THEN 1 ELSE 0 END) partial, SUM(CASE WHEN COALESCE(b.payment_status,'Unpaid') = 'Unpaid' AND b.status NOT IN ('Cancelled','Rejected') AND b.amount > 0 THEN 1 ELSE 0 END) unpaid, COUNT(*) total FROM bookings b WHERE b.deleted_at IS NULL");
  const money = await one("SELECT COALESCE(SUM(p.amount),0) collected FROM payments p WHERE p.status = 'Success' AND p.deleted_at IS NULL");
  const due = await one("SELECT COALESCE(SUM(i.amount - i.paid),0) due FROM invoices i WHERE i.deleted_at IS NULL AND i.amount > i.paid");
  const payments = await q("SELECT p.number, p.method, p.amount, p.status, b.number booking_no FROM payments p JOIN invoices i ON i.id = p.invoice_id LEFT JOIN bookings b ON b.id = i.booking_id WHERE p.deleted_at IS NULL ORDER BY p.id DESC LIMIT 5");

  const pend = await one("SELECT COUNT(*) n FROM bookings b WHERE b.deleted_at IS NULL AND b.status = 'Pending'");
  const pending = await q("SELECT b.number, b.service, b.origin, b.destination, b.amount, b.currency FROM bookings b WHERE b.deleted_at IS NULL AND b.status = 'Pending' ORDER BY b.id DESC LIMIT 5");

  return {
    parcels: { total: num(parcel.total), pending: num(parcel.pending), revenue: num(parcel.revenue), recent: parcels.map((r) => ({ ...r, amount: num(r.amount), weight_kg: num(r.weight_kg) })) },
    quotes: { waiting: num(quoteCount.waiting), quoted: num(quoteCount.quoted), accepted: num(quoteCount.accepted), recent: quotes.map((r) => ({ ...r, amount: num(r.amount) })) },
    payments: { paid: num(pay.paid), partial: num(pay.partial), unpaid: num(pay.unpaid), total: num(pay.total), excluded: Math.max(0, num(pay.total) - num(pay.paid) - num(pay.partial) - num(pay.unpaid)), collected: num(money.collected), due: num(due.due), recent: payments.map((r) => ({ ...r, amount: num(r.amount) })) },
    approvals: { count: num(pend.n), recent: pending.map((r) => ({ ...r, service: svcName(r.service), amount: num(r.amount) })) },
  };
}
module.exports = { data };
