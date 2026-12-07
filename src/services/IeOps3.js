'use strict';
/** Import & Export phase 3: order submit/approve/reject, verified-payment linking, warehouse handover, dispatch link, customer-scoped views. */
const X = require('./OrderEngine');
const I = require('./IeOps');
const P2 = require('./IeOps2');

const { q, one, run, str, num, E, conflict } = X;
const now = () => new Date();
const NF = (m) => X.E({}, m, 404);
const id0 = (v) => parseInt(v, 10) || 0;
const uid = (u) => (u && u.id) || null;
const audit = (entity, id, action, detail, user) => run('INSERT INTO ie_audit_logs (entity, entity_id, action, detail, user_id, created_at, updated_at) VALUES (:e,:i,:a,:d,:u,:t,:t)', { e: entity, i: id, a: action, d: JSON.stringify(detail || {}), u: uid(user), t: now() });
const page = (f) => { const p = Math.max(1, parseInt(f.page, 10) || 1); const per = Math.min(100, Math.max(1, parseInt(f.per_page, 10) || 20)); return { p, per, off: (p - 1) * per }; };

// ───────── order workflow endpoints (wrap the existing strict stage engine; import and export keep their own stage lists)
const stagesOf = (o) => X.stagesOf(o.direction);
const approvedAt = (o) => stagesOf(o).findIndex((s) => /Order Approved$/.test(s));
async function orderSubmit(id, user) {
  const o = await I.getOrder(id); const st = stagesOf(o); if (o.stage !== st[0]) throw conflict(`Only draft orders can be submitted (order is "${o.stage}").`);
  if (!(await q('SELECT id FROM ie_order_items WHERE order_id=:o', { o: o.id })).length) throw conflict('Add goods (with HS codes) before submitting for approval.');
  await X.advanceTrade(o, st[1], { note: 'Submitted for approval' }, user); await run("UPDATE trade_orders SET approval_status='Submitted' WHERE id=:i", { i: o.id }); await audit('order', o.id, 'submitted', {}, user); return I.orderDetail(o.id);
}
async function orderApprove(id, user) {
  let o = await I.getOrder(id); const st = stagesOf(o); const target = approvedAt(o);
  if (o.stage === 'Rejected') throw conflict('A rejected order cannot be approved.'); if (st.indexOf(o.stage) >= target) throw conflict('Order is already approved.'); if (st.indexOf(o.stage) < 1) throw conflict('Submit the order for approval first.');
  if (!(await q('SELECT id FROM ie_order_items WHERE order_id=:o', { o: o.id })).length) throw conflict('The order has no goods items.');
  const chk = await I.orderDetail(o.id); if (!chk.checklist.complete) throw conflict(`Mandatory documents are not yet verified: ${chk.checklist.missing_mandatory.join(', ')}.`, { documents: chk.checklist.missing_mandatory });
  while (st.indexOf(o.stage) < target) { await X.advanceTrade(o, st[st.indexOf(o.stage) + 1], { note: 'Approval workflow' }, user); o = await I.getOrder(id); }
  await run("UPDATE trade_orders SET approval_status='Approved', approved_by=:u, approved_at=:t WHERE id=:i", { u: uid(user), t: now(), i: o.id }); await audit('order', o.id, 'approved', {}, user); return I.orderDetail(o.id);
}
async function orderReject(id, b, user) {
  const o = await I.getOrder(id); if (!str(b.reason)) throw E({ reason: ['A reason is required.'] }); if (o.stage === 'Rejected') throw conflict('Order is already rejected.');
  if (stagesOf(o).indexOf(o.stage) >= approvedAt(o)) throw conflict('Approved orders cannot be rejected; cancel through the shipment workflow.');
  await X.rejectTrade(o, str(b.reason), user); await run("UPDATE trade_orders SET approval_status='Rejected' WHERE id=:i", { i: o.id }); await audit('order', o.id, 'rejected', { reason: b.reason }, user); return I.orderDetail(o.id);
}

// ───────── verified payment, warehouse handover, dispatch link (never creates payments)
const verifiedPayment = (shipmentId, ref) => one("SELECT p.number, p.amount FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE p.number=:n AND p.status='Success' AND p.deleted_at IS NULL AND i.shipment_id=:s", { n: str(ref), s: shipmentId });
async function verifyClearancePayment(id, b, user) {
  const c = await one('SELECT * FROM ie_clearances WHERE id=:i', { i: id0(id) }); if (!c) throw NF('Clearance not found.'); if (['Cleared', 'Rejected'].includes(c.status)) throw conflict(`Clearance is ${c.status} and is final.`); if (!c.shipment_id) throw conflict('Clearance has no shipment to match payments against.');
  const p = await verifiedPayment(c.shipment_id, b.payment_number); if (!p) throw conflict('No successful payment with that number exists on this shipment invoice. Payments are never created here.');
  await run("UPDATE ie_clearances SET payment_status='Paid', payment_ref=:r, updated_at=:t WHERE id=:i", { r: p.number, t: now(), i: c.id });
  await run('INSERT INTO ie_clearance_events (clearance_id, event, note, user_id, created_at, updated_at) VALUES (:c,:e,:n,:u,:t,:t)', { c: c.id, e: 'payment.verified', n: p.number, u: uid(user), t: now() });
  await audit('clearance', c.id, 'payment.verified', { number: p.number }, user); return I.clearanceDetail(c.id);
}
async function shipmentCtx(shipmentId) {
  const s = await one('SELECT * FROM shipments WHERE id=:i AND deleted_at IS NULL', { i: id0(shipmentId) }); if (!s) throw NF('Shipment not found.');
  const o = await one('SELECT * FROM trade_orders WHERE booking_id=:b AND deleted_at IS NULL', { b: s.booking_id }); if (!o) throw NF('This shipment is not linked to an import/export order.'); return { s, o };
}
async function warehouseHandover(shipmentId, b, user) {
  const { s, o } = await shipmentCtx(shipmentId); if (b.warehouse_id && !(await one('SELECT id FROM warehouses WHERE id=:i AND deleted_at IS NULL', { i: id0(b.warehouse_id) }))) throw E({ warehouse_id: ['Warehouse not found.'] });
  if (o.direction === 'import' && !(await one("SELECT id FROM ie_clearances WHERE shipment_id=:s AND status='Cleared'", { s: s.id }))) throw conflict('Import cargo can be handed to the warehouse only after customs clearance is recorded.');
  const rr = await X.ensureReceipt({ bookingId: o.booking_id, userId: uid(user), warehouseId: b.warehouse_id ? id0(b.warehouse_id) : null, containerNo: o.container_no });
  if (!rr) throw conflict('No active warehouse is available to receive this cargo.');
  await X.history('TradeOrder', o.id, o.stage, o.stage, `Warehouse handover - receipt ${rr}`, uid(user)); await audit('order', o.id, 'warehouse.handover', { receipt: rr }, user); return { receipt: rr };
}
async function dispatchLink(shipmentId, b, user) {
  const { s, o } = await shipmentCtx(shipmentId); const d = await one('SELECT id FROM dispatches WHERE shipment_id=:s', { s: s.id }); if (!d) throw conflict('No dispatch exists yet. Create the allocation in Dispatch & Allocation first.');
  const e = {}; for (const [k, t] of [['vehicle_id', 'vehicles'], ['driver_id', 'drivers']]) { if (!b[k]) e[k] = ['Required.']; else if (!(await one(`SELECT id FROM ${t} WHERE id=:i AND deleted_at IS NULL`, { i: id0(b[k]) }))) e[k] = ['Not found.']; }
  if (Object.keys(e).length) throw E(e);
  await run('UPDATE dispatches SET vehicle_id=:v, driver_id=:d, updated_at=:t WHERE id=:i', { v: id0(b.vehicle_id), d: id0(b.driver_id), t: now(), i: d.id }); await audit('order', o.id, 'dispatch.linked', { vehicle: b.vehicle_id, driver: b.driver_id }, user); return P2.shipmentExtras(s.id, o);
}

// ───────── customer-scoped views (own orders only; no audit log or internal notes)
async function ownOrder(customerId, id) { const o = await one('SELECT * FROM trade_orders WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: id0(id), c: customerId }); if (!o) throw NF('Order not found.'); return o; }
async function customerOrder(customerId, id) {
  const o = await ownOrder(customerId, id); const d = await I.orderDetail(o.id);
  return { id: o.id, ref: o.ref, order_ref: o.order_ref, direction: o.direction, stage: o.stage, origin_country: o.origin_country, destination_country: o.destination_country,
    goods: d.items.map((i) => ({ name: i.name, hs_code: i.hs_code, quantity: i.quantity, unit_price: i.unit_price, total_value: i.total_value })), finance: d.finance, checklist: d.checklist, documents: d.documents,
    customs: d.customs.map((c) => ({ number: c.number, kind: c.kind, status: c.status })), clearances: d.clearances.map((c) => ({ ref: c.ref, status: c.status })), transits: d.transits, shipment: d.shipment ? { number: d.shipment.number, status: d.shipment.status } : null };
}
async function customerShipments(customerId, f) {
  const pg = page(f); const w = ['o.customer_id=:c', 'o.deleted_at IS NULL']; const r = { c: customerId }; if (str(f.direction)) { w.push('o.direction=:d'); r.d = str(f.direction); }
  const from = 'FROM trade_orders o JOIN shipments s ON s.booking_id=o.booking_id'; const [{ n }] = await q(`SELECT COUNT(*) n ${from} WHERE ${w.join(' AND ')}`, r);
  return { rows: await q(`SELECT s.id shipment_id, s.number, s.status, s.eta, o.id order_id, o.ref order_ref, o.direction, o.origin_country, o.destination_country, o.stage ${from} WHERE ${w.join(' AND ')} ORDER BY s.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r), meta: { page: pg.p, per_page: pg.per, total: num(n) } };
}
async function customerShipment(customerId, shipmentId) {
  const s = await one('SELECT s.* FROM shipments s JOIN trade_orders o ON o.booking_id=s.booking_id WHERE s.id=:i AND o.customer_id=:c AND o.deleted_at IS NULL', { i: id0(shipmentId), c: customerId }); if (!s) throw NF('Shipment not found.');
  const d = await I.shipmentDetail(s.id);
  return { shipment: { number: s.number, status: s.status, location: s.current_location, eta: s.eta }, order: { ref: d.order.ref, direction: d.order.direction, stage: d.order.stage }, goods: d.goods.map((g) => ({ name: g.name, hs_code: g.hs_code, quantity: g.quantity })),
    clearances: d.clearances.map((c) => ({ ref: c.ref, status: c.status, cleared_on: c.cleared_on })), transits: d.transits.map((t) => ({ ref: t.ref, status: t.status, entry_at: t.entry_at, exit_at: t.exit_at })), timeline: d.timeline.map((e) => ({ at: e.at, event: e.title })) };
}
module.exports = { orderSubmit, orderApprove, orderReject, verifyClearancePayment, warehouseHandover, dispatchLink, customerOrder, customerShipments, customerShipment };
