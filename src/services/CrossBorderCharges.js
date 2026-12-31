'use strict';
/** Extra charges (request -> Admin decision -> optional customer decision) and pass-through duties/taxes. Duties never count as ASHIA revenue or margin. */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const TYPES = ['waiting', 'escort', 'fine', 'inspection_fee', 'border_fee', 'other'];
const amt = (v) => { const s = String(v ?? '').trim(); if (!/^\d+(\.\d{1,2})?$/.test(s) || Number(s) <= 0) throw new HttpError(422, 'Amount must be a positive number with up to 2 decimals.'); return s; };
const cur = (v) => { const c = String(v || '').toUpperCase(); if (!/^[A-Z]{3}$/.test(c)) throw new HttpError(422, 'A 3-letter currency is required.'); return c; };

async function request(shipmentId, b, actor) {
  const type = String(b.type || ''); if (!TYPES.includes(type)) throw new HttpError(422, `type must be one of: ${TYPES.join(', ')}.`);
  const key = String(b.idempotency_key || '').trim(); if (!key) throw new HttpError(422, 'idempotency_key is required.');
  const [dup] = await q('SELECT * FROM xb_extra_charges WHERE request_key = :k', { k: key }); if (dup) return dup;
  const reason = String(b.reason || '').trim(); if (reason.length < 3) throw new HttpError(422, 'A reason is required.');
  const evidence = b.evidence || {}; if (!evidence.receipt && !evidence.photo && !evidence.timer && !evidence.reference) throw new HttpError(422, 'Evidence (receipt, photo, timer or reference) is required.');
  const [sh] = await q('SELECT id, booking_id FROM shipments WHERE id = :s', { s: shipmentId }); if (!sh) throw new HttpError(404, 'Shipment not found.');
  await run(`INSERT INTO xb_extra_charges (shipment_id, booking_id, leg_id, type, amount, currency, reason, evidence, emergency, status, request_key, created_at, updated_at) VALUES (:s,:b,:l,:t,:a,:c,:r,:e,:em,:st,:k,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    { s: shipmentId, b: sh.booking_id, l: b.leg_id || null, t: type, a: amt(b.amount), c: cur(b.currency), r: reason.slice(0, 255), e: JSON.stringify(evidence), em: !!b.emergency, st: b.emergency ? 'paid_pending' : 'requested', k: key });
  const created = (await q('SELECT * FROM xb_extra_charges WHERE request_key = :k', { k: key }))[0];
  require('./CrossBorderFlow').toAdmins('Extra charge awaiting approval', `${type} charge of ${created.amount} ${created.currency} on shipment ${shipmentId}${b.emergency ? ' (emergency, already paid)' : ''}.`, sh.booking_id);
  return created;
}
const list = (shipmentId) => q('SELECT * FROM xb_extra_charges WHERE shipment_id = :s ORDER BY id DESC', { s: shipmentId });
const queue = () => q("SELECT * FROM xb_extra_charges WHERE status IN ('requested','paid_pending') ORDER BY id");

/** Admin decision: approve/reject with mandatory reason; decides who bears it and whether it is billed to the customer (then the customer must approve). */
async function decide(id, b, user) {
  const [c] = await q('SELECT * FROM xb_extra_charges WHERE id = :i', { i: id }); if (!c) throw new HttpError(404, 'Charge not found.');
  if (!['requested', 'paid_pending'].includes(c.status)) throw new HttpError(409, 'This charge was already decided.');
  const reason = String(b.reason || '').trim(); if (reason.length < 3) throw new HttpError(422, 'A decision reason is required.');
  if (!['approve', 'reject'].includes(b.decision)) throw new HttpError(422, 'decision must be approve or reject.');
  const ok = b.decision === 'approve'; const bearer = ok ? String(b.bearer || '') : null;
  if (ok && !['ashia', 'customer', 'provider'].includes(bearer)) throw new HttpError(422, 'bearer must be ashia, customer or provider.');
  const billable = ok && bearer === 'customer';
  await run(`UPDATE xb_extra_charges SET status = :st, bearer = :br, customer_billable = :cb, customer_status = :cs, decision_reason = :r, approver_id = :u, decided_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = :i`,
    { st: ok ? (billable ? 'awaiting_customer' : 'approved') : 'rejected', br: bearer, cb: billable, cs: billable ? 'pending' : null, r: reason.slice(0, 255), u: user ? user.id : null, i: id });
  const out = (await q('SELECT * FROM xb_extra_charges WHERE id = :i', { i: id }))[0];
  if (billable) { const [bk] = await q('SELECT customer_id FROM bookings WHERE id = :b', { b: c.booking_id }); require('./CrossBorderFlow').toCustomer(bk && bk.customer_id, 'Extra charge needs your approval', 'An extra charge needs your approval.', { code: 'extra_charge_pending', booking_id: c.booking_id, charge_id: id, type: 'booking' }); }
  return out;
}
/** Customer-safe: the customer only sees charges billed to them, with evidence; no provider details. */
const customerList = (bookingId) => q("SELECT id, type, amount, currency, reason, evidence, status, customer_status, created_at FROM xb_extra_charges WHERE booking_id = :b AND customer_billable = :t ORDER BY id DESC", { b: bookingId, t: true });
async function customerDecide(id, bookingId, b) {
  const key = String(b.idempotency_key || '').trim(); if (!key) throw new HttpError(422, 'idempotency_key is required.');
  const [c] = await q('SELECT * FROM xb_extra_charges WHERE id = :i AND booking_id = :b AND customer_billable = :t', { i: id, b: bookingId, t: true }); if (!c) throw new HttpError(404, 'Charge not found.');
  if (c.customer_key === key) return c;
  if (c.customer_status !== 'pending') throw new HttpError(409, 'You already decided this charge.');
  const ok = b.decision === 'approve'; if (!ok && b.decision !== 'reject') throw new HttpError(422, 'decision must be approve or reject.');
  if (!ok && !String(b.reason || '').trim()) throw new HttpError(422, 'A reason is required to reject a charge.');
  await run("UPDATE xb_extra_charges SET customer_status = :cs, customer_reason = :r, customer_key = :k, status = :st, updated_at = CURRENT_TIMESTAMP WHERE id = :i", { cs: ok ? 'approved' : 'rejected', r: ok ? null : String(b.reason).slice(0, 255), k: key, st: ok ? 'approved' : 'disputed', i: id });
  if (ok) await require('./CrossBorderFlow').raiseInvoice(bookingId, 'extra', c.amount, c.currency, c.id).catch((e) => console.error('[xb] extra invoice:', e.message));
  return (await q('SELECT * FROM xb_extra_charges WHERE id = :i', { i: id }))[0];
}

/* ---- pass-through duties and taxes (Finance) ---- */
const passThrough = (shipmentId) => q('SELECT * FROM xb_pass_through_charges WHERE shipment_id = :s ORDER BY id', { s: shipmentId });
async function recordPassThrough(shipmentId, b, user) {
  const [sh] = await q('SELECT id, booking_id FROM shipments WHERE id = :s', { s: shipmentId }); if (!sh) throw new HttpError(404, 'Shipment not found.');
  const kind = ['duty', 'tax'].includes(b.kind) ? b.kind : 'duty';
  // Only an official assessment is billed, once: estimates stay on the quote.
  const reference = String(b.reference || '').trim().slice(0, 60); if (!reference) throw new HttpError(422, 'The official assessment number (reference) is required.');
  const [dup] = await q('SELECT amount, currency FROM xb_pass_through_charges WHERE shipment_id = :s AND kind = :k AND reference = :r', { s: shipmentId, k: kind, r: reference });
  if (dup) { if (Number(dup.amount) !== Number(amt(b.amount)) || dup.currency !== cur(b.currency)) throw new HttpError(409, 'That assessment number is already recorded with a different amount.'); return passThrough(shipmentId); }
  const [bk] = sh.booking_id ? await q('SELECT incoterm FROM bookings WHERE id = :b', { b: sh.booking_id }) : [];
  const [inc] = bk && bk.incoterm ? await q('SELECT duties_payer FROM xb_incoterms WHERE code = :c', { c: bk.incoterm }) : [];
  const payer = ['shipper', 'consignee', 'customer'].includes(b.payer) ? b.payer : (inc ? inc.duties_payer : 'consignee');
  const holds = !!b.holds_delivery;   // Finance decides; an unsettled/disputed duty can hold delivery per the Incoterm
  await run('INSERT INTO xb_pass_through_charges (shipment_id, booking_id, kind, amount, currency, payer, holds_delivery, reference, recorded_by, created_at, updated_at) VALUES (:s,:b,:k,:a,:c,:p,:h,:r,:u,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)',
    { s: shipmentId, b: sh.booking_id, k: kind, a: amt(b.amount), c: cur(b.currency), p: payer, h: holds, r: reference, u: user ? user.id : null });
  const rec = (await passThrough(shipmentId)).slice(-1)[0];
  if (sh.booking_id && payer !== 'shipper') await require('./CrossBorderFlow').raiseInvoice(sh.booking_id, 'duty', rec.amount, rec.currency, rec.id).catch((e) => console.error('[xb] duty invoice:', e.message));
  return passThrough(shipmentId);
}
async function settlePassThrough(id) { await run("UPDATE xb_pass_through_charges SET status = 'settled', holds_delivery = :f, settled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = :i", { f: false, i: id }); return (await q('SELECT * FROM xb_pass_through_charges WHERE id = :i', { i: id }))[0]; }
const deliveryHold = async (shipmentId) => (await q('SELECT 1 FROM xb_pass_through_charges WHERE shipment_id = :s AND holds_delivery = :t AND status <> :st', { s: shipmentId, t: true, st: 'settled' })).length > 0;

module.exports = { request, list, queue, decide, customerList, customerDecide, passThrough, recordPassThrough, settlePassThrough, deliveryHold };
