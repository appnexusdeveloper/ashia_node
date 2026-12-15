'use strict';
/** One-off repair for invoices raised before bookings carried invoices:
 *   1. priced bookings (amount > 0, not rejected/cancelled) with no invoice -> raise one so the customer can pay;
 *   2. invoices that only know their shipment (delivery invoices) -> link them to the booking;
 *   3. invoices with no line items / zero subtotal -> create the lines (e.g. "Road freight Douala → Yaoundé"), subtotal and tax so they add up to the total.
 *  Usage: node scripts/raise-missing-invoices.js [--dry-run]. Safe to re-run (idempotent). */
require('dotenv').config();
const { sequelize } = require('../src/models');
const FS = require('../src/services/FreightAdminSync');
(async () => {
  const dry = process.argv.includes('--dry-run');
  // step 2 first: a delivery invoice must be linked to its booking BEFORE we look for bookings without an invoice, or we would bill them twice
  const orphans = await sequelize.query('SELECT i.id, s.booking_id FROM invoices i JOIN shipments s ON s.id = i.shipment_id WHERE i.booking_id IS NULL AND s.booking_id IS NOT NULL AND i.deleted_at IS NULL', { type: 'SELECT' });
  if (!dry) for (const o of orphans) await sequelize.query('UPDATE invoices SET booking_id = :b WHERE id = :i AND booking_id IS NULL', { replacements: { b: o.booking_id, i: o.id } });
  const rows = await sequelize.query("SELECT b.id, b.number, b.amount FROM bookings b WHERE b.deleted_at IS NULL AND b.amount > 0 AND b.status NOT IN ('Rejected','Cancelled','Draft','Closed') AND COALESCE(b.source,'') <> 'marketplace' AND NOT EXISTS (SELECT 1 FROM invoices i WHERE (i.booking_id = b.id OR i.shipment_id IN (SELECT id FROM shipments WHERE booking_id = b.id)) AND i.deleted_at IS NULL) ORDER BY b.id", { type: 'SELECT' });
  const out = []; for (const b of rows) { const r = dry ? null : await FS.raiseInvoiceForPriced(b.id); out.push({ booking: b.number, amount: Number(b.amount), invoice: r ? r.number : (dry ? '(dry run)' : 'skipped (air/sea freight uses the quote path)') }); }
  // 2 + 3: link delivery invoices to their booking, then give every line-less invoice its lines
  const bare = await sequelize.query('SELECT i.id, i.number, i.amount FROM invoices i WHERE i.deleted_at IS NULL AND i.amount > 0 AND (COALESCE(i.subtotal, 0) = 0 OR NOT EXISTS (SELECT 1 FROM invoice_items x WHERE x.invoice_id = i.id)) ORDER BY i.id', { type: 'SELECT' });
  const lines = []; for (const i of bare) { if (!dry) await FS.fillInvoice(i.id); lines.push(i.number); }
  console.log(JSON.stringify({ dryRun: dry, found: rows.length, bookings: out, linked_to_booking: orphans.length, invoices_given_lines: lines }, null, 2)); await sequelize.close();
})().catch((e) => { console.error(e); process.exit(1); });
