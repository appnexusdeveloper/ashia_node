'use strict';
/** Seeds demo quotations (QT-DEMO-1..6) for the customer that owns the given booking (default: booking 7). Idempotent. Usage: node scripts/seed-demo-quotes.js [bookingId] */
require('dotenv').config();
const { sequelize } = require('../src/models');
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
(async () => {
  const ref = parseInt(process.argv[2], 10) || 7;
  const [b0] = await q('SELECT customer_id FROM bookings WHERE id=:i', { i: ref }); if (!b0) throw new Error(`Booking ${ref} not found`);
  const cid = b0.customer_id; const [b7] = await q('SELECT id FROM bookings WHERE id=7 AND customer_id=:c', { c: cid }); const [b8] = await q('SELECT id FROM bookings WHERE id=8 AND customer_id=:c', { c: cid });
  const items = (base, fuel, handling) => { const sub = base + fuel + handling; const tax = Math.round(sub * 0.1925); return { sub, tax, total: sub + tax, line_items: [{ code: 'base', label: 'Base freight', amount: base }, { code: 'fuel', label: 'Fuel surcharge', amount: fuel }, { code: 'handling', label: 'Handling', amount: handling }, { code: 'tax', label: 'VAT (19.25%)', amount: tax }] }; };
  const A = items(300000, 45000, 25000); const C = items(220000, 30000, 15000); const D = items(240000, 35000, 20000);
  const cargo = (d, w, n, cat) => ({ description: d, category: cat, weight_kg: w, quantity: n });
  const rows = [
    { n: 'QT-DEMO-1', svc: 'Road Freight', route: "N'Djamena → Sarh", amt: 0, st: 'Under Review', v: day(14), cur: 'XAF', cargo: cargo('Cement bags', 8000, 160, 'construction'), ev: [['request', null, 'Please price 8 t of cement N\'Djamena to Sarh.']] },
    { n: 'QT-DEMO-2', svc: 'Road Freight FTL', route: "N'Djamena → Moundou", amt: A.total, st: 'Approved', v: day(7), cur: 'XAF', cargo: cargo('Rice bags', 5000, 100, 'food'), items: A.line_items, booking: b8 && b8.id, ev: [['request', null, 'Quote for rice shipment.'], ['quote', A.total, 'Priced by operations.']] },
    { n: 'QT-DEMO-3', svc: 'Road Freight', route: 'Douala → Yaoundé', amt: C.total, st: 'Approved', v: day(-3), cur: 'XAF', cargo: cargo('Electronics pallets', 1200, 12, 'electronics'), items: C.line_items, ev: [['quote', C.total, 'Priced by operations.']] },
    { n: 'QT-DEMO-4', svc: 'Road Freight', route: 'Maroua → Bertoua', amt: D.total, st: 'Accepted', v: day(5), cur: 'XAF', cargo: cargo('Sample parcels', 20, 2, 'general'), items: D.line_items, booking: b7 && b7.id, ev: [['request', null, 'Quote for sample parcels.'], ['quote', D.total, 'Priced by operations.']] },
    { n: 'QT-DEMO-5', svc: 'Road Freight', route: 'Yaoundé → Garoua', amt: 640000, st: 'Declined', v: day(4), cur: 'XAF', cargo: cargo('Furniture', 3000, 40, 'general'), ev: [['quote', 640000, 'Priced by operations.'], ['decline', null, 'Price is higher than another carrier.']] },
    { n: 'QT-DEMO-6', svc: 'Road Freight', route: 'Douala → Bamenda', amt: 1450, st: 'Approved', v: day(10), cur: 'USD', cargo: cargo('Medical supplies', 900, 30, 'general'), ev: [['quote', 1450, 'Priced in USD.']] },
  ];
  const t = new Date();
  for (const r of rows) {
    if ((await q('SELECT id FROM quotations WHERE number=:n', { n: r.n }))[0]) continue;
    const lines = JSON.stringify({ cargo: r.cargo, line_items: r.items || [] });
    await sequelize.query('INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, booking_id, currency, lines, created_at, updated_at) VALUES (:n,:c,:s,:r,:a,0,:v,:st,:b,:cur,:l,:t,:t)', { replacements: { n: r.n, c: cid, s: r.svc, r: r.route, a: r.amt, v: r.v, st: r.st, b: r.booking || null, cur: r.cur, l: lines, t } });
    const [row] = await q('SELECT id FROM quotations WHERE number=:n', { n: r.n });
    for (const [k, a, note] of r.ev) await sequelize.query('INSERT INTO quote_events (quotation_id, kind, amount, note, created_at, updated_at) VALUES (:q,:k,:a,:n,:t,:t)', { replacements: { q: row.id, k, a, n: note, t } });
  }
  console.log(await q('SELECT id, number, status, service, route, amount, currency, valid_until, booking_id FROM quotations WHERE number LIKE :p ORDER BY id', { p: 'QT-DEMO-%' }));
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
