'use strict';
/** Air Freight engine: one transaction per action, server-side state transitions (spec 2.6), idempotency, events, audit, notifications and versioned rules. */
const { sequelize } = require('../models');
const C = require('../support/AirConfig');
const { ApiError } = require('../utils/apiResponse');

const PG = () => sequelize.getDialect() === 'postgres';
const q = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const run = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, transaction: t });
const J = (v, d = {}) => { try { return v == null || v === '' ? d : typeof v === 'string' ? JSON.parse(v) : v; } catch (e) { return d; } };
const bad = (message, field = 'request') => new ApiError(422, message, { [field]: [message] });
const conflict = (message) => new ApiError(409, message);
const need = (b, keys) => { const miss = keys.filter((k) => b[k] === undefined || b[k] === null || String(b[k]).trim() === ''); if (miss.length) throw new ApiError(422, `Missing required field(s): ${miss.join(', ')}.`, Object.fromEntries(miss.map((k) => [k, [`The ${k.replace(/_/g, ' ')} field is required.`]]))); };
const num = (v) => (v == null || v === '' ? 0 : Number(v));
const money = (v) => Math.round(num(v) * 100) / 100;
const hours = (h) => new Date(Date.now() + h * 3600e3);
const past = (d) => d && new Date(d).getTime() < Date.now();

async function insert(table, row, t) {
  const now = new Date(); const data = { ...row, created_at: now, updated_at: now };
  for (const k of Object.keys(data)) { if (data[k] === undefined) delete data[k]; else if (data[k] && typeof data[k] === 'object' && !(data[k] instanceof Date)) data[k] = JSON.stringify(data[k]); }
  const keys = Object.keys(data);
  const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map((k) => ':' + k).join(',')})`;
  if (PG()) { const [rows] = await run(sql + ' RETURNING id', data, t); return rows[0].id; }
  await run(sql, data, t); return (await one('SELECT last_insert_rowid() AS id', {}, t)).id;
}
async function update(table, id, patch, t) {
  const data = { ...patch, updated_at: new Date() };
  for (const k of Object.keys(data)) { if (data[k] === undefined) delete data[k]; else if (data[k] && typeof data[k] === 'object' && !(data[k] instanceof Date)) data[k] = JSON.stringify(data[k]); }
  await run(`UPDATE ${table} SET ${Object.keys(data).map((k) => `${k} = :${k}`).join(', ')} WHERE id = :_id`, { ...data, _id: id }, t);
}

/* ---------------- rules (versioned; a shipment keeps the snapshot it was booked under) ---------------- */
async function currentRules(t) {
  const r = await one('SELECT version, data FROM af_rules ORDER BY version DESC LIMIT 1', {}, t);
  return r ? { version: r.version, data: { ...C.DEFAULT_RULES, ...J(r.data) } } : { version: 1, data: C.DEFAULT_RULES };
}
const rulesOf = (s) => ({ ...C.DEFAULT_RULES, ...J(s.rules) });

/* ---------------- actors ---------------- */
const who = (a) => ({ actor_role: a.role, actor_id: a.userId || a.id || null, actor_name: a.name || a.role });
const SYSTEM = { role: 'backend', name: 'ASHIA backend' };

/* ---------------- notifications: sent only after the transaction commits ---------------- */
const toCustomer = (s, title, body) => ({ to: 'customer', id: s.customer_id, title, body, s });
const toPartner = (s, title, body, id) => ({ to: 'partner', id: id || s.transporter_id, title, body, s });
async function deliver(list) {
  if (!list.length) return;
  const overrides = await currentRules().then((r) => r.data.notification_overrides).catch(() => []);
  for (const raw of list) {
    const o = overrides.find((x) => x.title === raw.title) || {};
    const n = { ...raw, title: o.new_title || raw.title, body: o.body || raw.body };
    try {
      if (!n.id || o.off) continue;
      const data = { type: 'shipment', reference: n.s.number, booking_id: n.s.booking_id };
      if (n.to === 'customer') await require('./Notifier').notify(n.id, 'shipment', n.title, n.body, data);
      else if (n.to === 'driver') await require('./driver/kit').notifyDriver(n.id, 'trips', n.title, n.body, data);
      else await require('./CrossBorderFlow').toPartner(n.id, n.title, n.body, { ...data, type: 'air_freight' });
    } catch (e) { console.error('[air] notify:', e.message); }
  }
}

/* ---------------- events + audit ---------------- */
async function event(t, s, actor, type, { note, data, visible = true, key, from, to, source } = {}) {
  await insert('af_events', { shipment_id: s.id, type, from_status: from, to_status: to, ...who(actor), source: source || actor.role, note, data: data || undefined, customer_visible: visible, idempotency_key: key || undefined }, t);
}
async function audit(t, s, actor, action, oldValue, newValue, reason) {
  await insert('af_audit', { shipment_id: s && s.id, actor_id: actor.userId || actor.id, actor_name: actor.name || actor.role, action, old_value: oldValue === undefined ? undefined : JSON.stringify(oldValue), new_value: newValue === undefined ? undefined : JSON.stringify(newValue), reason }, t);
}

/* ---------------- transitions ---------------- */
const blockers = (s, t) => q("SELECT * FROM af_exceptions WHERE shipment_id = :s AND status = 'open' AND blocking = :y", { s: s.id, y: true }, t);
/** The only place that changes a shipment status. */
async function move(t, s, to, actor, { note, override = false, patch = {} } = {}) {
  const from = s.status;
  if (from === to) return s;
  if (!override) {
    if (!C.canMove(from, to)) throw conflict(`Illegal status change ${from} -> ${to}.`);
    if (to !== 'CANCELLED') { const b = await blockers(s, t); if (b.length) throw conflict(`Shipment is on hold: ${b[0].category.replace(/_/g, ' ')} - ${b[0].description}`); }
  }
  await update('af_shipments', s.id, { ...patch, status: to }, t);
  Object.assign(s, patch, { status: to });
  await event(t, s, actor, override ? 'admin_override' : 'status_changed', { from, to, note });
  await mirror(t, s);
  return s;
}
/** Keep the shared shipments record (All Shipments, tracking) in step with the air status. */
async function mirror(t, s) {
  if (!s.shipment_id) return;
  const status = ['DELIVERED', 'CLOSED'].includes(s.status) ? 'Delivered' : s.status === 'CANCELLED' ? 'Cancelled' : ['IN_TRANSIT', 'ARRIVED', 'IMPORT_CLEARANCE', 'RELEASED', 'AWAITING_COLLECTION'].includes(s.status) ? 'In Transit' : s.status === 'OUT_FOR_DELIVERY' ? 'Out for Delivery' : s.status === 'PICKED_UP' ? 'Picked Up' : 'Pending';
  await run('UPDATE shipments SET status = :st, updated_at = :n WHERE id = :i', { st: status, n: new Date(), i: s.shipment_id }, t);
}

/* ---------------- one action = one locked transaction ---------------- */
const chains = new Map();
function serial(key, fn) {
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  chains.set(key, next.catch(() => {}).then(() => { if (chains.size > 500) chains.clear(); }));
  return next;
}
/**
 * act(id, actor, opts, fn): loads and locks the shipment, rejects a replayed idempotency key, runs fn(t, s, notify) and sends notifications after commit.
 */
async function act(id, actor, { key, type } = {}, fn) {
  const notes = [];
  const result = await serial('s' + (PG() ? id : 'all'), () => sequelize.transaction(async (t) => {
    const s = await one(`SELECT * FROM af_shipments WHERE id = :i${PG() ? ' FOR UPDATE' : ''}`, { i: parseInt(id, 10) || 0 }, t);
    if (!s) throw new ApiError(404, 'Shipment not found.');
    const k = key ? `${s.id}:${actor.role}:${type}:${key}`.slice(0, 190) : null;
    if (k && await one('SELECT id FROM af_events WHERE idempotency_key = :k', { k }, t)) return { duplicate: true, id: s.id, number: s.number, status: s.status };
    const out = await fn(t, s, (n) => notes.push(n));
    if (k) await event(t, s, actor, 'request:' + type, { key: k, visible: false });
    return { id: s.id, number: s.number, status: s.status, ...(out || {}) };
  }));
  await deliver(notes);
  return result;
}

module.exports = { q, one, run, insert, update, J, bad, conflict, need, num, money, hours, past, currentRules, rulesOf, who, SYSTEM, toCustomer, toPartner, deliver, event, audit, blockers, move, mirror, act, serial, ApiError, sequelize, PG };
