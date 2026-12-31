'use strict';
/** Immigration exit/entry evidence per border. Separate from customs: nothing here releases cargo, and a driver report is not a verification. */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const list = (shipmentId) => q('SELECT * FROM xb_immigration_records WHERE shipment_id = :s ORDER BY id', { s: shipmentId });

async function record(shipmentId, b = {}, actor = 'driver') {
  const direction = String(b.direction || '').toLowerCase(); const country = String(b.country || '').toUpperCase(); const key = String(b.idempotency_key || '').trim();
  if (!key || key.length > 100) throw new HttpError(422, 'idempotency_key is required (100 characters at most).');
  if (!['exit', 'entry'].includes(direction)) throw new HttpError(422, 'direction must be exit or entry.');
  const [c] = await q('SELECT c.origin_country, c.destination_country, c.transit_countries FROM shipments s JOIN bookings b ON b.id = s.booking_id JOIN xb_corridors c ON c.id = b.corridor_id WHERE s.id = :s', { s: shipmentId });
  if (!c) throw new HttpError(422, 'This shipment has no border crossing.');
  const allowed = [c.origin_country, c.destination_country, ...String(c.transit_countries || '').split(',')].map((x) => String(x).trim().toUpperCase()).filter(Boolean);
  if (!allowed.includes(country)) throw new HttpError(422, `country must be one of: ${allowed.join(', ')}.`);
  const at = new Date(b.event_time || Date.now()); if (Number.isNaN(at.getTime())) throw new HttpError(422, 'event_time is not a valid date.');
  const k = `${shipmentId}:${key}`;   // scoped, so one trip's key can never return another trip's record
  const [dup] = await q('SELECT * FROM xb_immigration_records WHERE idempotency_key = :k', { k });
  if (dup) return dup;
  await run(`INSERT INTO xb_immigration_records (shipment_id, border_post_id, country, direction, reference, evidence, event_time, status, reported_by, idempotency_key, created_at, updated_at)
    VALUES (:s,:bp,:c,:d,:ref,:ev,:at,'reported',:a,:k,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  { s: shipmentId, bp: b.border_post_id || null, c: country, d: direction, ref: b.reference ? String(b.reference).slice(0, 80) : null, ev: b.evidence ? String(b.evidence).slice(0, 255) : null, at: at.toISOString().slice(0, 19).replace('T', ' '), a: actor, k });
  return (await q('SELECT * FROM xb_immigration_records WHERE idempotency_key = :k', { k }))[0];
}

/** Verify or raise an exception, once. A correction is a new record. */
async function review(id, b = {}, user) {
  const status = String(b.decision || ''); const note = String(b.note || '').trim();
  if (!['verified', 'exception'].includes(status)) throw new HttpError(422, 'decision must be verified or exception.');
  const [r] = await q('SELECT * FROM xb_immigration_records WHERE id = :i', { i: id }); if (!r) throw new HttpError(404, 'Record not found.');
  if (r.status !== 'reported') throw new HttpError(409, `Already ${r.status}; add a new record to correct it.`);
  if (status === 'exception' && !note) throw new HttpError(422, 'A note is required for an exception.');
  if (status === 'verified' && !r.reference && !r.evidence) throw new HttpError(422, 'A reference or evidence file is required before verifying.');
  await run('UPDATE xb_immigration_records SET status = :st, review_note = :n, reviewed_by = :u, updated_at = CURRENT_TIMESTAMP WHERE id = :i', { st: status, n: note.slice(0, 255) || null, u: user ? user.id : null, i: id });
  return (await q('SELECT * FROM xb_immigration_records WHERE id = :i', { i: id }))[0];
}

module.exports = { list, record, review };
