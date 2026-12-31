'use strict';
/** ETA recompute, exception actions (SRS 7.4, 13), cancellation after departure, partial delivery/claims, payment-side FX, and the periodic tick. */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');
const Ops = require('./CrossBorderOps');
const Cur = require('./Currencies');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const ts = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
const why = (b) => { const r = String((b || {}).reason || '').trim(); if (r.length < 3) throw new HttpError(422, 'A reason is required.'); return r.slice(0, 255); };
const custOf = async (sid) => (await q('SELECT customer_id, booking_id FROM shipments WHERE id = :s', { s: sid }))[0] || {};
const tell = async (sid, title, body, code) => { try { const c = await custOf(sid); if (c.customer_id) await require('./Notifier').notify(c.customer_id, 'shipment', title, body, { ...(code ? { code } : {}), booking_id: c.booking_id, shipment_id: sid }); } catch (e) { console.error('[cross-border] notify failed:', e.message); } };

/** ETA range from remaining progress + typical dwell at borders not yet left. Re-run after every milestone; customer is told if it moved by >12h. */
async function recomputeEta(shipmentId) {
  const [s] = await q('SELECT booking_id FROM shipments WHERE id = :s', { s: shipmentId }); if (!s || !s.booking_id) return null;
  const [bk] = await q('SELECT corridor_id FROM bookings WHERE id = :b', { b: s.booking_id }); if (!bk || !bk.corridor_id) return null;
  const [c] = await q('SELECT typical_transit_days FROM xb_corridors WHERE id = :c', { c: bk.corridor_id });
  const [last] = await q("SELECT type FROM xb_border_events WHERE shipment_id = :s AND type IN (" + Ops.MILESTONES.map((m) => `'${m}'`).join(',') + ') ORDER BY id DESC LIMIT 1', { s: shipmentId });
  const idx = last ? Ops.MILESTONES.indexOf(last.type) : -1; const remaining = Math.max(0, 1 - (idx + 1) / Ops.MILESTONES.length);
  const posts = await q('SELECT p.id, p.typical_dwell_hours FROM xb_corridor_border_posts l JOIN xb_border_posts p ON p.id = l.border_post_id WHERE l.corridor_id = :c', { c: bk.corridor_id });
  const done = (await q("SELECT COUNT(*) AS n FROM xb_border_events WHERE shipment_id = :s AND type = 'BORDER_DEPARTED_IMPORT'", { s: shipmentId }))[0].n > 0;
  const dwellH = done ? 0 : posts.reduce((a, p) => a + Number(p.typical_dwell_hours || 0), 0) * (idx >= Ops.MILESTONES.indexOf('BORDER_DEPARTED_EXPORT') ? 0.5 : 1);
  const driveH = remaining * Number(c.typical_transit_days) * 24; const now = Date.now();
  const min = new Date(now + (driveH * 0.9 + dwellH) * 36e5), max = new Date(now + (driveH * 1.25 + dwellH * 1.6) * 36e5);
  const [prev] = await q('SELECT * FROM xb_shipment_eta WHERE shipment_id = :s', { s: shipmentId });
  if (prev) await run('UPDATE xb_shipment_eta SET eta_min = :a, eta_max = :b, basis = :x, updated_at = CURRENT_TIMESTAMP WHERE shipment_id = :s', { a: ts(min), b: ts(max), x: last ? last.type : 'start', s: shipmentId });
  else await run('INSERT INTO xb_shipment_eta (shipment_id, eta_min, eta_max, basis, created_at, updated_at) VALUES (:s,:a,:b,:x,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { s: shipmentId, a: ts(min), b: ts(max), x: last ? last.type : 'start' });
  if (prev && Math.abs(new Date(String(prev.eta_max).replace(' ', 'T') + 'Z') - max) > 12 * 36e5) await tell(shipmentId, 'Revised ETA', 'Your estimated arrival has changed.', 'eta_changed');
  return { eta_min: ts(min), eta_max: ts(max) };
}
const eta = (shipmentId) => q('SELECT eta_min, eta_max, basis, updated_at FROM xb_shipment_eta WHERE shipment_id = :s', { s: shipmentId }).then((r) => r[0] || null);

const KINDS = ['pause_legs', 'resume_legs', 'change_border_post', 'trigger_relay', 'replace_provider', 'refused_entry', 'cargo_seized', 'inspection_mismatch', 'notify_customers', 'block_driver', 'replace_vehicle'];
/** Admin exception action. Every one needs a reason and is logged with history; the original data is never deleted. */
async function adminAction(shipmentId, b, user) {
  const kind = String(b.kind || ''); if (!KINDS.includes(kind)) throw new HttpError(422, `kind must be one of: ${KINDS.join(', ')}.`); const reason = why(b);
  const [s] = await q('SELECT id, booking_id FROM shipments WHERE id = :s', { s: shipmentId }); if (!s) throw new HttpError(404, 'Shipment not found.'); const detail = {};
  if (kind === 'replace_vehicle') { await require('./CrossBorderExtra').replaceVehicle(shipmentId, { ...b, reason }); }
  if (kind === 'pause_legs') await run("UPDATE xb_shipment_legs SET status = 'paused', updated_at = CURRENT_TIMESTAMP WHERE shipment_id = :s AND status IN ('planned','active')", { s: shipmentId });
  if (kind === 'resume_legs') await run("UPDATE xb_shipment_legs SET status = 'active', updated_at = CURRENT_TIMESTAMP WHERE shipment_id = :s AND status = 'paused'", { s: shipmentId });
  if (kind === 'change_border_post') { const [p] = await q('SELECT * FROM xb_border_posts WHERE id = :i', { i: b.border_post_id }); if (!p) throw new HttpError(422, 'Unknown border post.'); if (p.status === 'closed') throw new HttpError(422, 'The chosen border post is closed.'); await run('UPDATE xb_shipment_legs SET border_post_id = :p, updated_at = CURRENT_TIMESTAMP WHERE shipment_id = :s AND border_post_id IS NOT NULL AND status <> :d', { p: p.id, s: shipmentId, d: 'done' }); detail.border_post = p.name; }
  if (kind === 'trigger_relay') { await Ops.addLeg(shipmentId, { leg_type: 'relay', border_post_id: b.border_post_id || null, from_location: b.from_location, to_location: b.to_location }, user); }
  if (kind === 'replace_provider') {
    const [l] = await q('SELECT * FROM xb_shipment_legs WHERE id = :i AND shipment_id = :s', { i: b.leg_id, s: shipmentId }); if (!l) throw new HttpError(422, 'leg_id is required.');
    detail.replaced = { leg_id: l.id, old_transporter_id: l.transporter_id, old_vehicle_id: l.vehicle_id, old_driver_id: l.driver_id };
    await run("UPDATE xb_shipment_legs SET transporter_id = NULL, vehicle_id = NULL, driver_id = NULL, assignment_status = 'unassigned', status = 'planned', updated_at = CURRENT_TIMESTAMP WHERE id = :i", { i: l.id });
  }
  if (kind === 'block_driver') { if (!b.driver_id) throw new HttpError(422, 'driver_id is required.'); await run("UPDATE xb_driver_docs SET status = 'rejected', blocked_reason = :r WHERE driver_id = :d", { r: reason, d: b.driver_id }); detail.driver_id = b.driver_id; }
  if (kind === 'refused_entry') { await run("UPDATE xb_shipment_legs SET status = 'paused', updated_at = CURRENT_TIMESTAMP WHERE shipment_id = :s AND status = 'active'", { s: shipmentId }); }
  if (kind === 'cargo_seized') { await run("UPDATE shipments SET status = 'On Hold', hold_from_status = status, updated_at = CURRENT_TIMESTAMP WHERE id = :s AND status NOT IN ('Delivered','Cancelled','Returned','On Hold')", { s: shipmentId }).catch(() => {}); if (s.booking_id) await run("UPDATE bookings SET xb_review_flag = 'Cargo seized / entry refused: booking on hold', updated_at = CURRENT_TIMESTAMP WHERE id = :b", { b: s.booking_id }); await openClaim(shipmentId, 'Cargo seized / entry refused', b.claimed || 0); }
  if (kind === 'inspection_mismatch') { await run("UPDATE xb_provider_payables SET status = 'held', updated_at = CURRENT_TIMESTAMP WHERE shipment_id = :s AND status <> 'released'", { s: shipmentId }); await openClaim(shipmentId, 'Inspection mismatch', b.claimed || 0); }
  if (['pause_legs', 'change_border_post', 'refused_entry', 'cargo_seized'].includes(kind) || kind === 'notify_customers') await tell(shipmentId, kind === 'notify_customers' ? 'Shipment update' : 'Route affected', b.customer_message || 'The route is affected. A revised plan is being prepared.');
  await run('INSERT INTO xb_exceptions (shipment_id, booking_id, kind, reason, detail, user_id, created_at, updated_at) VALUES (:s,:b,:k,:r,:d,:u,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { s: shipmentId, b: s.booking_id, k: kind, r: reason, d: JSON.stringify({ ...detail, input: b }).slice(0, 4000), u: user ? user.id : null });
  recomputeEta(shipmentId).catch(() => {});
  return exceptions(shipmentId);
}
const exceptions = (shipmentId) => q('SELECT * FROM xb_exceptions WHERE shipment_id = :s ORDER BY id DESC', { s: shipmentId });
async function openClaim(shipmentId, type, claimed) {
  const c = await custOf(shipmentId); if (!c.customer_id) return null; const number = `CLM-X${Date.now().toString(36).toUpperCase()}`.slice(0, 20);
  await run("INSERT INTO claims (number, shipment_id, customer_id, type, claimed, status, created_at, updated_at) VALUES (:n,:s,:c,:t,:a,'Pending',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { n: number, s: shipmentId, c: c.customer_id, t: type.slice(0, 30), a: Number(claimed) || 0 }); return number;
}

/** Partial delivery: delivered vs outstanding per consignee line; shortage/damage opens a claim and blocks "fully delivered". */
async function recordDelivery(shipmentId, lines, user) {
  if (!Array.isArray(lines) || !lines.length) throw new HttpError(422, 'lines are required.'); let short = false;
  for (const l of lines) {
    const ordered = Number(l.ordered_qty), got = Number(l.delivered_qty), dmg = Number(l.damaged_qty || 0); if (!(ordered >= 0) || !(got >= 0) || !(dmg >= 0) || got > ordered) throw new HttpError(422, 'Quantities are invalid.');
    const bad = got < ordered || dmg > 0; if (bad && !l.evidence) throw new HttpError(422, 'Shortage or damage needs evidence (photos).'); short = short || bad;
    await run('INSERT INTO xb_delivery_lines (shipment_id, consignee, ordered_qty, delivered_qty, damaged_qty, evidence, created_at, updated_at) VALUES (:s,:c,:o,:d,:m,:e,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { s: shipmentId, c: l.consignee || null, o: ordered, d: got, m: dmg, e: l.evidence ? JSON.stringify(l.evidence) : null });
  }
  let claim = null; if (short) { claim = await openClaim(shipmentId, 'Shortage/damage', 0); await run("INSERT INTO xb_exceptions (shipment_id, kind, reason, created_at, updated_at) VALUES (:s,'partial_delivery','Shortage or damage recorded at delivery',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { s: shipmentId }); }
  return { fully_delivered: !short, claim, lines: await q('SELECT * FROM xb_delivery_lines WHERE shipment_id = :s ORDER BY id', { s: shipmentId }) };
}
const deliveryOutstanding = async (shipmentId) => (await q('SELECT COALESCE(SUM(ordered_qty - delivered_qty),0) AS n FROM xb_delivery_lines WHERE shipment_id = :s', { s: shipmentId }))[0].n;

/** Cancellation after departure: contract fee + return/storage cost, refund decided by Admin. All amounts exact decimals as strings. */
async function cancel(bookingId, b, user) {
  const [bk] = await q('SELECT id, status FROM bookings WHERE id = :b', { b: bookingId }); if (!bk) throw new HttpError(404, 'Booking not found.'); const reason = why(b);
  const cur = String(b.currency || '').toUpperCase(); if (!/^[A-Z]{3}$/.test(cur)) throw new HttpError(422, 'currency is required.');
  const m = (v) => { const s = String(v ?? 0); if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new HttpError(422, 'Amounts must be non-negative with up to 2 decimals.'); return s; };
  const [sh] = await q('SELECT id FROM shipments WHERE booking_id = :b LIMIT 1', { b: bookingId }); const departed = sh ? (await q("SELECT 1 FROM xb_border_events WHERE shipment_id = :s AND type IN ('PICKED_UP','IN_TRANSIT_ORIGIN') LIMIT 1", { s: sh.id })).length > 0 : false;
  await run('INSERT INTO xb_cancellations (booking_id, shipment_id, after_departure, fee, return_cost, currency, refund, reason, decided_by, created_at, updated_at) VALUES (:b,:s,:a,:f,:r,:c,:rf,:why,:u,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { b: bookingId, s: sh ? sh.id : null, a: departed, f: m(b.fee), r: m(b.return_cost), c: cur, rf: m(b.refund), why: reason, u: user ? user.id : null });
  await run("UPDATE bookings SET status = 'Cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = :b", { b: bookingId }); if (sh) await run("UPDATE xb_shipment_legs SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE shipment_id = :s AND status <> 'done'", { s: sh.id });
  return (await q('SELECT * FROM xb_cancellations WHERE booking_id = :b ORDER BY id DESC LIMIT 1', { b: bookingId }))[0];
}

/** Payment-side FX difference: customer paid at `actual_rate` (customer currency -> USD) vs the quote snapshot; recorded as its own append-only entry. */
async function recordPaymentFx(bookingId, b) {
  const [qt] = await q("SELECT * FROM xb_quotes WHERE booking_id = :b AND status = 'accepted' ORDER BY version DESC LIMIT 1", { b: bookingId }); if (!qt) throw new HttpError(409, 'No accepted quote.');
  const snap = JSON.parse(qt.fx_snapshot); const cc = qt.customer_currency; const qr = snap[cc] && snap[cc].rate_to_usd, br = snap[qt.base_currency] && snap[qt.base_currency].rate_to_usd; const ar = String(b.actual_rate || ''); if (!/^\d+(\.\d+)?$/.test(ar)) throw new HttpError(422, 'actual_rate (units of USD per 1 customer-currency unit) is required.');
  const sc = (v) => { const [i, f = ''] = String(v).split('.'); return BigInt(i + f.slice(0, 10).padEnd(10, '0')); }; const [i, f = ''] = String(b.amount || qt.customer_total).split('.'); const amt = BigInt(i + f.slice(0, 2).padEnd(2, '0')); const ref = b.payment_ref ? `pay:${b.payment_ref}` : null; if (ref && (await q('SELECT 1 FROM xb_fx_entries WHERE booking_id = :b AND note LIKE :r', { b: bookingId, r: ref + '%' })).length) return { duplicate: true };
  const at = (r) => (amt * sc(r) * 2n + sc(br)) / (sc(br) * 2n); const d = at(ar) - at(qr); if (d === 0n) return { diff: '0.00' };
  const neg = d < 0n, a = (neg ? -d : d).toString().padStart(3, '0'); const val = (neg ? '-' : '') + a.slice(0, -2) + '.' + a.slice(-2);
  await run("INSERT INTO xb_fx_entries (booking_id, kind, currency, base_currency, amount_base, quote_rate, actual_rate, note, created_at, updated_at) VALUES (:b,'payment',:c,:bc,:a,:qr,:ar,'Customer payment FX difference vs quote-time rate (positive = gain)',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { b: bookingId, c: cc, bc: qt.base_currency, a: val, qr, ar }); if (ref) await run('UPDATE xb_fx_entries SET note = :n WHERE id = (SELECT MAX(id) FROM xb_fx_entries WHERE booking_id = :b)', { n: `${ref} FX difference vs quote-time rate (positive = gain)`, b: bookingId });
  return { diff: val, base_currency: qt.base_currency };
}

/** Waiting beyond the corridor's free days (xb_corridors.free_days) at the daily waiting rate. Returns days charged and the amount (exact decimal string). */
async function waitingDue(shipmentId) {
  const [s] = await q('SELECT booking_id FROM shipments WHERE id = :s', { s: shipmentId }); const [c] = s && s.booking_id ? await q('SELECT c.free_days, c.waiting_rate, c.waiting_currency FROM bookings b JOIN xb_corridors c ON c.id = b.corridor_id WHERE b.id = :b', { b: s.booking_id }) : [];
  if (!c || !c.waiting_rate) return { days: 0, amount: '0.00', currency: null, rows: [] }; const rows = await q('SELECT id, arrival_at, departure_at FROM xb_border_dwell WHERE shipment_id = :s', { s: shipmentId }); let days = 0; const out = [];
  for (const r of rows) { const a = new Date(String(r.arrival_at).replace(' ', 'T') + 'Z').getTime(); const e = r.departure_at ? new Date(String(r.departure_at).replace(' ', 'T') + 'Z').getTime() : Date.now(); const d = Math.max(0, Math.ceil((e - a) / 864e5) - Number(c.free_days || 0)); days += d; out.push({ dwell_id: r.id, chargeable_days: d }); }
  const [i, f = ''] = String(c.waiting_rate).split('.'); const m = BigInt(i + f.slice(0, 2).padEnd(2, '0')) * BigInt(days); const a = m.toString().padStart(3, '0');
  return { days, amount: a.slice(0, -2) + '.' + a.slice(-2), currency: c.waiting_currency, rows: out };
}
/** Retention (SRS 15): identity numbers of expired travel documents are purged after the country's retention_days (xb_countries.retention_days; default XB_RETENTION_DEFAULT_DAYS or 5 years). Keeps the record, removes the personal number. */
async function retentionSweep() {
  const F = require('./CrossBorderFlow'); const def = Number(process.env.XB_RETENTION_DEFAULT_DAYS || 1825); const days = {}; for (const c of await q('SELECT code, retention_days FROM xb_countries')) days[c.code] = Number(c.retention_days || def); let n = 0;
  for (const d of await q('SELECT id, countries, expires_on FROM xb_driver_docs WHERE purged_at IS NULL')) { const first = String(d.countries || '').split(',')[0]; const keep = days[first] || def; if ((Date.now() - new Date(String(d.expires_on).slice(0, 10)).getTime()) / 864e5 > keep) { await run("UPDATE xb_driver_docs SET number = :x, purged_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = :i", { x: F.encrypt('PURGED'), i: d.id }); await F.logAccess(null, null, 'driver_doc', d.id, 'purge'); n++; } }
  return n;
}
/** Periodic tick: expire pending leg assignments, expire sent quotes, recompute ETAs of moving shipments, escalate missing relay partners, flag expiring/expired provider documents. Safe to run repeatedly. */
async function tick() {
  const out = { legs_expired: 0, quotes_expired: 0, etas: 0, relay_escalated: 0, docs_flagged: 0 }; const now = ts(new Date());
  await run("UPDATE xb_shipment_legs SET assignment_status = 'expired', updated_at = CURRENT_TIMESTAMP WHERE assignment_status = 'pending' AND response_due < :n", { n: now });
  for (const e of await q("SELECT id, booking_id FROM xb_quotes WHERE status = 'sent' AND fx_valid_until < :n", { n: now })) { await run("UPDATE xb_quotes SET status = 'expired', updated_at = CURRENT_TIMESTAMP WHERE id = :i", { i: e.id }); out.quotes_expired++; try { const [b] = await q('SELECT customer_id FROM bookings WHERE id = :b', { b: e.booking_id }); if (b) await require('./Notifier').notify(b.customer_id, 'quote', 'Quote expired', 'Your quote and its exchange rate have expired. Please request a new quote.', { code: 'quote_expired', booking_id: e.booking_id }); } catch (x) { /* best effort */ } }
  for (const s of await q("SELECT DISTINCT shipment_id FROM xb_shipment_legs WHERE status = 'active'")) { await recomputeEta(s.shipment_id).catch(() => {}); out.etas++; }
  for (const h of await q("SELECT h.id, h.shipment_id FROM xb_leg_handovers h WHERE h.status = 'pending' AND h.created_at < :c", { c: ts(new Date(Date.now() - 6 * 36e5)) })) { if (!(await q("SELECT 1 FROM xb_exceptions WHERE shipment_id = :s AND kind = 'relay_partner_absent' AND status = 'open'", { s: h.shipment_id })).length) { await run("INSERT INTO xb_exceptions (shipment_id, kind, reason, created_at, updated_at) VALUES (:s,'relay_partner_absent','Relay handover not confirmed after the 6h grace period; reassign the second leg.',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { s: h.shipment_id }); out.relay_escalated++; } }
  for (const d of await q('SELECT DISTINCT shipment_id FROM xb_border_dwell')) { const w = await waitingDue(d.shipment_id); if (w.days > 0 && w.currency) { const key = `auto-wait-${d.shipment_id}-${w.days}`; if (!(await q('SELECT 1 FROM xb_extra_charges WHERE request_key = :k', { k: key })).length) { const [s] = await q('SELECT booking_id FROM shipments WHERE id = :s', { s: d.shipment_id }); await run("INSERT INTO xb_extra_charges (shipment_id, booking_id, type, amount, currency, reason, evidence, emergency, status, request_key, created_at, updated_at) VALUES (:s,:b,'waiting',:a,:c,:r,:e,:f,'requested',:k,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { s: d.shipment_id, b: s ? s.booking_id : null, a: w.amount, c: w.currency, r: `Waiting beyond free time: ${w.days} chargeable day(s)`, e: JSON.stringify({ timer: w.rows }), f: false, k: key }); out.waiting_requested = (out.waiting_requested || 0) + 1; require('./CrossBorderFlow').toAdmins('Waiting charges have started', `Shipment ${d.shipment_id}: ${w.days} chargeable waiting day(s), ${w.amount} ${w.currency}.`, s ? s.booking_id : null); } } }
  const F = require('./CrossBorderFlow'); const WARN = (process.env.XB_EXPIRY_WARN_DAYS || '30,14,7').split(',').map(Number).filter(Boolean).sort((a, b) => a - b); const horizon = new Date(Date.now() + Math.max(...WARN) * 864e5).toISOString().slice(0, 10); out.expiry_notices = 0;
  const expiring = [...await q('SELECT pp.id, pp.transporter_id, pp.expires_on, t.name AS what, \'permit\' AS k FROM xb_provider_permits pp JOIN xb_permit_types t ON t.id = pp.permit_type_id WHERE pp.expires_on <= :h', { h: horizon }), ...await q('SELECT vp.id, vp.transporter_id, vp.expires_on, t.name AS what, \'vpermit\' AS k FROM xb_vehicle_permits vp JOIN xb_permit_types t ON t.id = vp.permit_type_id WHERE vp.expires_on <= :h', { h: horizon }), ...await q('SELECT id, transporter_id, expires_on, doc_type AS what, \'ddoc\' AS k FROM xb_driver_docs WHERE expires_on <= :h', { h: horizon })];
  for (const x of expiring) { const days = Math.ceil((new Date(String(x.expires_on).slice(0, 10)) - new Date(now.slice(0, 10))) / 864e5); const w = days < 0 ? 0 : WARN.find((d) => days <= d); if (w === undefined) continue; if (await F.once(`expiry-${x.k}-${x.id}-${w}`, async () => { const msg = days < 0 ? `Your ${x.what} expired ${-days} day(s) ago; assignments using it are blocked.` : `Your ${x.what} expires in ${days} day(s).`; await F.toPartner(x.transporter_id, days < 0 ? 'Document expired' : 'Document expiring', msg, { type: 'doc_expiry' }); await F.toAdmins('Provider document ' + (days < 0 ? 'expired' : 'expiring'), `Transporter ${x.transporter_id}: ${msg}`, null); })) out.expiry_notices++; }
  for (const e of await q("SELECT id, booking_id FROM xb_quotes WHERE status = 'sent' AND fx_valid_until BETWEEN :a AND :b", { a: now, b: ts(new Date(Date.now() + 24 * 36e5)) })) await F.once(`quote-expiring-${e.id}`, async () => { const [b] = await q('SELECT customer_id FROM bookings WHERE id = :b', { b: e.booking_id }); await F.toCustomer(b && b.customer_id, 'Quote expiring', 'Your quote expires tomorrow.', { code: 'quote_expiring', booking_id: e.booking_id, type: 'quote' }); });
  out.purged = await retentionSweep();
  out.docs_flagged = (await q('SELECT COUNT(*) AS n FROM xb_provider_permits WHERE expires_on < :d', { d: now.slice(0, 10) }))[0].n;
  return out;
}
module.exports = { retentionSweep, waitingDue, recomputeEta, eta, adminAction, exceptions, recordDelivery, deliveryOutstanding, cancel, recordPaymentFx, tick, KINDS };
