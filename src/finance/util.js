'use strict';
/** Finance helpers: exact money arithmetic (integer minor units), raw-SQL helpers (SQLite + PostgreSQL), errors, audit trail, notifications. */
const { sequelize } = require('../models');

class FinanceError extends Error {
  constructor(status, message, errors) { super(message); this.status = status; this.errors = errors; }
}
const fail = (status, message, errors) => { throw new FinanceError(status, message, errors); };

/* ── money: DECIMAL strings <-> integer cents; never floats ── */
function toC(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'bigint') return Number(v) * 100;
  let s = typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(6)) : String(v).trim().replace(/,/g, '');
  if (!/^-?\d*\.?\d+(e[+-]?\d+)?$/i.test(s)) fail(422, `"${v}" is not a valid amount.`);
  if (/e/i.test(s)) s = Number(s).toFixed(6);
  const neg = s.startsWith('-'); if (neg) s = s.slice(1);
  let [i, f = ''] = s.split('.'); i = i || '0';
  const third = f.length > 2 ? Number(f[2]) : 0; f = (f + '00').slice(0, 2);
  let c = Number(i) * 100 + Number(f) + (third >= 5 ? 1 : 0);
  return neg ? -c : c;
}
const fromC = (c) => { const neg = c < 0; const a = Math.abs(Math.round(c)); const s = `${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`; return neg ? `-${s}` : s; };
/** cents * percent (e.g. 19.25) rounded half-up, exact: percent is converted to basis points of a basis point */
const pctC = (cents, pct) => { const bp = Math.round(Number(pct || 0) * 100); return Math.sign(cents) * Math.floor((Math.abs(cents) * bp + 5000) / 10000); };
const mulC = (cents, qty) => { const q = Math.round(Number(qty || 0) * 1000); return Math.sign(cents) * Math.floor((Math.abs(cents) * q + 500) / 1000); };
const sumC = (arr) => arr.reduce((a, b) => a + b, 0);
const money = (v) => fromC(toC(v));

/* ── sql ── */
const now = () => new Date();
const today = () => new Date().toISOString().slice(0, 10);
const ymd = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const q = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const ex = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, transaction: t });
async function ins(table, row, t) {
  const o = { ...row, created_at: row.created_at || now(), updated_at: row.updated_at || now() };
  const keys = Object.keys(o).filter((k) => o[k] !== undefined);
  const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map((k) => ':' + k).join(',')})`;
  if (sequelize.getDialect() === 'postgres') { const [rows] = await sequelize.query(sql + ' RETURNING id', { replacements: o, transaction: t }); return Number(rows[0].id); }
  const [res, meta] = await sequelize.query(sql, { replacements: o, transaction: t }); return Number((meta && meta.lastID) || (typeof res === 'number' ? res : (meta && meta.insertId)));
}
async function upd(table, id, row, t) {
  const o = { ...row, updated_at: now() }; const keys = Object.keys(o).filter((k) => o[k] !== undefined);
  await sequelize.query(`UPDATE ${table} SET ${keys.map((k) => `${k} = :${k}`).join(', ')} WHERE id = :__id`, { replacements: { ...o, __id: id }, transaction: t });
}
const tx = (fn, outer) => (outer ? fn(outer) : sequelize.transaction((t) => fn(t)));
const lockRow = async (table, id, t) => { const r = await one(`SELECT * FROM ${table} WHERE id = :i${sequelize.getDialect() === 'postgres' ? ' FOR UPDATE' : ''}`, { i: id }, t); return r; };

/* ── audit + approval trail + notifications ── */
const who = (u) => (u ? { id: u.id || null, name: u.name || u.email || 'system' } : { id: null, name: 'system' });
async function audit(u, entity, entityId, action, details, t) {
  await ins('financial_audit_logs', { entity, entity_id: entityId || null, action, details: details === undefined ? null : JSON.stringify(details), user_id: who(u).id, user_name: who(u).name }, t);
}
async function approvalLog(u, type, id, action, from, to, amount, remarks, t) {
  await ins('financial_approval_records', { entity_type: type, entity_id: id, action, from_status: from || null, to_status: to || null, amount: amount === undefined || amount === null ? null : money(amount), user_id: who(u).id, user_name: who(u).name, remarks: remarks || null }, t);
}
async function notify(type, title, body, { audience = 'staff', recipient_id = null, ref = null, customer_id = null } = {}, t) {
  try { await ins('finance_notifications', { type, title, body: body || null, audience, recipient_id, ref }, t); } catch (e) { /* never blocks a financial event */ }
  if (customer_id) { try { await require('../services/Notifier').notify(customer_id, type, title, body || '', { ref }); } catch (e) { /* best effort */ } }
}
const page = (qs, def = 25) => { const per = Math.min(200, Math.max(1, parseInt(qs.per_page, 10) || def)); const p = Math.max(1, parseInt(qs.page, 10) || 1); return { per, p, off: (p - 1) * per }; };
const need = (v, label) => { if (v === undefined || v === null || String(v).trim() === '') fail(422, `${label} is required.`, { [label]: 'Required.' }); return v; };
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s));
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.floor((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5);
const BASE = () => (process.env.BASE_CURRENCY || 'XAF').toUpperCase();

module.exports = { FinanceError, fail, toC, fromC, pctC, mulC, sumC, money, now, today, ymd, q, one, ex, ins, upd, tx, lockRow, audit, approvalLog, notify, page, need, isDate, addDays, daysBetween, BASE, who, sequelize };
