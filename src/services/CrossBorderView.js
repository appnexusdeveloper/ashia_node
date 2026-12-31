'use strict';
/** Cross-border fields shown to the transporter app on opportunities, legs, jobs and bookings, and to the driver app on the trip. */
const { sequelize } = require('../models');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const ids = (a) => [...new Set(a.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
const countries = (v) => String(v || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
const NONE = { corridor_id: null, corridor_status: null, corridor_status_reason: null, transit_declarations: [] };

/** Booking id -> corridor and transit declaration state. Domestic bookings are absent from the map. */
async function byBooking(bookingIds) {
  const list = ids(bookingIds); const out = new Map(); if (!list.length) return out;
  const rows = await q('SELECT b.id AS booking_id, c.id AS corridor_id, c.status, c.status_reason, c.transit_countries FROM bookings b JOIN xb_corridors c ON c.id = b.corridor_id WHERE b.id IN (:ids)', { ids: list });
  if (!rows.length) return out;
  const filings = await q("SELECT s.booking_id, f.country, f.status FROM xb_customs_filings f JOIN shipments s ON s.id = f.shipment_id WHERE f.type = 'transit' AND s.booking_id IN (:ids) ORDER BY f.id", { ids: rows.map((r) => r.booking_id) });
  for (const r of rows) {
    const transit = countries(r.transit_countries);
    out.set(Number(r.booking_id), {
      corridor_id: r.corridor_id, corridor_status: r.status, corridor_status_reason: r.status === 'active' ? null : r.status_reason || null,
      transit_declarations: transit.map((country) => { const last = filings.filter((f) => Number(f.booking_id) === Number(r.booking_id) && (f.country === country || (!f.country && transit.length === 1))).pop(); return { country, status: last ? last.status : 'not_filed' }; }),
    });
  }
  return out;
}

/** Add the fields to every row. kind says where the row's booking comes from: 'load' (marketplace load id), 'booking' or 'leg' (leg id). */
async function decorate(rows, kind) {
  const items = rows.filter((r) => r && typeof r === 'object'); if (!items.length) return;
  let link = new Map();
  const own = ids(items.map((r) => r.id));
  if (kind === 'load' && own.length) link = new Map((await q('SELECT id, booking_id FROM marketplace_loads WHERE id IN (:ids)', { ids: own })).map((r) => [Number(r.id), r.booking_id]));
  if (kind === 'leg' && own.length) link = new Map((await q('SELECT l.id, s.booking_id FROM xb_shipment_legs l JOIN shipments s ON s.id = l.shipment_id WHERE l.id IN (:ids)', { ids: own })).map((r) => [Number(r.id), r.booking_id]));
  const bookingOf = (r) => r.booking_id || (kind === 'booking' ? r.id : link.get(Number(r.id)));
  const map = await byBooking(items.map(bookingOf));
  for (const r of items) Object.assign(r, map.get(Number(bookingOf(r))) || NONE);
}

const ROUTES = [
  [/^\/partner\/(opportunities(\/recommended|\/\d+)?|jobs(\/\d+)?|awards)\/?$/, 'load'],
  [/^\/partner\/(smart\/alerts|smart\/bookings\/\d+|cross-border\/opportunities)\/?$/, 'booking'],
  [/^\/partner\/(cross-border\/legs|jobs\/\d+\/legs)\/?$/, 'leg'],
];
/** Express middleware: enriches successful partner GET responses without touching the controllers. */
function partnerFields(req, res, next) {
  const hit = req.method === 'GET' && ROUTES.find(([re]) => re.test(req.path)); if (!hit) return next();
  const json = res.json.bind(res);
  res.json = (out) => {
    const d = out && out.success && out.data; if (!d) return json(out);
    const rows = Array.isArray(d) ? d : Array.isArray(d.items) ? d.items : [d];
    decorate(rows, hit[1]).catch((e) => console.error('[xb] partner fields:', e.message)).then(() => json(out));
    return res;
  };
  return next();
}

/** Driver trip extras: recorded seal number, customs release state and this driver's own legs. */
async function tripFields(shipmentId, driverId) {
  const [seal] = await q("SELECT evidence FROM xb_border_events WHERE shipment_id = :s AND type = 'SEAL_CHECK' ORDER BY id DESC LIMIT 1", { s: shipmentId });
  let ev = {}; try { ev = JSON.parse((seal && seal.evidence) || '{}') || {}; } catch (e) { ev = {}; }
  const released = await require('./CrossBorderApp').customsReleased(shipmentId);
  const saved = await require('./CrossBorderApp').recGet('customs_release', 'shipment', shipmentId);
  const legs = driverId ? await q('SELECT id, seq, leg_type, from_location, to_location, status FROM xb_shipment_legs WHERE shipment_id = :s AND driver_id = :d ORDER BY seq', { s: shipmentId, d: driverId }) : [];
  return {
    seal_number: ev.new_seal_number || ev.seal_after || ev.seal_number || ev.seal_before || null,
    customs_release: { status: released ? 'verified' : (saved ? 'pending_verification' : 'not_submitted'), verified: released, reference: saved ? saved.reference : null },
    my_legs: legs.map((l) => ({ id: l.id, seq: l.seq, leg_type: l.leg_type, from: l.from_location, to: l.to_location, status: l.status })),
  };
}
module.exports = { byBooking, decorate, partnerFields, tripFields };
