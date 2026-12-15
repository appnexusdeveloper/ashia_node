'use strict';
/** Real data for the Live Shipment Tracking screen: active shipments and where they were last reported. */
const { sequelize } = require('../models');

const ACTIVE = ['Confirmed', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'On Hold', 'Delivery Attempted', 'Delayed'];

function ago(d) {
  if (!d) return 'No GPS fix';
  const m = Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 60000));
  if (m < 1) return 'Just now';
  if (m < 60) return `${m} min`;
  if (m < 1440) return `${Math.round(m / 60)} h`;
  return `${Math.round(m / 1440)} d`;
}

/** Alert-block rows: [title, detail, time, colour, icon, href]. */
async function nearbyItems(limit = 8) {
  const list = ACTIVE.map((s) => `'${s}'`).join(', ');
  const rows = await sequelize.query(
    `SELECT id, number, origin, destination, status, eta, current_location, last_tracked_at FROM shipments
     WHERE deleted_at IS NULL AND status IN (${list}) ORDER BY (CASE WHEN last_tracked_at IS NULL THEN 1 ELSE 0 END), last_tracked_at DESC, id DESC LIMIT ${Number(limit) || 8}`,
    { type: 'SELECT' },
  );
  if (!rows.length) return [['No active shipments', 'Shipments appear here once they are dispatched.', '', 'blue', 'truck']];
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  return rows.map((r) => {
    const eta = r.eta ? new Date(r.eta).toISOString().slice(0, 10) : null;
    const late = r.status === 'Delayed' || (eta && eta < today);
    const colour = late ? 'red' : (eta && eta <= tomorrow ? 'amber' : (r.status === 'In Transit' ? 'green' : 'blue'));
    const where = r.current_location ? `at ${r.current_location}` : 'location not reported';
    return [r.number, `${r.origin || '—'} → ${r.destination || '—'} · ${r.status} · ${where}`, ago(r.last_tracked_at), colour, 'truck', `/admin/shipments/shipment-details/${r.id}`];
  });
}

const norm = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]/gi, '').toLowerCase();

/** Resolves a free-text place (city or country name) to a country using the branch network and the countries master list. */
async function countryResolver() {
  const map = new Map();
  for (const c of await sequelize.query('SELECT name FROM countries', { type: 'SELECT' }).catch(() => [])) map.set(norm(c.name), c.name);
  for (const b of await sequelize.query('SELECT city, country FROM branches WHERE deleted_at IS NULL', { type: 'SELECT' }).catch(() => [])) { if (b.city && b.country) map.set(norm(b.city), b.country); }
  return (place) => map.get(norm(place)) || null;
}

/** Countries that have at least one active shipment, counting both the origin and the destination country. */
async function activeCountries() {
  const find = await countryResolver(); const list = ACTIVE.map((s) => `'${s}'`).join(', ');
  const rows = await sequelize.query(`SELECT s.origin, s.destination, b.country AS branch_country FROM shipments s LEFT JOIN branches b ON b.id = s.branch_id WHERE s.deleted_at IS NULL AND s.status IN (${list})`, { type: 'SELECT' });
  const set = new Set();
  for (const r of rows) for (const c of [find(r.origin), find(r.destination), r.branch_country]) if (c) set.add(c);
  return set.size;
}

/** Shipment counts by origin country (shipments whose origin country cannot be determined are grouped as "Unspecified"). */
async function shipmentsByCountry() {
  const find = await countryResolver();
  const rows = await sequelize.query("SELECT s.origin, b.country AS branch_country FROM shipments s LEFT JOIN branches b ON b.id = s.branch_id WHERE s.deleted_at IS NULL AND s.status <> 'Draft'", { type: 'SELECT' });
  const by = {};
  for (const r of rows) { const c = r.branch_country || find(r.origin) || 'Unspecified'; by[c] = (by[c] || 0) + 1; }
  return Object.entries(by).sort((a, b) => b[1] - a[1]);
}

module.exports = { nearbyItems, activeCountries, shipmentsByCountry };
