'use strict';
/** Real data for the admin customer profile page: account, addresses, bookings, shipments, invoices/payments, KYC documents, activity. */
const { sequelize } = require('../models');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' }).catch(() => []);
const one = async (sql, r) => (await q(sql, r))[0] || null;
const n = (v) => Number(v || 0);
const KYC_LABELS = { national_id: 'National ID or passport', proof_of_address: 'Proof of address', rccm_certificate: 'RCCM certificate', nif_certificate: 'NIF (tax) certificate', company_statutes: 'Company statutes', representative_id: 'Representative ID' };
const J = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };

async function load(id) {
  let c = id ? await one('SELECT * FROM customers WHERE id=:i AND deleted_at IS NULL', { i: id }) : null;
  if (!c) c = await one('SELECT * FROM customers WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1');
  if (!c) return null;
  const p = { id: c.id };
  const user = c.user_id ? await one('SELECT name, email, phone, account_type, role, created_at FROM app_accounts WHERE id=:u', { u: c.user_id }) : null;
  const profile = await one('SELECT * FROM customer_profiles WHERE customer_id=:i', p);
  const [sh] = await q('SELECT COUNT(*) n, COALESCE(SUM(value),0) v FROM shipments WHERE customer_id=:id AND deleted_at IS NULL', { id: c.id });
  const [bk] = await q('SELECT COUNT(*) n FROM bookings WHERE customer_id=:id AND deleted_at IS NULL', { id: c.id });
  const [inv] = await q('SELECT COUNT(*) n, COALESCE(SUM(amount),0) a, COALESCE(SUM(paid),0) p FROM invoices WHERE customer_id=:id AND deleted_at IS NULL', { id: c.id });
  return {
    customer: c, user, profile: profile && { country: profile.country, alt_phone: profile.alt_phone, company: J(profile.company), registration: J(profile.registration) },
    stats: { shipments: n(sh && sh.n), bookings: n(bk && bk.n), invoiced: n(inv && inv.a), outstanding: n(inv && inv.a) - n(inv && inv.p), invoices: n(inv && inv.n) },
    addresses: await q('SELECT label, line1, city, country FROM customer_addresses WHERE customer_id=:id', p),
    bookings: await q('SELECT number, service, origin, destination, pickup_date, amount, status, created_at FROM bookings WHERE customer_id=:id AND deleted_at IS NULL ORDER BY id DESC LIMIT 50', p),
    shipments: await q('SELECT number, service, origin, destination, eta, status, created_at FROM shipments WHERE customer_id=:id AND deleted_at IS NULL ORDER BY id DESC LIMIT 50', p),
    invoices: await q('SELECT number, issued_on, due_on, amount, paid FROM invoices WHERE customer_id=:id AND deleted_at IS NULL ORDER BY id DESC LIMIT 50', p),
    payments: await q('SELECT number, method, amount, paid_on, status FROM payments WHERE customer_id=:id AND deleted_at IS NULL ORDER BY id DESC LIMIT 50', p),
    documents: (await q('SELECT id, doc_type, status, reject_reason, original_name, size, uploaded_on, expires_on FROM customer_documents WHERE customer_id=:id AND deleted_at IS NULL AND file_path IS NOT NULL ORDER BY id DESC', p)).map((d) => ({ ...d, label: KYC_LABELS[d.doc_type] || d.doc_type })),
    activity: await q('SELECT type, title, body, created_at FROM notifications WHERE customer_id=:id ORDER BY id DESC LIMIT 30', p),
  };
}
module.exports = { load };
