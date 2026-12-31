'use strict';
/**
 * Parcel & Express workflow. The backend alone changes a parcel's status (NEXT below is the status table of the workflow document).
 * Customer, Transporter, Driver, hub staff and Admin call the functions here; each change is one row in parcel_events.
 * DRAFT and QUOTED are the booking draft and its locked quote; a parcel_orders row starts at BOOKED.
 */
const crypto = require('crypto');
const { sequelize } = require('../models');
const { ApiError } = require('../utils/apiResponse');
const PR = require('../support/ParcelRates');
const CR = require('../support/CurrencyRule');

const q = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t || null });
const run = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, transaction: t || null });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const J = (v, d = {}) => { if (!v) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return d; } };
const str = (v, n = 255) => String(v == null ? '' : v).trim().slice(0, n);
const conflict = (m, code = 'INVALID_PARCEL_STATE') => new ApiError(409, m, {}, code);
const invalid = (f, m) => new ApiError(422, 'The given data was invalid.', { [f]: [m] });
const later = (minutes) => new Date(Date.now() + minutes * 60000);

const NEXT = {
  BOOKED: ['PAYMENT_PENDING', 'CANCELLED'],
  PAYMENT_PENDING: ['PAYMENT_CONFIRMED', 'EXPIRED', 'CANCELLED'],
  PAYMENT_CONFIRMED: ['ASSIGNED', 'CANCELLED'],
  ASSIGNED: ['PICKED_UP', 'PICKUP_FAILED', 'ON_HOLD', 'PAYMENT_CONFIRMED', 'CANCELLED'],
  PICKED_UP: ['AT_ORIGIN_HUB', 'OUT_FOR_DELIVERY', 'ON_HOLD', 'RETURN_AUTHORIZED'],
  AT_ORIGIN_HUB: ['IN_TRANSIT', 'ON_HOLD', 'RETURN_AUTHORIZED'],
  IN_TRANSIT: ['AT_DESTINATION_HUB', 'ON_HOLD'],
  AT_DESTINATION_HUB: ['OUT_FOR_DELIVERY', 'ON_HOLD', 'RETURN_AUTHORIZED'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'FAILED_ATTEMPT', 'ON_HOLD'],
  DELIVERED: ['CLOSED'],
  PICKUP_FAILED: ['ASSIGNED', 'CANCELLED'],
  FAILED_ATTEMPT: ['OUT_FOR_DELIVERY', 'AT_DESTINATION_HUB', 'ON_HOLD', 'RETURN_AUTHORIZED'],
  ON_HOLD: [],   // the previous status, CANCELLED (before pickup), RETURN_AUTHORIZED or CLOSED: see canMove
  RETURN_AUTHORIZED: ['RETURNING'],
  RETURNING: ['RETURNED', 'ON_HOLD'],
  RETURNED: ['CLOSED'],
  CANCELLED: ['CLOSED'],
  EXPIRED: [],
  CLOSED: [],
};
const BEFORE_PICKUP = ['BOOKED', 'PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'ASSIGNED', 'PICKUP_FAILED'];
function canMove(p, to) {
  if (p.status !== 'ON_HOLD') return (NEXT[p.status] || []).includes(to);
  if (to === p.prev_status) return true;
  if (to === 'CANCELLED') return BEFORE_PICKUP.includes(p.prev_status);
  if (to === 'RETURN_AUTHORIZED') return !BEFORE_PICKUP.includes(p.prev_status);
  return to === 'CLOSED' && p.claim_status === 'Settled';
}

// ── settings ──
const DEFAULTS = {
  attempt_limit: '3', accept_timeout_minutes: '30', quote_validity_minutes: '60', payment_timeout_minutes: '1440', same_day_cutoff: '14:00',
  hubs_enabled: '0', cancellation_fee_percent: '0', prohibited_items: 'Explosives, weapons, flammable liquids, gases, narcotics, live animals, cash',
};
async function settings() { const out = { ...DEFAULTS }; for (const r of await q('SELECT name, value FROM parcel_settings')) out[r.name] = r.value; return out; }
async function saveSettings(b) {
  const put = {};
  for (const k of ['attempt_limit', 'accept_timeout_minutes', 'quote_validity_minutes', 'payment_timeout_minutes']) {
    if (b[k] === undefined) continue; const v = Number(b[k]); if (!(Number.isInteger(v) && v >= 1 && v <= 100000)) throw invalid(k, 'Enter a whole number of 1 or more.'); put[k] = String(v);
  }
  if (b.cancellation_fee_percent !== undefined) { const v = Number(b.cancellation_fee_percent); if (!(v >= 0 && v <= 100)) throw invalid('cancellation_fee_percent', 'Enter 0 to 100.'); put.cancellation_fee_percent = String(v); }
  if (b.same_day_cutoff !== undefined) { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(str(b.same_day_cutoff))) throw invalid('same_day_cutoff', 'Use HH:MM.'); put.same_day_cutoff = str(b.same_day_cutoff); }
  if (b.hubs_enabled !== undefined) put.hubs_enabled = ['1', 'true', 'on'].includes(String(b.hubs_enabled)) ? '1' : '0';
  if (b.prohibited_items !== undefined) put.prohibited_items = str(b.prohibited_items, 1000);
  const t = new Date();
  for (const [name, value] of Object.entries(put)) {
    if (await one('SELECT id FROM parcel_settings WHERE name=:n', { n: name })) await run('UPDATE parcel_settings SET value=:v, updated_at=:t WHERE name=:n', { n: name, v: value, t });
    else await run('INSERT INTO parcel_settings (name, value, created_at, updated_at) VALUES (:n,:v,:t,:t)', { n: name, v: value, t });
  }
  return settings();
}
/** Why a level cannot be booked for this pickup date right now, or null. The cut-off is read in the pickup country's local time. */
async function cutoffReason(level, pickupDate, currency) {
  if (level !== 'same_day') return null;
  const { same_day_cutoff: cut } = await settings();
  const tz = currency === 'INR' ? 'Asia/Kolkata' : 'Africa/Douala';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  if (pickupDate && pickupDate > today) return null;
  return `${parts.hour}:${parts.minute}` > cut ? `Same-day booking closed at ${cut}. Choose next day (express).` : null;
}

// ── events and status changes ──
const logEvent = (p, e, t) => run(`INSERT INTO parcel_events (parcel_id, event_uid, from_status, to_status, action, actor_type, actor_id, note, data, conflict, created_at, updated_at)
  VALUES (:p,:u,:f,:to,:a,:at,:ai,:n,:d,:c,:t,:t)`, { p: p.id, u: e.uid || null, f: e.from === undefined ? p.status : e.from, to: e.to || null, a: e.action, at: (e.actor && e.actor.type) || 'system', ai: (e.actor && e.actor.id) || null, n: str(e.note) || null, d: e.data ? JSON.stringify(e.data) : null, c: !!e.conflict, t: new Date() }, t);

const load = async (id) => { const p = await one('SELECT * FROM parcel_orders WHERE id=:i', { i: Number(id) || 0 }); if (!p) throw new ApiError(404, 'Parcel not found.'); return p; };

/**
 * Change status. `set` = other columns to write with it. The update is conditional on the status read, so two writers cannot both win.
 */
async function move(p, to, actor, { action, note, data, set = {}, uid } = {}) {
  if (!canMove(p, to)) throw conflict(`A parcel that is ${p.status} cannot become ${to}.`);
  const cols = { ...set, status: to, updated_at: new Date() };
  if (to === 'ON_HOLD') { cols.prev_status = p.status; cols.hold_deadline = cols.hold_deadline || later(48 * 60); cols.hold_owner = cols.hold_owner || 'operations'; }
  else if (p.status === 'ON_HOLD') Object.assign(cols, { prev_status: null, hold_reason: null, hold_owner: null, hold_deadline: null });
  await sequelize.transaction(async (t) => {
    const keys = Object.keys(cols);
    const [, meta] = await run(`UPDATE parcel_orders SET ${keys.map((k) => `${k}=:${k}`).join(', ')} WHERE id=:_id AND status=:_from`, { ...cols, _id: p.id, _from: p.status }, t);
    const changed = meta && typeof meta === 'object' ? (meta.changes !== undefined ? meta.changes : meta.rowCount) : meta;
    if (changed === 0) throw conflict('The parcel changed while you were working. Reload and try again.');
    await logEvent(p, { uid, from: p.status, to, action: action || to.toLowerCase(), actor, note, data }, t);
  });
  const n = await load(p.id);
  if (to === 'CANCELLED' || (to === 'CLOSED' && p.status === 'DELIVERED')) await run('UPDATE bookings SET status=:s, updated_at=:t WHERE id=:i', { s: to === 'CANCELLED' ? 'Cancelled' : 'Completed', t: new Date(), i: n.booking_id });
  require('./Notifier').notify(n.customer_id, 'booking', `Parcel ${n.number}`, `Status: ${to.replace(/_/g, ' ').toLowerCase()}${note ? `. ${note}` : ''}`, { booking_id: n.booking_id, parcel_id: n.id, status: to }).catch(() => {});
  return n;
}

/**
 * Offline-safe wrapper: an event id is applied once. A replay returns the current parcel; an event that no longer fits the status is kept
 * for review (conflict) and the server status stands.
 */
async function once(parcelId, uid, actor, action, fn) {
  const p = await sync(await load(parcelId));
  const key = uid ? `${actor.type}:${actor.id}:${str(uid, 50)}` : null;
  if (key) { const seen = await one('SELECT parcel_id, conflict FROM parcel_events WHERE event_uid=:u', { u: key }); if (seen) { if (seen.conflict) throw conflict('This event conflicts with a newer status and was sent for review.', 'SYNC_CONFLICT'); return { ...(await load(seen.parcel_id)), duplicate: true }; } }
  try { return await fn(p, key); } catch (e) {
    if (key && e instanceof ApiError && e.status === 409) { await logEvent(p, { uid: key, action, actor, note: e.message, conflict: true }); throw conflict(`${e.message} The event was sent for review.`, 'SYNC_CONFLICT'); }
    throw e;
  }
}

// ── booking -> parcel, payment, expiry ──
const hubFor = async (city) => { const c = str(city).split(',')[0].toLowerCase(); const h = c && await one('SELECT code FROM parcel_hubs WHERE active=:y AND LOWER(city)=:c ORDER BY id LIMIT 1', { y: true, c }); return h ? h.code : null; };
const DAYS = { same_day: 0, express: 1, standard: 3, economy: 5 };

/** Called after a parcel booking is submitted. Safe to call again. */
async function onSubmitted(bookingId) {
  const have = await one('SELECT id FROM parcel_orders WHERE booking_id=:b', { b: bookingId }); if (have) return sync(await load(have.id));
  const b = await one('SELECT * FROM bookings WHERE id=:i', { i: bookingId }); if (!b) return null;
  const det = await one('SELECT extra FROM booking_cargo_details WHERE booking_id=:b', { b: bookingId }); const ex = J(det && det.extra);
  if (!ex.parcel) return null;
  const s = await settings(); const level = ex.parcel.service_level || 'standard';
  const useHubs = s.hubs_enabled === '1' && ['standard', 'economy'].includes(level);
  const oh = useHubs ? await hubFor(b.origin) : null; const dh = useHubs ? await hubFor(b.destination) : null;
  const t = new Date(); const number = `PCL-${String(bookingId).padStart(6, '0')}`;
  await run(`INSERT INTO parcel_orders (booking_id, customer_id, number, status, level, amount, currency, pricing, promised_at, origin_hub, destination_hub, attempts, refund_due, created_at, updated_at)
    VALUES (:b,:c,:n,'BOOKED',:l,:a,:cur,:pr,:pm,:oh,:dh,0,0,:t,:t)`,
  { b: bookingId, c: b.customer_id, n: number, l: level, a: Number(b.amount) || 0, cur: b.currency || 'XAF', pr: JSON.stringify(ex.pricing || null), pm: new Date(Date.parse(b.pickup_date || t) + ((DAYS[level] ?? 3) + 0.75) * 86400000), oh: oh && dh ? oh : null, dh: oh && dh ? dh : null, t });
  const p = await one('SELECT * FROM parcel_orders WHERE booking_id=:b', { b: bookingId });
  await logEvent(p, { from: 'QUOTED', to: 'BOOKED', action: 'booked', actor: { type: 'customer', id: b.customer_id } });
  return sync(p);
}

/** Bring a parcel up to date with what happened elsewhere (price set, payment verified). */
async function sync(p) {
  if (!['BOOKED', 'PAYMENT_PENDING'].includes(p.status) && !(p.status === 'ON_HOLD' && p.revised)) return p;
  const b = await one('SELECT amount, currency, payment_status, status FROM bookings WHERE id=:i', { i: p.booking_id }); if (!b) return p;
  if (p.status === 'BOOKED' && Number(b.amount) > 0) {
    const inv = await sequelize.transaction((tx) => require('./FreightAdminSync').raiseInvoiceForPriced(p.booking_id, tx));
    if (inv || b.payment_status) p = await move(p, 'PAYMENT_PENDING', { type: 'system' }, { action: 'payment_requested', set: { amount: Number(b.amount), currency: b.currency || p.currency } });
  }
  const inv = await one("SELECT amount, paid FROM invoices WHERE booking_id=:b AND deleted_at IS NULL ORDER BY id LIMIT 1", { b: p.booking_id });
  const paid = ['Paid', 'On Credit'].includes(b.payment_status) || (inv && Number(inv.amount) > 0 && Number(inv.paid || 0) >= Number(inv.amount));
  if (!paid) return p;
  if (p.status === 'PAYMENT_PENDING') { p = await move(p, 'PAYMENT_CONFIRMED', { type: 'system' }, { action: 'payment_verified', set: { paid_at: new Date() } }); return offerNext(p); }
  if (p.status === 'ON_HOLD' && J(p.revised).state === 'approved') return move(p, p.prev_status, { type: 'system' }, { action: 'difference_paid', set: { revised: JSON.stringify({ ...J(p.revised), state: 'paid' }) } });
  return p;
}

// ── assignment ──
/** Offer to one eligible transporter at a time; those who let it lapse or declined are not asked again. */
async function offerNext(p) {
  if (p.status !== 'PAYMENT_CONFIRMED') return p;
  const tried = J(p.tried, []);
  const t = (await q("SELECT id FROM transporters WHERE deleted_at IS NULL AND status IN ('Active','Approved','Verified') ORDER BY id")).find((x) => !tried.includes(Number(x.id)));
  const { accept_timeout_minutes: m } = await settings();
  await run('UPDATE parcel_orders SET offered_to=:o, offer_deadline=:d, updated_at=:t WHERE id=:i', { o: t ? t.id : null, d: t ? later(Number(m)) : null, t: new Date(), i: p.id });
  if (t) { try { require('./SmartAlert').notifyPartner(t.id, 'New parcel job', `Parcel ${p.number} (${p.level.replace('_', ' ')}) is offered to you. Accept within ${m} minutes.`, { notification_type: 'parcel_offer', parcel_id: p.id }); } catch (e) { /* push is best effort */ } }
  else if (!(await one("SELECT id FROM parcel_events WHERE parcel_id=:p AND action='no_transporter_available'", { p: p.id }))) { await logEvent(p, { action: 'no_transporter_available', note: 'No eligible transporter. The customer may cancel for a refund.' }); require('./Notifier').notify(p.customer_id, 'booking', `Parcel ${p.number}`, 'No transporter is available yet. You can wait or cancel for a refund.', { booking_id: p.booking_id, parcel_id: p.id }).catch(() => {}); }
  return load(p.id);
}
async function release(p, transporterId, actor, note) {
  const tried = [...new Set([...J(p.tried, []), Number(transporterId)])];
  await run('UPDATE parcel_orders SET tried=:tr, offered_to=NULL, offer_deadline=NULL WHERE id=:i', { tr: JSON.stringify(tried), i: p.id });
  await logEvent(p, { action: 'offer_released', actor, note, data: { transporter_id: Number(transporterId) } });
  return offerNext(await load(p.id));
}
async function accept(id, transporterId, driverId, actor, runCode) {
  let p = await sync(await load(id));
  const mine = Number(p.transporter_id) === Number(transporterId);
  if (!(p.status === 'PAYMENT_CONFIRMED' && Number(p.offered_to) === Number(transporterId)) && !(mine && ['ASSIGNED', 'PICKUP_FAILED'].includes(p.status))) throw conflict('This parcel is not offered to you.');
  if (p.offer_deadline && !mine && new Date(p.offer_deadline) < new Date()) { await release(p, transporterId, { type: 'system' }, 'Not accepted in time'); throw conflict('The time to accept this parcel has passed.', 'OFFER_EXPIRED'); }
  const d = await one('SELECT id FROM drivers WHERE id=:d AND transporter_id=:t AND deleted_at IS NULL', { d: Number(driverId) || 0, t: transporterId });
  if (!d) throw invalid('driver_id', 'Choose one of your drivers.');
  const set = { transporter_id: transporterId, driver_id: d.id, offered_to: null, offer_deadline: null, run_code: runCode || p.run_code || `RUN-${d.id}-${new Date().toISOString().slice(0, 10)}` };
  if (p.status === 'ASSIGNED') { await run('UPDATE parcel_orders SET driver_id=:d, run_code=:r, updated_at=:t WHERE id=:i', { d: d.id, r: set.run_code, t: new Date(), i: p.id }); await logEvent(p, { action: 'driver_changed', actor }); return load(p.id); }
  return move(p, 'ASSIGNED', actor, { action: 'assigned', set });
}

// ── pickup ──
/** New freight for measured weight and size, in the parcel's own currency (same lane and level as booked). */
function reprice(p, m) {
  const pr = J(p.pricing, null); if (!pr || !(pr.distance_km >= 0)) return null;
  const r = PR.price({ km: pr.distance_km, weight_kg: m.weight_kg, dimensions: m.dimensions, service_level: p.level });
  return { amount: CR.round(Number(p.amount) + (r.freight - pr.base_freight_xaf) * (pr.fx_rate || 1), p.currency), chargeable_kg: r.chargeable_kg, base_freight_xaf: r.freight, band_kg: r.band_kg, zone: r.zone };
}
const addEvidence = (p, key, value) => run('UPDATE parcel_orders SET evidence=:e WHERE id=:i', { e: JSON.stringify({ ...J(p.evidence), [key]: value }), i: p.id });

async function pickup(p, b, photos, actor, uid) {
  if (p.status !== 'ASSIGNED') throw conflict(`Pickup is not allowed while the parcel is ${p.status}.`);
  if (![true, 'true', '1', 1].includes(b.sender_verified)) throw invalid('sender_verified', 'Confirm that you verified the sender.');
  if (str(b.barcode) !== p.number) throw invalid('barcode', `Scan the parcel label (${p.number}).`);
  if (!(Number(b.pieces) >= 1 && Number.isInteger(Number(b.pieces)))) throw invalid('pieces', 'Count the pieces.');
  const dims = { length_cm: Number(b.length_cm), width_cm: Number(b.width_cm), height_cm: Number(b.height_cm) };
  if (!(Number(b.weight_kg) > 0)) throw invalid('weight_kg', 'Weigh the parcel.');
  if (!Object.values(dims).every((v) => v > 0)) throw invalid('length_cm', 'Measure length, width and height (cm).');
  if (!photos.length) throw invalid('photo', 'Take a photo of the parcel (multipart field "photo").');
  const measured = { weight_kg: Number(b.weight_kg), dimensions: dims, pieces: Number(b.pieces) };
  await addEvidence(p, 'pickup', { ...measured, photos: photos.map((f) => f.path), at: new Date().toISOString() });
  p = await load(p.id);
  let next = null; try { next = reprice(p, measured); } catch (e) { return move(p, 'ON_HOLD', actor, { action: 'pickup_hold', note: e.message, uid, set: { hold_reason: str(e.message) } }); }
  const old = Number(p.amount);
  if (next && next.amount > old && !(J(p.revised).state === 'paid' && next.amount <= J(p.revised).amount)) {
    return move(p, 'ON_HOLD', actor, { action: 'weight_mismatch', uid, note: `Measured parcel costs ${next.amount} ${p.currency} (booked ${old}). Approve the new quote to continue.`, set: { hold_reason: 'Weight or size higher than booked', hold_owner: 'customer', revised: JSON.stringify({ state: 'awaiting_customer', amount: next.amount, previous: old, chargeable_kg: next.chargeable_kg, base_freight_xaf: next.base_freight_xaf }) } });
  }
  const set = {};
  if (next && next.amount < old && p.paid_at) Object.assign(set, { refund_due: CR.round(Number(p.refund_due) + old - next.amount, p.currency), refund_status: 'Due', amount: next.amount });
  return move(p, 'PICKED_UP', actor, { action: 'picked_up', uid, data: measured, set });
}
async function pickupFailed(p, b, photos, actor, uid) {
  if (!str(b.reason)) throw invalid('reason', 'Say why the pickup failed.');
  if (!photos.length) throw invalid('photo', 'Attach a photo as evidence.');
  if (p.status !== 'ASSIGNED') throw conflict(`Pickup cannot fail while the parcel is ${p.status}.`);
  await addEvidence(p, 'pickup_failed', { reason: str(b.reason), photos: photos.map((f) => f.path) });
  return move(p, 'PICKUP_FAILED', actor, { action: 'pickup_failed', note: str(b.reason), uid });
}

/** Customer answers a revised quote (higher weight, or a new delivery address). */
async function answerRevised(p, approve, actor) {
  const r = J(p.revised); if (p.status !== 'ON_HOLD' || r.state !== 'awaiting_customer') throw conflict('There is no revised quote waiting for you.');
  if (!approve) return cancel(p, actor, 'Revised quote declined');
  const diff = CR.round(r.amount - Number(p.amount), p.currency);
  const pricing = { ...J(p.pricing), ...(r.base_freight_xaf ? { base_freight_xaf: r.base_freight_xaf } : {}), ...(r.distance_km !== undefined ? { distance_km: r.distance_km } : {}) };
  await sequelize.transaction(async (t) => {
    const now = new Date();
    await run("UPDATE bookings SET amount=:a, payment_status='Partially Paid', updated_at=:t WHERE id=:i", { a: r.amount, t: now, i: p.booking_id }, t);
    const inv = await one('SELECT id FROM invoices WHERE booking_id=:b AND deleted_at IS NULL ORDER BY id LIMIT 1', { b: p.booking_id }, t);
    if (inv) {
      await run('UPDATE invoices SET amount=:a, subtotal=:a, updated_at=:t WHERE id=:i', { a: r.amount, t: now, i: inv.id }, t);
      await run('INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, tax_rate, discount, line_total, created_at, updated_at) VALUES (:i,:d,1,:a,0,0,:a,:t,:t)', { i: inv.id, d: 'Parcel price revision', a: diff, t: now }, t);
    }
    await run('UPDATE parcel_orders SET amount=:a, pricing=:p, revised=:r WHERE id=:i', { a: r.amount, p: JSON.stringify(pricing), r: JSON.stringify({ ...r, state: 'approved' }), i: p.id }, t);
    await logEvent(p, { action: 'revised_quote_approved', actor, data: { difference: diff } }, t);
  });
  return sync(await load(p.id));
}

// ── cancel, return, hold ──
async function cancel(p, actor, reason) {
  if (!canMove(p, 'CANCELLED')) throw conflict('A parcel can only be cancelled before pickup.');
  const set = { offered_to: null, offer_deadline: null };
  if (p.paid_at) {
    const fee = Number((await settings()).cancellation_fee_percent); const inv = await one('SELECT paid FROM invoices WHERE booking_id=:b AND deleted_at IS NULL ORDER BY id LIMIT 1', { b: p.booking_id });
    const back = CR.round((inv && Number(inv.paid) > 0 ? Number(inv.paid) : Number(p.amount)) * (1 - fee / 100), p.currency);
    if (back > 0) Object.assign(set, { refund_due: back, refund_status: 'Due' });
  }
  const n = await move(p, 'CANCELLED', actor, { action: 'cancelled', note: reason, set });
  return tryClose(n);
}
/** Records a refund already paid back through the payment provider or wallet; ASHIA does not move money here. */
async function markRefunded(p, reference, actor) {
  if (p.refund_status !== 'Due') throw conflict('No refund is due on this parcel.');
  if (!str(reference)) throw invalid('reference', 'Enter the payment reference of the refund.');
  await run("UPDATE parcel_orders SET refund_status='Refunded', refund_reference=:r, updated_at=:t WHERE id=:i", { r: str(reference, 60), t: new Date(), i: p.id });
  await logEvent(p, { action: 'refunded', actor, note: `${p.refund_due} ${p.currency} (ref ${str(reference, 60)})` });
  return tryClose(await load(p.id));
}
async function hold(p, b, actor, uid) {
  if (!str(b.reason)) throw invalid('reason', 'Give the reason for the hold.');
  const claim = ['damaged', 'lost', 'missing'].includes(str(b.type));
  return move(p, 'ON_HOLD', actor, { action: claim ? `claim_${str(b.type)}` : 'hold', note: str(b.reason), uid, set: { hold_reason: str(b.reason), ...(claim ? { claim_status: 'Open', claim_note: str(b.reason) } : {}) } });
}
async function resolveHold(p, b, actor) {
  if (p.status !== 'ON_HOLD') throw conflict('The parcel is not on hold.');
  if (J(p.revised).state === 'awaiting_customer' && b.outcome !== 'cancel') throw conflict('The customer must answer the revised quote first.');
  if (b.outcome === 'resume') return move(p, p.prev_status, actor, { action: 'hold_resolved', note: str(b.note) });
  if (b.outcome === 'cancel') return cancel(p, actor, str(b.note) || 'Cancelled from hold');
  if (b.outcome === 'return') return move(p, 'RETURN_AUTHORIZED', actor, { action: 'return_authorized', note: str(b.note) });
  throw invalid('outcome', 'Use resume, cancel or return.');
}
async function settleClaim(p, b, actor) {
  if (p.claim_status !== 'Open') throw conflict('No open claim on this parcel.');
  if (!str(b.note)) throw invalid('note', 'Record the outcome of the claim.');
  await run("UPDATE parcel_orders SET claim_status='Settled', claim_note=:n, updated_at=:t WHERE id=:i", { n: str(b.note), t: new Date(), i: p.id });
  await logEvent(p, { action: 'claim_settled', actor, note: str(b.note) });
  const n = await load(p.id);
  if (n.status === 'ON_HOLD' && [true, 'true', '1', 'on'].includes(b.lost)) return move(n, 'CLOSED', actor, { action: 'closed_lost', note: str(b.note) });
  return n.status === 'DELIVERED' ? tryClose(n) : n;
}

// ── hubs ──
async function hubScan(b, actor, uid) {
  const hub = await one('SELECT code FROM parcel_hubs WHERE code=:c AND active=:y', { c: str(b.hub_code).toUpperCase(), y: true }); if (!hub) throw invalid('hub_code', 'Unknown hub.');
  if (!['arrival', 'departure'].includes(b.scan)) throw invalid('scan', 'Use arrival or departure.');
  const row = await one('SELECT id FROM parcel_orders WHERE number=:n', { n: str(b.barcode) }); if (!row) throw new ApiError(404, 'Parcel not found.');
  if (actor.type === 'partner') { const p = await load(row.id); if (Number(p.transporter_id) !== Number(actor.id)) throw new ApiError(404, 'Parcel not found.'); }
  return once(row.id, uid, actor, `hub_${b.scan}`, async (p, key) => {
    const set = { current_hub: hub.code };
    if (b.scan === 'departure') {
      if (p.status !== 'AT_ORIGIN_HUB') throw conflict(`Departure is not allowed while the parcel is ${p.status}.`);
      if (!str(b.manifest_code)) throw invalid('manifest_code', 'Put the parcel on a manifest before it leaves.');
      return move(p, 'IN_TRANSIT', actor, { action: 'hub_departure', uid: key, set: { ...set, manifest_code: str(b.manifest_code, 30) } });
    }
    if (p.status === 'PICKED_UP') { if (p.origin_hub !== hub.code) throw conflict(`This parcel is routed through ${p.origin_hub || 'no hub'}.`); return move(p, 'AT_ORIGIN_HUB', actor, { action: 'hub_arrival', uid: key, set }); }
    if (p.status === 'IN_TRANSIT') {
      if (p.destination_hub !== hub.code) return move(p, 'ON_HOLD', actor, { action: 'misrouted', note: `Scanned at ${hub.code}, expected ${p.destination_hub}. Re-route it.`, uid: key, set: { ...set, hold_reason: 'Routed to the wrong hub' } });
      return move(p, 'AT_DESTINATION_HUB', actor, { action: 'hub_arrival', uid: key, set });
    }
    throw conflict(`An arrival scan is not allowed while the parcel is ${p.status}.`);
  });
}
/** Parcels on the manifest that were not scanned at arrival are held for tracing. */
async function reconcileManifest(code, barcodes, actor) {
  if (!str(code)) throw invalid('manifest_code', 'The manifest code is required.');
  const seen = new Set((Array.isArray(barcodes) ? barcodes : []).map((x) => str(x)));
  const rows = await q("SELECT * FROM parcel_orders WHERE manifest_code=:m AND status='IN_TRANSIT'" + (actor.type === 'partner' ? ' AND transporter_id=:a' : ''), { m: str(code), a: actor.id });
  const missing = [];
  for (const p of rows.filter((x) => !seen.has(x.number))) { await move(p, 'ON_HOLD', actor, { action: 'missing_from_manifest', note: `Not on arrival of ${str(code)}. Trace from ${p.current_hub}.`, set: { hold_reason: 'Missing from manifest' } }); missing.push(p.number); }
  return { manifest_code: str(code), missing };
}

// ── delivery and return ──
const C = () => require('../controllers/Api/MobileAuthController').helpers;
const party = async (p, type) => (await one('SELECT name, phone, address, city FROM booking_addresses WHERE booking_id=:b AND type=:t ORDER BY id LIMIT 1', { b: p.booking_id, t: type })) || {};
const otpLogin = (p, phone) => `${C().normPhone(phone)}#p${p.id}`;
const otpPurpose = (p) => (p.status === 'RETURNING' ? 'return' : 'delivery');

async function startDelivery(p, actor, uid) {
  if (p.destination_hub && p.status === 'PICKED_UP') throw conflict('This parcel goes through the hubs first.');
  if (p.status === 'FAILED_ATTEMPT' && p.attempts >= Number((await settings()).attempt_limit)) throw conflict('The attempt limit is reached. Operations must authorise a return.', 'ATTEMPT_LIMIT');
  return move(p, 'OUT_FOR_DELIVERY', actor, { action: 'out_for_delivery', uid, set: { otp_fallback: null } });
}
/** Code to the receiver (delivery) or to the sender (return). */
async function sendOtp(p, actor) {
  if (!['OUT_FOR_DELIVERY', 'RETURNING'].includes(p.status)) throw conflict('A code is only sent during delivery or return.');
  const a = await party(p, p.status === 'RETURNING' ? 'Pickup' : 'Delivery'); if (!a.phone) throw invalid('phone', 'There is no phone number for this contact.');
  // the delivery code goes through the same createOtp store as truck deliveries; 'delivery' purpose needs no SMS gateway to be created
  const code = await C().createOtp(otpLogin(p, a.phone), 'delivery');
  const sent = await require('./DeliveryOtp').send({ code, phone: C().normPhone(a.phone), ref: p.number, customerId: p.customer_id, bookingId: p.booking_id });
  await logEvent(p, { action: `${otpPurpose(p)}_otp_sent`, actor, data: { sms_status: sent.sms_status } });
  return { sent: sent.sms_status === 'sent', delivery: sent, ...C().devOtp(code) };
}
const verifyOtp = async (p, type, code) => C().checkOtp(otpLogin(p, (await party(p, type)).phone), 'delivery', code);

async function deliver(p, b, files, actor, uid) {
  if (p.status !== 'OUT_FOR_DELIVERY') throw conflict(`Delivery is not allowed while the parcel is ${p.status}.`);
  if (!str(b.receiver_name)) throw invalid('receiver_name', 'Record who received the parcel.');
  if (!files.length) throw invalid('photo', 'Attach the proof of delivery (photo or signature).');
  const fb = J(p.otp_fallback);
  if (fb.state !== 'approved') { if (!str(b.otp)) throw invalid('otp', 'Enter the code given by the receiver.'); await verifyOtp(p, 'Delivery', str(b.otp)); }
  await addEvidence(p, 'pod', { receiver_name: str(b.receiver_name), verified_by: fb.state === 'approved' ? 'fallback' : 'otp', files: files.map((f) => f.path), at: new Date().toISOString() });
  const n = await move(p, 'DELIVERED', actor, { action: 'delivered', uid });
  return tryClose(n);
}
async function requestFallback(p, b, files, actor) {
  if (p.status !== 'OUT_FOR_DELIVERY') throw conflict('The fallback is only for a delivery in progress.');
  if (!str(b.reason)) throw invalid('reason', 'Say why the code cannot be used.');
  if (!str(b.id_type) || !str(b.id_number)) throw invalid('id_number', 'Record the receiver identity document.');
  if (!files.length) throw invalid('photo', 'Attach a photo of the identity evidence.');
  await run('UPDATE parcel_orders SET otp_fallback=:f, updated_at=:t WHERE id=:i', { f: JSON.stringify({ state: 'requested', reason: str(b.reason), id_type: str(b.id_type, 40), id_number: str(b.id_number, 60), files: files.map((f) => f.path) }), t: new Date(), i: p.id });
  await logEvent(p, { action: 'otp_fallback_requested', actor, note: str(b.reason) });
  return load(p.id);
}
async function decideFallback(p, b, actor) {
  const fb = J(p.otp_fallback); if (fb.state !== 'requested') throw conflict('No fallback request is waiting.');
  if (!str(b.note)) throw invalid('note', 'Record what you checked.');
  const state = b.decision === 'approve' ? 'approved' : 'rejected';
  await run('UPDATE parcel_orders SET otp_fallback=:f, updated_at=:t WHERE id=:i', { f: JSON.stringify({ ...fb, state, decided_by: actor.id, note: str(b.note) }), t: new Date(), i: p.id });
  await logEvent(p, { action: `otp_fallback_${state}`, actor, note: str(b.note) });
  return load(p.id);
}
async function failAttempt(p, b, files, actor, uid) {
  const REASONS = ['absent', 'refused', 'wrong_address', 'other'];
  if (!REASONS.includes(b.reason)) throw invalid('reason', `Use one of: ${REASONS.join(', ')}.`);
  if (!files.length) throw invalid('photo', 'Attach a photo as evidence.');
  if (p.status !== 'OUT_FOR_DELIVERY') throw conflict(`An attempt cannot fail while the parcel is ${p.status}.`);
  await addEvidence(p, `attempt_${p.attempts + 1}`, { reason: b.reason, note: str(b.note), files: files.map((f) => f.path) });
  return move(p, 'FAILED_ATTEMPT', actor, { action: 'failed_attempt', note: `${b.reason}${b.note ? `: ${str(b.note, 180)}` : ''}`, uid, set: { attempts: p.attempts + 1 } });
}
async function authorizeReturn(p, actor, note) {
  if (p.status === 'FAILED_ATTEMPT' && !str(note) && p.attempts < Number((await settings()).attempt_limit)) throw invalid('note', 'The attempt limit is not reached: record the approved request.');
  return move(p, 'RETURN_AUTHORIZED', actor, { action: 'return_authorized', note: str(note) });
}
async function returned(p, b, files, actor, uid) {
  if (p.status !== 'RETURNING') throw conflict(`A return cannot be completed while the parcel is ${p.status}.`);
  if (!files.length) throw invalid('photo', 'Attach the proof of return.');
  if (!str(b.otp)) throw invalid('otp', 'Enter the code given by the sender.');
  await verifyOtp(p, 'Pickup', str(b.otp));
  await addEvidence(p, 'return', { files: files.map((f) => f.path), at: new Date().toISOString() });
  return tryClose(await move(p, 'RETURNED', actor, { action: 'returned', uid }));
}

/** Delivery address change. Re-priced when the city changes; a dearer lane needs the customer's approval. */
async function changeAddress(p, b, actor, distanceKm) {
  if (!['BOOKED', 'PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'ASSIGNED', 'PICKED_UP', 'FAILED_ATTEMPT'].includes(p.status)) throw conflict('The delivery address cannot be changed at this stage.');
  if (!str(b.delivery_address)) throw invalid('delivery_address', 'Enter the new address.');
  const bk = await one('SELECT origin, destination FROM bookings WHERE id=:i', { i: p.booking_id });
  const city = str(b.destination, 80) || bk.destination; const t = new Date(); let next = null;
  if (city.toLowerCase() !== String(bk.destination).toLowerCase()) {
    if (['BOOKED', 'PAYMENT_PENDING', 'PAYMENT_CONFIRMED'].includes(p.status)) throw conflict('To change the delivery city before assignment, cancel and book again.');
    if (p.destination_hub) throw conflict('The delivery city of a hub parcel cannot be changed. Contact support.');
    if (CR.placeCountry(city) !== CR.placeCountry(bk.destination)) throw invalid('destination', 'The new city must be in the same country.');
    const pr = J(p.pricing, null); const km = await distanceKm(bk.origin, city);
    if (!pr || km === null) throw invalid('destination', 'No price is available for this city. Contact support.');
    const ev = J(p.evidence).pickup || {}; const det = await one('SELECT weight, length, width, height FROM booking_cargo_details WHERE booking_id=:b', { b: p.booking_id });
    const measured = { weight_kg: ev.weight_kg || Number(det.weight), dimensions: ev.dimensions || { length_cm: Number(det.length) * 100, width_cm: Number(det.width) * 100, height_cm: Number(det.height) * 100 } };
    next = { ...reprice({ ...p, pricing: JSON.stringify({ ...pr, distance_km: km }) }, measured), distance_km: km };
  }
  await run("UPDATE booking_addresses SET address=:a, city=:c, latitude=NULL, longitude=NULL, geo_source=NULL, updated_at=:t WHERE booking_id=:b AND type='Delivery'", { a: str(b.delivery_address), c: city, t, b: p.booking_id });
  await run('UPDATE bookings SET destination=:c, delivery_address=:a, updated_at=:t WHERE id=:b', { c: city, a: str(b.delivery_address), t, b: p.booking_id });
  await logEvent(p, { action: 'address_changed', actor, note: `${str(b.delivery_address, 160)}, ${city}` });
  if (next && next.amount > Number(p.amount)) return move(p, 'ON_HOLD', actor, { action: 'revised_quote', note: `New address costs ${next.amount} ${p.currency}.`, set: { hold_reason: 'New delivery address costs more', hold_owner: 'customer', revised: JSON.stringify({ state: 'awaiting_customer', amount: next.amount, previous: Number(p.amount), base_freight_xaf: next.base_freight_xaf, distance_km: next.distance_km }) } });
  if (next && next.amount < Number(p.amount) && p.paid_at) await run("UPDATE parcel_orders SET refund_due=:r, refund_status='Due', amount=:a WHERE id=:i", { r: CR.round(Number(p.refund_due) + Number(p.amount) - next.amount, p.currency), a: next.amount, i: p.id });
  return load(p.id);
}

// ── close ──
/** Pays the transporter for a delivered parcel through the marketplace ledger (commission deducted). */
async function settle(p) {
  if (p.settlement_status === 'Settled' || !p.transporter_id) return true;
  try {
    const E = require('./Earnings');
    if (!(await E.snapshotOf(p.booking_id))) await sequelize.transaction((t) => E.snapshot(p.booking_id, p.transporter_id, null, Number(p.amount), p.currency, t));
    await E.onPayment(p.booking_id, `parcel:${p.id}`, Number(p.amount)); await E.release(p.booking_id, null);
    await run("UPDATE parcel_orders SET settlement_status='Settled' WHERE id=:i", { i: p.id }); return true;
  } catch (e) {
    console.error('[parcel-settle]', p.number, e.message);
    await run("UPDATE parcel_orders SET settlement_status='Pending' WHERE id=:i", { i: p.id }); return false;
  }
}
/** CLOSED only with no open refund, claim or settlement. Otherwise the parcel stays where it is and is retried. */
async function tryClose(p) {
  if (!['DELIVERED', 'CANCELLED', 'RETURNED'].includes(p.status) || p.claim_status === 'Open') return p;
  if (p.status === 'DELIVERED' && !(await settle(p))) return load(p.id);
  const n = await load(p.id); if (n.refund_status === 'Due') return n;
  return move(n, 'CLOSED', { type: 'system' }, { action: 'closed' });
}
async function reopen(p, actor, note) {
  if (p.status !== 'CLOSED') throw conflict('Only a closed parcel can be reopened.');
  if (!str(note)) throw invalid('note', 'Say why it is reopened.');
  const last = await one("SELECT from_status FROM parcel_events WHERE parcel_id=:p AND to_status='CLOSED' ORDER BY id DESC LIMIT 1", { p: p.id });
  await run('UPDATE parcel_orders SET status=:s, updated_at=:t WHERE id=:i', { s: last.from_status, t: new Date(), i: p.id });
  await logEvent(p, { from: 'CLOSED', to: last.from_status, action: 'reopened', actor, note: str(note) });
  return load(p.id);
}

/** Timed rules: payment verification and expiry, lapsed offers, settlement retry. Run by server.js every minute. */
async function sweep() {
  const s = await settings();
  for (const p of await q("SELECT * FROM parcel_orders WHERE status IN ('BOOKED','PAYMENT_PENDING') OR (status='ON_HOLD' AND revised IS NOT NULL)")) {
    try {
      const n = await sync(p);
      if (n.status !== 'PAYMENT_PENDING' || new Date(n.created_at).getTime() + Number(s.payment_timeout_minutes) * 60000 > Date.now()) continue;
      // never expire while the gateway may still confirm a payment
      if (await one("SELECT id FROM payments WHERE booking_id=:b AND LOWER(status) IN ('pending','processing','initiated')", { b: n.booking_id }).catch(() => null)) continue;
      const x = await move(n, 'EXPIRED', { type: 'system' }, { action: 'payment_expired' });
      await run("UPDATE bookings SET status='Cancelled', updated_at=:t WHERE id=:i", { t: new Date(), i: x.booking_id });
    } catch (e) { console.error('[parcel-sweep]', p.number, e.message); }
  }
  for (const p of await q("SELECT * FROM parcel_orders WHERE status='PAYMENT_CONFIRMED'")) {
    try {
      if (p.offered_to && new Date(p.offer_deadline) < new Date()) await release(p, p.offered_to, { type: 'system' }, 'Not accepted in time');
      else if (!p.offered_to) await offerNext(p);   // a transporter may have become eligible since
    } catch (e) { console.error('[parcel-sweep]', p.number, e.message); }
  }
  for (const p of await q("SELECT * FROM parcel_orders WHERE status IN ('DELIVERED','CANCELLED','RETURNED')")) await tryClose(p).catch((e) => console.error('[parcel-sweep]', p.number, e.message));
}

/** One parcel as the apps and Admin see it. `audience` hides what that role must not see. */
async function view(p, audience = 'admin') {
  const [sender, receiver, det] = await Promise.all([party(p, 'Pickup'), party(p, 'Delivery'), one('SELECT packages, weight, length, width, height, description, category FROM booking_cargo_details WHERE booking_id=:b', { b: p.booking_id })]);
  const events = await q('SELECT id, from_status, to_status, action, actor_type, note, conflict, created_at FROM parcel_events WHERE parcel_id=:p ORDER BY id', { p: p.id });
  const out = {
    id: p.id, number: p.number, booking_id: p.booking_id, status: p.status, previous_status: p.prev_status, service: 'parcel_express', service_level: p.level,
    amount: Number(p.amount), currency: p.currency, promised_at: p.promised_at, pieces: det ? Number(det.packages) : 1, weight_kg: det ? Number(det.weight) : null,
    dimensions_cm: det ? { length: Number(det.length) * 100, width: Number(det.width) * 100, height: Number(det.height) * 100 } : null, description: det && det.description, category: det && det.category,
    sender, receiver, route: p.origin_hub ? ['pickup', p.origin_hub, p.destination_hub, 'delivery'] : ['pickup', 'delivery'],
    attempts: p.attempts, run_code: p.run_code, offer_deadline: p.offer_deadline, hold_reason: p.hold_reason, hold_deadline: p.hold_deadline,
    revised_quote: p.revised ? J(p.revised) : null, otp_fallback: p.otp_fallback ? J(p.otp_fallback).state : null,
    refund: p.refund_status ? { amount: Number(p.refund_due), status: p.refund_status } : null, claim: p.claim_status ? { status: p.claim_status, note: p.claim_note } : null,
    requires_seal: false, requires_container: false,
    timeline: events.filter((e) => audience === 'admin' || (!e.conflict && e.action !== 'offer_released')).map((e) => (audience === 'admin' ? e : { status: e.to_status, action: e.action, note: e.note, at: e.created_at })),
  };
  if (audience === 'admin') Object.assign(out, { transporter_id: p.transporter_id, offered_to: p.offered_to, driver_id: p.driver_id, evidence: J(p.evidence), otp_fallback_detail: p.otp_fallback ? J(p.otp_fallback) : null, settlement_status: p.settlement_status });
  if (audience === 'customer') out.label = { code: p.number, from: sender.city, to: receiver.city, receiver: receiver.name, level: p.level };
  if (audience === 'partner' && p.status === 'PAYMENT_CONFIRMED') { out.sender = { city: sender.city }; out.receiver = { city: receiver.city }; }   // contacts only after acceptance
  return out;
}

const quoteRef = () => `PQ-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
async function saveQuote(inputs, pricing) {
  const ref = quoteRef(); const until = later(Number((await settings()).quote_validity_minutes)); const t = new Date();
  await run('INSERT INTO parcel_quotes (quote_ref, inputs, pricing, valid_until, created_at, updated_at) VALUES (:r,:i,:p,:v,:t,:t)', { r: ref, i: JSON.stringify(inputs), p: JSON.stringify(pricing), v: until, t });
  return { quote_id: ref, valid_until: until.toISOString() };
}
/** The locked price of a quote, only for the same shipment and while valid. */
async function lockedPrice(ref, inputs) {
  const r = await one('SELECT * FROM parcel_quotes WHERE quote_ref=:r', { r: str(ref, 24) });
  if (!r) throw invalid('quote_id', 'Unknown quote. Get a new price.');
  if (new Date(r.valid_until) < new Date()) throw invalid('quote_id', 'This quote has expired. Get a new price.');
  const a = J(r.inputs); if (Object.keys(a).some((k) => String(a[k]).toLowerCase() !== String(inputs[k]).toLowerCase())) throw invalid('quote_id', 'The parcel changed since this quote. Get a new price.');
  return { ...J(r.pricing), quote_id: r.quote_ref, valid_until: new Date(r.valid_until).toISOString(), price_locked: true };
}
const quoteInputs = (o) => ({ origin: str(o.origin), destination: str(o.destination), weight_kg: Number(o.weight_kg), length_cm: Math.round(Number(o.dimensions.length_cm)), width_cm: Math.round(Number(o.dimensions.width_cm)), height_cm: Math.round(Number(o.dimensions.height_cm)), service_level: o.service_level, addons: [...(o.addons || [])].sort().join(',') });

module.exports = {
  NEXT, canMove, settings, saveSettings, cutoffReason, saveQuote, lockedPrice, quoteInputs, load, once, sync, onSubmitted, offerNext, release, accept, pickup, pickupFailed, answerRevised,
  cancel, markRefunded, hold, resolveHold, settleClaim, hubScan, reconcileManifest, startDelivery, sendOtp, deliver, requestFallback, decideFallback, failAttempt, authorizeReturn,
  returned, changeAddress, tryClose, reopen, sweep, view, move,
};
