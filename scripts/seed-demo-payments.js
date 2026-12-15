'use strict';
/**
 * Demo/test data for the customer app (idempotent). Usage: node scripts/seed-demo-payments.js [customerBookingId=7]
 *  - repairs the mojibake route on the old quote
 *  - aligns booking 7 + its invoice/payment/pricing with quote QT-DEMO-4 (351,788 XAF)
 *  - two fresh Quoted quotes (QT-DEMO-7/8) linked to two Pending bookings, to re-test Accept / Decline
 *  - one Approved booking with a partial payment (balance_due > 0), to test "Pay balance"
 */
require('dotenv').config();
const { sequelize } = require('../src/models');
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

(async () => {
  const ref = parseInt(process.argv[2], 10) || 7; const t = new Date();
  const [b0] = await q('SELECT customer_id FROM bookings WHERE id=:i', { i: ref }); if (!b0) throw new Error(`Booking ${ref} not found`);
  const cid = b0.customer_id;

  // 1. mojibake
  await run("UPDATE quotations SET route = :r WHERE number = 'QT-MWYM70DV5R' AND route LIKE 'Douala%Yaound%' AND route <> :r", { r: 'Douala → Yaoundé' });

  // 2. booking 7 == quote QT-DEMO-4
  const [qd4] = await q("SELECT amount FROM quotations WHERE number='QT-DEMO-4'");
  if (qd4 && Number(qd4.amount) > 0) {
    const a = Number(qd4.amount);
    await run('UPDATE bookings SET amount=:a, updated_at=:t WHERE id=7', { a, t });
    await run('UPDATE invoices SET amount=:a, paid=:a, updated_at=:t WHERE booking_id=7', { a, t });
    await run("UPDATE payments SET amount=:a, updated_at=:t WHERE invoice_id IN (SELECT id FROM invoices WHERE booking_id=7) AND status='Success'", { a, t });
    await run('UPDATE booking_pricing SET freight=:a, total=:a, updated_at=:t WHERE booking_id=7 AND is_current=:y', { a, t, y: true });
    await run("UPDATE bookings SET payment_status='Paid' WHERE id=7");
  }

  // 3. two Pending bookings + Quoted quotes
  const mkBooking = async (number, status, amount, extra = {}) => {
    if ((await q('SELECT id FROM bookings WHERE number=:n', { n: number }))[0]) return (await q('SELECT id FROM bookings WHERE number=:n', { n: number }))[0].id;
    await run('INSERT INTO bookings (number, customer_id, pickup_date, service, origin, destination, status, amount, currency, cargo_description, weight_kg, pickup_address, delivery_address, booking_type, booking_date, approval_status, payment_status, transport_mode, priority, created_at, updated_at) VALUES (:n,:c,:p,:s,:o,:d,:st,:a,:cur,:cd,:w,:pa,:da,:bt,:bd,:ap,:ps,:tm,:pr,:t,:t)',
      { n: number, c: cid, p: day(5), s: 'Road Freight FTL', o: extra.o, d: extra.d, st: status, a: amount, cur: 'XAF', cd: extra.cd, w: extra.w, pa: extra.pa || 'Main depot', da: extra.da || 'Customer warehouse', bt: 'Domestic Freight', bd: day(0), ap: 'Not Submitted', ps: extra.ps || 'Unpaid', tm: 'Road', pr: 'Normal', t });
    return (await q('SELECT id FROM bookings WHERE number=:n', { n: number }))[0].id;
  };
  const mkQuote = async (number, booking, route, cargo, base, fuel, handling) => {
    if ((await q('SELECT id FROM quotations WHERE number=:n', { n: number }))[0]) return;
    const sub = base + fuel + handling; const tax = Math.round(sub * 0.1925); const total = sub + tax;
    const lines = JSON.stringify({ cargo, line_items: [{ code: 'base', label: 'Base freight', amount: base }, { code: 'fuel', label: 'Fuel surcharge', amount: fuel }, { code: 'handling', label: 'Handling', amount: handling }, { code: 'tax', label: 'VAT (19.25%)', amount: tax }] });
    await run("INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, booking_id, currency, lines, created_at, updated_at) VALUES (:n,:c,'Road Freight FTL',:r,:a,0,:v,'Approved',:b,'XAF',:l,:t,:t)", { n: number, c: cid, r: route, a: total, v: day(7), b: booking, l: lines, t });
    const [row] = await q('SELECT id FROM quotations WHERE number=:n', { n: number });
    await run("INSERT INTO quote_events (quotation_id, kind, amount, note, created_at, updated_at) VALUES (:q,'quote',:a,'Priced by operations.',:t,:t)", { q: row.id, a: total, t });
  };
  const b9 = await mkBooking('BKG-DEMO-Q1', 'Pending', 0, { o: 'Douala', d: 'Bafoussam', cd: 'Beverage crates', w: 4000 });
  const b10 = await mkBooking('BKG-DEMO-Q2', 'Pending', 0, { o: 'Yaoundé', d: 'Bertoua', cd: 'Building tiles', w: 6500 });
  await mkQuote('QT-DEMO-7', b9, 'Douala → Bafoussam', { description: 'Beverage crates', category: 'food', weight_kg: 4000, quantity: 200 }, 210000, 30000, 18000);
  await mkQuote('QT-DEMO-8', b10, 'Yaoundé → Bertoua', { description: 'Building tiles', category: 'construction', weight_kg: 6500, quantity: 130 }, 260000, 38000, 22000);

  // 4. partial payment
  const pp = await mkBooking('BKG-DEMO-PP', 'Approved', 200000, { o: 'Douala', d: 'Kribi', cd: 'Fish freezers', w: 1500, ps: 'Partially Paid' });
  if (!(await q('SELECT id FROM invoices WHERE booking_id=:b', { b: pp }))[0]) {
    await run('INSERT INTO invoices (number, customer_id, booking_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:b,:d,:due,200000,80000,:t,:t)', { n: 'INV-DEMO-PP', c: cid, b: pp, d: day(0), due: day(7), t });
    const [inv] = await q('SELECT id FROM invoices WHERE number=:n', { n: 'INV-DEMO-PP' });
    await run("INSERT INTO payments (number, invoice_id, customer_id, method, amount, fee, paid_on, status, created_at, updated_at) VALUES ('PAY-DEMO-PP',:i,:c,'Mobile Money',80000,0,:d,'Success',:t,:t)", { i: inv.id, c: cid, d: day(0), t });
  }
  // This fixture represents an approved booking with a partial balance. Older local seeds
  // could leave it Confirmed and give updated_at a wall-clock value earlier than created_at,
  // so the customer timeline showed Confirmed before Submitted. Keep this fixture stable.
  const [ppState] = await q('SELECT b.created_at, COALESCE(SUM(i.amount),0) amount, COALESCE(SUM(i.paid),0) paid, MAX(p.updated_at) last_payment FROM bookings b LEFT JOIN invoices i ON i.booking_id=b.id AND i.deleted_at IS NULL LEFT JOIN payments p ON p.invoice_id=i.id AND p.status=\'Success\' AND p.deleted_at IS NULL WHERE b.id=:b GROUP BY b.id', { b: pp });
  if (ppState && Number(ppState.paid) > 0 && Number(ppState.paid) < Number(ppState.amount)) {
    const updated = ppState.last_payment && new Date(ppState.last_payment) > new Date(ppState.created_at) ? ppState.last_payment : ppState.created_at;
    await run("UPDATE bookings SET status='Approved', approval_status='Approved', payment_status='Partially Paid', updated_at=:u WHERE id=:b", { u: updated, b: pp });
  } else if (ppState && Number(ppState.amount) > 0 && Number(ppState.paid) >= Number(ppState.amount)) {
    const latest = ppState.last_payment && new Date(ppState.last_payment) > new Date(ppState.created_at) ? new Date(ppState.last_payment) : new Date(ppState.created_at);
    if (latest.getTime() <= new Date(ppState.created_at).getTime()) latest.setTime(new Date(ppState.created_at).getTime() + 1000);
    await run("UPDATE bookings SET status='Confirmed', payment_status='Paid', updated_at=:u WHERE id=:b", { u: latest, b: pp });
  }

  // 4b. no demo booking may be updated before it was created (timeline would show Confirmed before Submitted)
  await run("UPDATE bookings SET updated_at=created_at WHERE number LIKE 'BKG-DEMO-%' AND updated_at < created_at");

  // 5. every demo booking shows a vehicle (booking_transport_requirements + load_type)
  for (const [num, cls] of [['BKG-92007-CLS', 'Heavy'], ['BKG-92008-RJB', 'Heavy'], ['BKG-DEMO-Q1', 'Heavy'], ['BKG-DEMO-Q2', 'Heavy'], ['BKG-DEMO-PP', 'Medium']]) {
    const [bk] = await q('SELECT id FROM bookings WHERE number=:n', { n: num }); if (!bk) continue;
    await run("UPDATE bookings SET load_type = COALESCE(load_type, 'FTL') WHERE id=:i", { i: bk.id });
    if (!(await q('SELECT id FROM booking_transport_requirements WHERE booking_id=:i', { i: bk.id }))[0]) await run("INSERT INTO booking_transport_requirements (booking_id, transport_mode, vehicle_type, load_type, created_at, updated_at) VALUES (:i,'Road',:v,'FTL',:t,:t)", { i: bk.id, v: cls, t });
    else await run('UPDATE booking_transport_requirements SET vehicle_type = COALESCE(vehicle_type, :v) WHERE booking_id=:i', { i: bk.id, v: cls });
  }

  console.log('bookings', await q("SELECT id, number, status, amount, payment_status FROM bookings WHERE number LIKE 'BKG-DEMO-%' OR id=7 ORDER BY id"));
  console.log('quotes', await q("SELECT id, number, status, amount, valid_until, booking_id FROM quotations WHERE number IN ('QT-DEMO-7','QT-DEMO-8')"));
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
