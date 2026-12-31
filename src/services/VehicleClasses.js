'use strict';
/**
 * The vehicle classes the customer picks from (items 128-131): the Admin's rp_vehicle_classes (Road Pricing Setup).
 * The older ids light | medium | heavy | extra_heavy are still accepted. Tariffs are keyed by those four, so every
 * class also maps to the smallest tariff class that carries it.
 */
const { sequelize } = require('../models');

const LEGACY = { light: ['Light', 1500], medium: ['Medium', 5000], heavy: ['Heavy', 15000], extra_heavy: ['Extra Heavy', 30000] };
const q = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t });
const tariffClass = (kg) => Object.keys(LEGACY).find((k) => LEGACY[k][1] >= kg) || 'extra_heavy';
const lower = (v) => String(v || '').trim().toLowerCase();

const on = (v) => v === true || v === 1 || v === '1' || v === 't';
const view = (c) => ({ local_suitable: on(c.local_suitable), id: c.code, code: c.code, name: c.name, capacity_tonnes: Number(c.capacity_kg) / 1000, volume_m3: c.capacity_m3 == null ? null : Number(c.capacity_m3), image_url: c.image_url || null, sort_order: Number(c.sort_order || 0) });

async function rows(t) { return q('SELECT * FROM rp_vehicle_classes WHERE active = :a ORDER BY sort_order, capacity_kg, id', { a: true }, t); }

/** Active classes, optionally for one country (all of them when that country has none). */
async function list(country, { local = false } = {}) {
  const all = (await rows()).filter((c) => local || !on(c.local_only));   // a local move lists its own vehicles first; larger ones stay available
  const inCountry = all.filter((c) => lower(c.country) === lower(country));
  const out = (country && inCountry.length ? inCountry : all).map(view);
  return local ? out.sort((a, b) => Number(b.local_suitable) - Number(a.local_suitable)) : out;
}

/** An active class by code (or a legacy id); null when unknown. */
async function find(code, t) {
  if (!code) return null;
  const c = (await rows(t)).find((x) => lower(x.code) === lower(code));
  if (c) return { code: c.code, name: c.name, capacity_kg: Number(c.capacity_kg), tariff_class: tariffClass(Number(c.capacity_kg)), row: c };
  const l = LEGACY[code];
  return l ? { code, name: l[0], capacity_kg: l[1], tariff_class: code, row: null } : null;
}

/** What a draft stores for the chosen class. */
const draftVehicle = (c) => ({ vehicle_class: c.code, code: c.code, name: c.name, capacity_kg: c.capacity_kg, tariff_class: c.tariff_class });

/** The class picked on a booking, or null. */
async function ofBooking(bookingId, t) {
  const [r] = await q('SELECT vehicle_class_code FROM booking_transport_requirements WHERE booking_id = :b', { b: bookingId }, t);
  return r && r.vehicle_class_code ? find(r.vehicle_class_code, t) : null;
}

/** Fields added to a booking for customer, transporter and admin. */
async function bookingView(bookingId) {
  const c = await ofBooking(bookingId);
  if (!c) return {};
  const out = { vehicle_class: c.row ? view(c.row) : { id: c.code, code: c.code, name: c.name, capacity_tonnes: c.capacity_kg / 1000, volume_m3: null, image_url: null, sort_order: 0 } };
  const [d] = await q('SELECT id FROM booking_distributions WHERE booking_id = :b ORDER BY seq DESC LIMIT 1', { b: bookingId }).catch(() => []);
  if (d) {
    const [n] = await q('SELECT COUNT(*) n FROM booking_distribution_recipients WHERE eligible = :y AND distribution_id = :d', { d: d.id, y: true });
    const [o] = await q('SELECT transporter_id FROM booking_offers WHERE booking_id = :b', { b: bookingId });
    if (!Number(n.n) && !(o && Number(o.transporter_id) > 0)) out.transporter_search = 'NO_ELIGIBLE_TRANSPORTERS';
  }
  return out;
}

/** Is the vehicle of the class or larger? By the class it names, else its recorded capacity; unknown does not qualify. */
function fits(v, cls, classes) {
  const SA = require('./SmartAlert');
  if (SA.vehicleFamily(v.type) === 'special') return false;
  const own = classes.find((c) => [c.code, c.name].some((n) => [v.vehicle_class, v.type].some((x) => x && lower(x) === lower(n))));
  return (own ? Number(own.capacity_kg) : SA.capacityKg(v)) >= cls.capacity_kg;
}
const allClasses = (t) => q('SELECT code, name, capacity_kg FROM rp_vehicle_classes', {}, t);

/** Refuses (422) a vehicle smaller than the class the customer chose. No class on the booking: no restriction. */
async function assertFits(bookingId, vehicleId, t) {
  if (!bookingId || !vehicleId) return;
  const cls = await ofBooking(bookingId, t); if (!cls) return;
  const [v] = await q('SELECT * FROM vehicles WHERE id = :i', { i: vehicleId }, t); if (!v) return;   // the caller reports a missing vehicle
  if (fits(v, cls, await allClasses(t))) return;
  const message = `${v.plate} is smaller than the ${cls.name} the customer chose, or its capacity is not recorded.`;
  throw Object.assign(new Error(message), { status: 422, errors: { vehicle_id: message } });
}

module.exports = { LEGACY, list, find, draftVehicle, ofBooking, bookingView, fits, allClasses, assertFits };
