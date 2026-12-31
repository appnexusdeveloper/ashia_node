'use strict';
/** Release checks, collectors, discrepancies, second approval, claims, partner settlement, idempotency and ledger protection. */
const crypto = require('node:crypto');
const C = require('./core');
const Inv = require('./inventory');
const { q, one, val, run, tx, insert, update, ts, bad, conflict, notFound, audit } = C;

// Ledger and workflow records are changed only by their workflow actions, never by the generic edit/archive routes.
for (const n of ['wms_stock', 'wms_movements', 'wms_audit', 'wms_readings', 'wms_positions', 'wms_allocations', 'wms_reservations', 'wms_container_moves', 'wms_device_logs',
  'wms_receipts', 'wms_receipt_items', 'wms_dispatches', 'wms_dispatch_items', 'wms_invoices', 'wms_invoice_items', 'wms_role_perms',
  'wms_bookings', 'wms_booking_events', 'wms_payments', 'wms_adjustments', 'wms_settlements', 'wms_discrepancies']) C.tbl(n).locked = true;
// ...and are only created by their workflows.
for (const n of ['wms_receipt_items', 'wms_dispatch_items', 'wms_role_perms', 'wms_bookings', 'wms_booking_events', 'wms_payments', 'wms_adjustments', 'wms_settlements', 'wms_discrepancies']) C.tbl(n).noCreate = true;

// ───────────── authorised collectors
const IDENTITY = ['name', 'id_number', 'phone', 'customer_id'];
C.hooks.wms_collectors = {
  before(data, cur) {
    if (!cur) { data.status = 'Pending'; data.verified_by = null; return data; }
    delete data.status; delete data.verified_by;
    if (IDENTITY.some((k) => data[k] !== undefined && String(data[k]) !== String(cur[k] ?? ''))) { data.status = 'Pending'; data.verified_by = null; }   // identity changes need re-verification
    return data;
  },
};
async function setCollectorStatus(id, status, user) {
  await C.need(user, 'dispatch', 'w');
  if (!['Verified', 'Revoked'].includes(status)) throw bad('Status must be Verified or Revoked.', { status: 'Invalid.' });
  await C.get('wms_collectors', id);
  await update('wms_collectors', id, { status, verified_by: user.id });
  await audit(user, 'collector_' + status.toLowerCase(), 'wms_collectors', id, {});
  return C.get('wms_collectors', id);
}
async function assertCollector(collectorId, customerId, t) {
  const c = await one('SELECT * FROM wms_collectors WHERE id=:i AND deleted_at IS NULL', { i: collectorId }, t);
  if (!c || !customerId || Number(c.customer_id) !== Number(customerId)) throw bad('That collector does not belong to this customer.', { collector_id: 'Invalid.' });
  if (c.status !== 'Verified') throw conflict(`Collector ${c.name} is ${c.status}; verify the collector before release.`);
  return c;
}

/** Stage 14: authority, collector, holds, dues and bonded customs evidence. Returns the list of checks performed. */
async function releaseChecks(d, t) {
  const checks = [];
  await assertBond(d.warehouse_id, t);
  if (d.collector_id) { await assertCollector(d.collector_id, d.customer_id, t); checks.push('collector verified'); }
  const held = await one(`SELECT s.status FROM wms_reservations r JOIN wms_dispatch_items i ON i.id=r.dispatch_item_id JOIN wms_stock s ON s.id=r.stock_id
      WHERE i.dispatch_id=:d AND r.status='Active' AND r.deleted_at IS NULL AND s.status IN ('On Hold','Quarantined','Damaged','Expired')`, { d: d.id }, t);
  if (held) throw conflict(`Release blocked: reserved stock is ${held.status}.`);
  checks.push('no active holds');
  const w = await one('SELECT wtype FROM warehouses WHERE id=:i', { i: d.warehouse_id }, t);
  if (w.wtype === 'bonded') {
    if (!Number(await val("SELECT COUNT(*) FROM wms_documents WHERE ref_type='dispatch' AND ref_id=:i AND LOWER(doc_type) LIKE '%customs%' AND file_path IS NOT NULL AND deleted_at IS NULL", { i: d.id }, t))) throw conflict('Release blocked: upload the customs clearance document for this dispatch (bonded goods).');
    checks.push('customs clearance on file');
  }
  // Commercial holds only apply where the business has configured that contracts/law permit them.
  if (d.customer_id && Number(await require('./bookings').setting('block_release_on_overdue'))) {
    const due = Number(await val("SELECT COUNT(*) FROM wms_invoices w JOIN invoices i ON i.id=w.invoice_id WHERE w.customer_id=:c AND w.status IN ('Unpaid','Partial') AND i.due_on < :d AND w.deleted_at IS NULL", { c: d.customer_id, d: C.today() }, t));
    if (due) throw conflict('Release blocked: the customer has overdue warehouse invoices (contract release-block policy).');
    checks.push('no overdue dues');
  }
  return checks;
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
/** One-time handover code, shown only to the owning customer. The code is evidence, not a replacement for the checks above. */
async function issueReleaseCode(dispatchId, customerId) {
  const d = await C.get('wms_dispatches', dispatchId, { customerId });
  if (!d.collector_id || d.status !== 'Open' || !['Gate Pass Issued', 'Vehicle Assigned', 'Loaded'].includes(d.stage)) throw conflict('A release code is available once the gate pass is issued for a collector dispatch.');
  const code = String(crypto.randomInt(100000, 1000000));
  await update('wms_dispatches', d.id, { release_code_hash: sha(code) });
  await audit(null, 'release_code_issued', 'wms_dispatches', d.id, { customer_id: customerId });
  return { dispatch_id: d.id, release_code: code };
}
function assertReleaseCode(d, code) {
  if (!d.collector_id) return;
  if (!d.release_code_hash || sha(String(code || '')) !== d.release_code_hash) { const e = conflict('Gate-out refused: the collector release code is missing or wrong.'); e.releaseDenied = true; throw e; }
}

// ───────────── receiving discrepancies
/** Stage 10: record short / excess / damaged quantities and tell the customer. */
async function recordDiscrepancies(t, receipt, items) {
  await run("DELETE FROM wms_discrepancies WHERE receipt_id=:i AND status='Open'", { i: receipt.id }, t);
  let n = 0;
  for (const it of items) {
    const total = it.received_qty + it.damaged_qty;
    const found = [];
    if (total < it.expected_qty) found.push(['short', total, it.expected_qty - total]);
    if (it.received_qty > it.expected_qty) found.push(['excess', it.received_qty, it.received_qty - it.expected_qty]);
    if (it.damaged_qty > 0) found.push(['damaged', it.damaged_qty, it.damaged_qty]);
    for (const [kind, actual, difference] of found) { n++; await insert('wms_discrepancies', { receipt_id: receipt.id, receipt_item_id: it.id, warehouse_id: receipt.warehouse_id, customer_id: receipt.customer_id, kind, expected_qty: it.expected_qty, actual_qty: actual, difference, status: 'Open' }, t); }
  }
  if (n && receipt.customer_id) await Inv.notify(receipt.customer_id, 'Receiving discrepancy', `${receipt.ref_no}: ${n} discrepancy line(s) await your acknowledgement.`, t);
  return n;
}
const DISPOSITIONS = ['accept', 'return', 'dispose'];
async function resolveDiscrepancy(id, { disposition, note }, user) {
  await C.need(user, 'receiving', 'w');
  if (!DISPOSITIONS.includes(disposition)) throw bad('Disposition must be accept, return or dispose.', { disposition: 'Required.' });
  const d = await C.get('wms_discrepancies', id);
  if (d.status !== 'Open') throw conflict('Discrepancy is already resolved.');
  await tx(async (t) => {
    // accepting excess goods releases them from hold; return/dispose keep them held until an approved adjustment removes them
    if (d.kind === 'excess' && disposition === 'accept') {
      await run("UPDATE wms_stock SET status='Available', hold_reason=NULL, updated_at=:n WHERE receipt_id=:r AND hold_reason=:h AND status='On Hold'", { n: ts(), r: d.receipt_id, h: 'excess:' + d.receipt_item_id }, t);
    }
    await update('wms_discrepancies', id, { status: 'Resolved', disposition, note: note || null, resolved_by: user.id }, t);
  });
  await audit(user, 'resolve_discrepancy', 'wms_discrepancies', id, { disposition, note });
  return C.get('wms_discrepancies', id);
}

// ───────────── second approval for large adjustments
async function decideAdjustment(id, { approve }, user) {
  await C.need(user, 'inventory', 'a');
  const a = await C.get('wms_adjustments', id);
  if (a.status !== 'Pending') throw conflict('This adjustment was already decided.');
  if (Number(a.requested_by) === Number(user.id)) throw new C.WmsError(403, 'A second person must approve: you cannot approve your own adjustment.');
  const yes = approve !== false && approve !== 'false';
  await tx(async (t) => {
    if (yes) await Inv.applyDelta(t, a.stock_id, a.delta, `${a.reason} (approved #${a.id})`, user);
    await update('wms_adjustments', id, { status: yes ? 'Approved' : 'Rejected', decided_by: user.id, decided_at: ts() }, t);
  });
  await audit(user, yes ? 'adjustment_approved' : 'adjustment_rejected', 'wms_adjustments', id, { delta: a.delta, stock_id: a.stock_id });
  return C.get('wms_adjustments', id);
}

// ───────────── claims
const CLAIM_FLOW = { OPEN: ['EVIDENCE_PENDING'], EVIDENCE_PENDING: ['CUSTOMER_REVIEW'], CUSTOMER_REVIEW: ['APPROVED', 'REJECTED'], APPROVED: ['RESOLVED'], REJECTED: ['RESOLVED'], RESOLVED: [] };
C.hooks.wms_claims = {
  before(data, cur) {
    if (!cur) data.status = 'OPEN';
    else { delete data.status; delete data.handled_by; if (cur.status === 'RESOLVED') throw conflict('A resolved claim cannot be changed.'); }
    return data;
  },
};
async function claimStatus(id, { status, resolution }, user) {
  const c = await C.get('wms_claims', id);
  await C.need(user, 'warehouse', ['APPROVED', 'REJECTED'].includes(status) ? 'a' : 'w');
  if (!(CLAIM_FLOW[c.status] || []).includes(status)) throw conflict(`A claim cannot move from ${c.status} to ${status}.`);
  if (['APPROVED', 'REJECTED'].includes(status) && !resolution) throw bad('Record the decision and its reason.', { resolution: 'Required.' });
  await update('wms_claims', id, { status, resolution: resolution || c.resolution, handled_by: user.id });
  await audit(user, 'claim_status', 'wms_claims', id, { from: c.status, to: status });
  await Inv.notify(c.customer_id, 'Warehouse claim update', `Claim #${id} is now ${status}.`);
  return C.get('wms_claims', id);
}

// ───────────── partner settlement: customer charge, ASHIA margin and partner payable stay separate
const SETTLE_FLOW = { CALCULATED: ['REVIEW'], REVIEW: ['APPROVED', 'DISPUTED'], APPROVED: ['PAYABLE', 'DISPUTED'], PAYABLE: ['PAID', 'DISPUTED'], DISPUTED: ['REVIEW'], PAID: [] };
async function calculateSettlement({ warehouse_id, period_start, period_end, margin_pct }, user) {
  await C.need(user, 'billing', 'w');
  const m = Number(margin_pct);
  if (!warehouse_id || !period_start || !period_end || period_end < period_start) throw bad('Warehouse and a valid period are required.', { period_start: 'Invalid.' });
  if (!(m >= 0 && m <= 100) || margin_pct === '' || margin_pct === undefined) throw bad('ASHIA margin % (0-100) from the partner contract is required.', { margin_pct: 'Required.' });
  if (await one('SELECT id FROM wms_settlements WHERE warehouse_id=:w AND period_start <= :e AND period_end >= :s AND deleted_at IS NULL', { w: warehouse_id, s: period_start, e: period_end })) throw conflict('A settlement already covers part of this period.');
  const gross = Math.round(Number(await val("SELECT COALESCE(SUM(subtotal - discount - COALESCE(credited,0)),0) FROM wms_invoices WHERE warehouse_id=:w AND status != 'Void' AND deleted_at IS NULL AND period_start >= :s AND period_end <= :e", { w: warehouse_id, s: period_start, e: period_end })) * 100) / 100;
  if (!(gross > 0)) throw conflict('There are no invoiced charges for this warehouse in that period.');
  const margin = Math.round(gross * m) / 100;
  const id = await insert('wms_settlements', { warehouse_id, period_start, period_end, gross, margin_pct: m, margin, payable: Math.round((gross - margin) * 100) / 100, status: 'CALCULATED', calculated_by: user.id });
  await audit(user, 'settlement_calculated', 'wms_settlements', id, { gross, margin });
  return C.get('wms_settlements', id);
}
async function settlementStatus(id, { status, note }, user) {
  const s = await C.get('wms_settlements', id);
  await C.need(user, 'billing', ['APPROVED', 'PAID'].includes(status) ? 'a' : 'w');
  if (!(SETTLE_FLOW[s.status] || []).includes(status)) throw conflict(`A settlement cannot move from ${s.status} to ${status}.`);
  if (status === 'APPROVED' && Number(s.calculated_by) === Number(user.id)) throw new C.WmsError(403, 'A second person must approve: you cannot approve your own settlement.');
  if (status === 'DISPUTED' && !note) throw bad('Record why it is disputed.', { note: 'Required.' });
  await update('wms_settlements', id, { status, note: note || s.note, approved_by: status === 'APPROVED' ? user.id : s.approved_by });
  await audit(user, 'settlement_status', 'wms_settlements', id, { from: s.status, to: status });
  return C.get('wms_settlements', id);
}

// ───────────── idempotent retries: the same Idempotency-Key never runs a POST twice
async function idempotency(req, res, next) {
  const key = req.method === 'POST' && req.get('Idempotency-Key');
  if (!key || /\/(devices|release-code)/.test(req.path)) return next();   // one-time secrets are never stored
  const skey = crypto.createHash('sha256').update(`${req.wmsUser?.id}|${req.baseUrl}${req.path}|${key}`).digest('hex');
  try {
    const prior = await one('SELECT code, response FROM wms_idempotency WHERE skey=:k', { k: skey });
    if (prior) return prior.code ? res.status(prior.code).type('json').send(prior.response) : res.status(409).json({ success: false, error: { code: 'IN_PROGRESS', message: 'This request is already being processed.' } });
    try { await run('INSERT INTO wms_idempotency (skey, created_at, updated_at) VALUES (:k,:n,:n)', { k: skey, n: ts() }); } catch (_) { return res.status(409).json({ success: false, error: { code: 'IN_PROGRESS', message: 'This request is already being processed.' } }); }
  } catch (e) { return next(e); }
  const send = res.json.bind(res);
  res.json = (body) => {
    const done = res.statusCode < 300
      ? run('UPDATE wms_idempotency SET code=:c, response=:r, updated_at=:n WHERE skey=:k', { c: res.statusCode, r: JSON.stringify(body), n: ts(), k: skey })
      : run('DELETE FROM wms_idempotency WHERE skey=:k', { k: skey });            // failed attempts may be retried
    done.catch((e) => console.error('[wms] idempotency save failed:', e.message)).finally(() => send(body));
    return res;
  };
  return next();
}

// ───────────── bond licence
async function bondExpiry(warehouseId, t) {
  const w = await one('SELECT wtype, details FROM warehouses WHERE id=:i', { i: warehouseId }, t);
  return w?.wtype === 'bonded' ? (C.jget(w.details, {}) || {}).bond_expiry || null : null;
}
async function assertBond(warehouseId, t) {
  const x = await bondExpiry(warehouseId, t);
  if (x && x < C.today()) throw conflict(`The bond licence expired on ${x}; record the extension before receiving or releasing bonded goods.`);
}

// ───────────── cycle count, batch recall
/** A count difference is always a variance case; stock changes only when a second person approves it. */
async function countStock(id, { counted, reason }, user) {
  await C.need(user, 'inventory', 'w');
  const s = await C.get('wms_stock', id); const n = Number(counted);
  if (counted === '' || counted === undefined || !Number.isInteger(n) || n < 0) throw bad('Counted quantity must be a whole number.', { counted: 'Invalid.' });
  const delta = n - s.quantity;
  await audit(user, 'cycle_count', 'wms_stock', id, { system: s.quantity, counted: n });
  if (!delta) return { variance: 0 };
  const adj = await insert('wms_adjustments', { stock_id: id, delta, reason: `Cycle count ${n} vs ${s.quantity}${reason ? ': ' + reason : ''}`.slice(0, 250), status: 'Pending', requested_by: user.id });
  return { variance: delta, adjustment_id: adj };
}
async function recallBatch({ product_id, batch_no, reason }, user) {
  await C.need(user, 'inventory', 'a');
  if (!product_id || !batch_no || !reason) throw bad('Product, batch and reason are required.', { batch_no: 'Required.' });
  const where = 'product_id=:p AND batch_no=:b AND quantity > 0 AND deleted_at IS NULL'; const r = { p: Number(product_id), b: batch_no };
  const n = Number(await val(`SELECT COUNT(*) FROM wms_stock WHERE ${where}`, r));
  if (!n) throw notFound('No stock for that batch.');
  await run(`UPDATE wms_stock SET status='On Hold', hold_reason=:h, updated_at=:n WHERE ${where}`, { ...r, h: ('recall: ' + reason).slice(0, 250), n: ts() });
  await audit(user, 'batch_recall', 'wms_products', Number(product_id), { batch_no, reason, rows: n });
  return { held_rows: n };
}

// ───────────── gate pass, delivery exception, returns
async function verifyGatePass(no, user) {
  await C.need(user, 'security', 'r');
  const d = await one('SELECT d.id, d.ref_no, d.gate_pass_no, d.stage, d.status, d.vehicle_no, d.driver_name, d.collector_id, w.name warehouse FROM wms_dispatches d JOIN warehouses w ON w.id=d.warehouse_id WHERE d.gate_pass_no=:n AND d.deleted_at IS NULL', { n: String(no) });
  await audit(user, 'gate_pass_check', 'wms_dispatches', d?.id || null, { no, found: !!d });
  if (!d) throw notFound('No such gate pass. Refuse gate-out and inform the supervisor.');
  return { ...d, valid_for_exit: d.status === 'Open' && ['Gate Pass Issued', 'Vehicle Assigned', 'Loaded'].includes(d.stage) };
}
async function deliveryException(id, { note }, user) {
  await C.need(user, 'dispatch', 'w');
  const d = await C.get('wms_dispatches', id);
  if (d.status !== 'Open' || d.stage !== 'Dispatched') throw conflict('Only goods in transit can have a delivery exception.');
  if (!note) throw bad('Describe what happened.', { note: 'Required.' });
  await update('wms_dispatches', id, { delivery_status: 'Failed', delivery_note: String(note).slice(0, 1000) });
  await require('./assets').raise(undefined, { warehouse_id: d.warehouse_id, kind: 'delivery_failed', ref_type: 'dispatch', ref_id: id, message: `${d.ref_no}: delivery failed. ${note}`.slice(0, 250) });
  await audit(user, 'delivery_exception', 'wms_dispatches', id, { note });
  return C.get('wms_dispatches', id);
}
/** Returns come back through the normal inbound workflow (inspection, put-away, GRN); they never add stock directly. */
async function createReturn(dispatchId, { items, reason }, user) {
  const d = await Inv.dispatchDetail(dispatchId);
  if (!d.dispatched_at) throw conflict('Only dispatched goods can be returned.');
  if (!reason) throw bad('A return reason is required.', { reason: 'Required.' });
  const tag = 'RET-' + d.ref_no;
  const back = await q("SELECT i.product_id, SUM(i.expected_qty) n FROM wms_receipt_items i JOIN wms_receipts r ON r.id=i.receipt_id WHERE r.po_ref=:p AND r.status != 'Rejected' AND r.deleted_at IS NULL GROUP BY i.product_id", { p: tag });
  const left = {}; for (const i of d.items) left[i.product_id] = (left[i.product_id] || 0) + i.dispatch_qty;
  for (const b of back) left[b.product_id] -= Number(b.n);
  const want = Array.isArray(items) && items.length ? items.map((i) => ({ product_id: Number(i.product_id), expected_qty: Number(i.quantity) })) : Object.entries(left).filter(([, n]) => n > 0).map(([p, n]) => ({ product_id: Number(p), expected_qty: n }));
  if (!want.length || want.some((i) => !(i.expected_qty >= 1) || i.expected_qty > (left[i.product_id] || 0))) throw conflict('Return quantity exceeds what was dispatched and not yet returned.');
  return Inv.createReceipt({ warehouse_id: d.warehouse_id, customer_id: d.customer_id, supplier: `Return: ${d.customer_name || d.ref_no}`, po_ref: tag, asn_ref: String(reason).slice(0, 250), items: want }, user);
}

// ───────────── periodic housekeeping
async function maintenance() {
  await C.tx((t) => require('./bookings').expireHolds(t));
  await Inv.expireStock();
  await require('./assets').checkOffline();
  const soon = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  for (const w of await q("SELECT id, name FROM warehouses WHERE wtype='bonded' AND deleted_at IS NULL")) {
    const x = await bondExpiry(w.id);
    if (x && x <= soon) await require('./assets').raise(undefined, { warehouse_id: w.id, kind: 'bond_expiry', severity: x < C.today() ? 'critical' : 'warning', ref_type: 'warehouse', ref_id: w.id, message: `${w.name}: bond licence expires ${x}.` });
  }
}

module.exports = { assertBond, bondExpiry, countStock, recallBatch, verifyGatePass, deliveryException, createReturn, maintenance, setCollectorStatus, assertCollector, releaseChecks, issueReleaseCode, assertReleaseCode, recordDiscrepancies, resolveDiscrepancy, decideAdjustment, claimStatus, calculateSettlement, settlementStatus, idempotency, CLAIM_FLOW, SETTLE_FLOW };
