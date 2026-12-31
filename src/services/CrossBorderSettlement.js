'use strict';
/** Per-leg provider settlement: payable in the payout currency, held until POD, provider invoice, customs closure and claim checks pass. FX differences are separate, append-only entries. */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');
const Cur = require('./Currencies');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const toMinor = (v) => { const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(v ?? '0')); const n = BigInt(m[2] + (m[3] || '').slice(0, 2).padEnd(2, '0')); return m[1] ? -n : n; };
const fmt = (m) => { const neg = m < 0n; const a = (neg ? -m : m).toString().padStart(3, '0'); return (neg ? '-' : '') + a.slice(0, -2) + '.' + a.slice(-2); };
const rs = (v) => { const [i, f = ''] = String(v).split('.'); return BigInt(i + f.slice(0, 10).padEnd(10, '0')); };

/** Create (or return) the payable for a leg from its agreed payout. Approved expense reimbursements (border fees paid by the driver) are added. */
async function createPayable(legId) {
  const [ex] = await q('SELECT * FROM xb_provider_payables WHERE leg_id = :l', { l: legId }); if (ex) return ex;
  const [leg] = await q('SELECT * FROM xb_shipment_legs WHERE id = :l', { l: legId }); if (!leg) throw new HttpError(404, 'Leg not found.');
  if (!leg.payout_amount || !leg.payout_currency) throw new HttpError(422, 'The leg has no agreed payout and currency.');
  const reimb = (await q("SELECT amount, currency FROM xb_extra_charges WHERE leg_id = :l AND status = 'approved' AND bearer IN ('ashia','customer')", { l: legId })).filter((c) => c.currency === leg.payout_currency).reduce((s, c) => s + toMinor(c.amount), 0n);
  await run('INSERT INTO xb_provider_payables (leg_id, shipment_id, transporter_id, amount, currency, reimbursements, created_at, updated_at) VALUES (:l,:s,:t,:a,:c,:r,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)',
    { l: legId, s: leg.shipment_id, t: leg.transporter_id, a: leg.payout_amount, c: leg.payout_currency, r: fmt(reimb) });
  return (await q('SELECT * FROM xb_provider_payables WHERE leg_id = :l', { l: legId }))[0];
}
const forShipment = (shipmentId) => q('SELECT * FROM xb_provider_payables WHERE shipment_id = :s ORDER BY leg_id', { s: shipmentId });
async function setInvoice(legId, ref) { if (!String(ref || '').trim()) throw new HttpError(422, 'Provider invoice reference is required.'); await createPayable(legId); await run('UPDATE xb_provider_payables SET provider_invoice_ref = :r, updated_at = CURRENT_TIMESTAMP WHERE leg_id = :l', { r: String(ref).slice(0, 60), l: legId }); return createPayable(legId); }

/** Gate check (SRS 8.2 "Release provider payout"). Returns the list of blockers. */
async function blockers(legId) {
  const p = await createPayable(legId); const out = [];
  if (!(await q("SELECT 1 FROM xb_border_events WHERE shipment_id = :s AND type = 'POD_APPROVED' LIMIT 1", { s: p.shipment_id })).length) out.push('Proof of delivery is not approved.');
  if (!p.provider_invoice_ref) out.push('Provider invoice is missing.');
  if ((await q("SELECT 1 FROM xb_customs_filings WHERE shipment_id = :s AND status NOT IN ('approved','released') LIMIT 1", { s: p.shipment_id })).length) out.push('Customs filings are not closed.');
  if ((await q("SELECT 1 FROM xb_extra_charges WHERE shipment_id = :s AND status IN ('requested','paid_pending','awaiting_customer','disputed') LIMIT 1", { s: p.shipment_id })).length) out.push('Extra charges are still undecided or disputed.');
  try { if ((await q("SELECT 1 FROM claims WHERE shipment_id = :s AND status NOT IN ('Resolved','Closed','Rejected','Settled') LIMIT 1", { s: p.shipment_id })).length) out.push('Open claims on this shipment.'); } catch (e) { /* claims table optional */ }
  return out;
}
async function release(legId, user) {
  const b = await blockers(legId); if (b.length) throw new HttpError(409, 'Payout is held: ' + b.join(' '));
  { const [pp] = await q('SELECT * FROM xb_provider_payables WHERE leg_id = :l', { l: legId }); const r = (await q("SELECT amount, currency FROM xb_extra_charges WHERE leg_id = :l AND status = 'approved' AND bearer IN ('ashia','customer')", { l: legId })).filter((c) => c.currency === pp.currency).reduce((s, c) => s + toMinor(c.amount), 0n); await run('UPDATE xb_provider_payables SET reimbursements = :r WHERE leg_id = :l', { r: fmt(r), l: legId }); }
  const [p] = await q('SELECT * FROM xb_provider_payables WHERE leg_id = :l', { l: legId }); if (p.status === 'released') return p;
  const c = await Cur.get(p.currency); await run("UPDATE xb_provider_payables SET status = 'released', released_at = CURRENT_TIMESTAMP, released_by = :u, payout_rate_to_usd = :r, updated_at = CURRENT_TIMESTAMP WHERE leg_id = :l", { u: user ? user.id : null, r: c ? String(c.rate_to_usd) : null, l: legId });
  await recordFx(legId, p, c);
  return (await q('SELECT * FROM xb_provider_payables WHERE leg_id = :l', { l: legId }))[0];
}
/** Exchange difference: payout converted at the quote-time rate vs the rate used at release, in the quote's base currency. Appended as its own entry. */
async function recordFx(legId, p, c) {
  const [qt] = await q("SELECT * FROM xb_quotes WHERE booking_id = (SELECT booking_id FROM xb_shipment_legs WHERE id = :l) AND status = 'accepted' ORDER BY version DESC LIMIT 1", { l: legId }); if (!qt || !c) return;
  const snap = JSON.parse(qt.fx_snapshot); const qr = snap[p.currency] && snap[p.currency].rate_to_usd; const br = snap[qt.base_currency] && snap[qt.base_currency].rate_to_usd; if (!qr || !br) return;
  const amt = toMinor(p.amount); const atQuote = (amt * rs(qr) * 2n + rs(br)) / (rs(br) * 2n); const atPay = (amt * rs(c.rate_to_usd) * 2n + rs(br)) / (rs(br) * 2n); const diff = atPay - atQuote;
  if (diff === 0n) return;
  await run("INSERT INTO xb_fx_entries (booking_id, shipment_id, leg_id, kind, currency, base_currency, amount_base, quote_rate, actual_rate, note, created_at, updated_at) VALUES (:b,:s,:l,'payout',:c,:bc,:a,:qr,:ar,:n,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
    { b: qt.booking_id, s: p.shipment_id, l: legId, c: p.currency, bc: qt.base_currency, a: fmt(diff), qr, ar: String(c.rate_to_usd), n: 'Payout FX difference vs quote-time rate (positive = extra cost)' });
}
/** Append-only: corrections are reversal entries, never edits. */
async function reverseFx(id, reason, user) {
  if (!String(reason || '').trim()) throw new HttpError(422, 'A reason is required.');
  const [e] = await q('SELECT * FROM xb_fx_entries WHERE id = :i', { i: id }); if (!e) throw new HttpError(404, 'Entry not found.');
  if (e.kind === 'reversal' || (await q('SELECT 1 FROM xb_fx_entries WHERE reverses_id = :i', { i: id })).length) throw new HttpError(409, 'Entry is already reversed or is itself a reversal.');
  await run("INSERT INTO xb_fx_entries (booking_id, shipment_id, leg_id, kind, currency, base_currency, amount_base, reverses_id, note, created_at, updated_at) VALUES (:b,:s,:l,'reversal',:c,:bc,:a,:r,:n,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
    { b: e.booking_id, s: e.shipment_id, l: e.leg_id, c: e.currency, bc: e.base_currency, a: fmt(-toMinor(e.amount_base)), r: id, n: String(reason).slice(0, 255) });
  return fxEntries(e.booking_id);
}
const fxEntries = (bookingId) => q('SELECT * FROM xb_fx_entries WHERE booking_id = :b ORDER BY id', { b: bookingId });
/** Provider-side view: own payouts only, in the payout currency; never customer price or margin. */
const myPayouts = async (transporterId) => {
  const rows = await q('SELECT leg_id, shipment_id, amount, currency, reimbursements, status, released_at FROM xb_provider_payables WHERE transporter_id = :t ORDER BY id DESC', { t: transporterId });
  for (const r of rows) { const why = r.status === 'released' ? [] : await blockers(r.leg_id); r.hold_reasons = why; r.hold_reason = why.join(' ') || null; }
  return rows;
};

module.exports = { createPayable, forShipment, setInvoice, blockers, release, reverseFx, fxEntries, myPayouts };
