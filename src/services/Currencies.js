'use strict';
/** Currency master + dated exchange rates (USD base). Never sums across currencies: callers convert explicitly and state the rate date. */
const { sequelize } = require('../models');
const CR = require('../support/CurrencyRule');
const HttpError = require('../utils/HttpError').HttpError;

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const fail = (s, m) => new HttpError(s, m);
const day = () => new Date().toISOString().slice(0, 10);

async function list() { return (await q('SELECT * FROM currencies ORDER BY is_base DESC, code')).map((r) => ({ ...r, rate_to_usd: Number(r.rate_to_usd), is_base: !!r.is_base && r.is_base !== '0' })); }
async function get(code) { const r = (await q('SELECT * FROM currencies WHERE code = :c', { c: String(code || '').toUpperCase() }))[0]; return r ? { ...r, rate_to_usd: Number(r.rate_to_usd) } : null; }
const baseCode = async () => ((await q('SELECT code FROM currencies WHERE is_base = :t ORDER BY id LIMIT 1', { t: true }))[0] || {}).code || 'USD';

/** Rate snapshot to store on an invoice: { fx_base, fx_rate (1 unit of `cur` in base), fx_rate_date, fx_source, amount_usd }. */
async function snapshot(cur, amount) {
  const c = await get(cur); const base = await baseCode();
  if (!c) return { fx_base: base, fx_rate: null, fx_rate_date: null, fx_source: null, amount_usd: null };
  const rate = c.code === base ? 1 : c.rate_to_usd;
  return { fx_base: base, fx_rate: rate, fx_rate_date: c.rate_date, fx_source: c.source, amount_usd: Math.round(Number(amount || 0) * rate * 100) / 100 };
}

/** Convert with today's stored rates; returns the amount rounded to the target currency's decimals. */
async function convert(amount, from, to) {
  from = String(from || '').toUpperCase(); to = String(to || '').toUpperCase();
  if (!from || !to || from === to) return CR.round(amount, to || from);
  const [a, b] = await Promise.all([get(from), get(to)]);
  if (!a || !b || !(a.rate_to_usd > 0) || !(b.rate_to_usd > 0)) throw new HttpError(422, `No exchange rate configured for ${!a ? from : to}.`);
  return CR.round((Number(amount) * a.rate_to_usd) / b.rate_to_usd, to);
}

async function upsert(u, b) {
  const code = String(b.code || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw fail(422, 'Currency code must be 3 letters (ISO 4217).');
  const name = String(b.name || '').trim(); if (!name) throw fail(422, 'Currency name is required.');
  const rate = Number(b.rate_to_usd); if (!(rate > 0)) throw fail(422, 'Rate to USD must be a positive number.');
  const rateDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.rate_date || '')) ? b.rate_date : day();
  const source = String(b.source || '').trim().slice(0, 80); if (!source) throw fail(422, 'Rate source is required.');
  const status = b.status === 'Disabled' ? 'Disabled' : 'Active'; const now = new Date();
  const cur = await get(code); const base = await baseCode();
  if (cur && code === base && status === 'Disabled') throw fail(422, 'The base currency cannot be disabled.');
  if (code === base && rate !== 1) throw fail(422, 'The base currency always has a rate of 1.');
  const p = { c: code, n: name, s: String(b.symbol || '').slice(0, 8) || null, d: CR.decimals(code), r: rate, rd: rateDate, so: source, st: status, t: now };
  if (cur) await run('UPDATE currencies SET name=:n, symbol=:s, decimals=:d, rate_to_usd=:r, rate_date=:rd, source=:so, status=:st, updated_at=:t WHERE code=:c', p);
  else await run('INSERT INTO currencies (code,name,symbol,decimals,rate_to_usd,rate_date,source,is_base,status,created_at,updated_at) VALUES (:c,:n,:s,:d,:r,:rd,:so,:f,:st,:t,:t)', { ...p, f: false });
  if (!cur || Number(cur.rate_to_usd) !== rate || String(cur.rate_date).slice(0, 10) !== rateDate) await run('INSERT INTO currency_rate_history (code,rate_to_usd,rate_date,source,changed_by,created_at,updated_at) VALUES (:c,:r,:rd,:so,:u,:t,:t)', { c: code, r: rate, rd: rateDate, so: source, u: u ? u.id : null, t: now });
  return get(code);
}

async function setBase(u, code) {
  const c = await get(code); if (!c) throw fail(404, 'Currency not found.');
  if (c.status !== 'Active') throw fail(422, 'The base currency must be active.');
  const old = await baseCode(); if (old === c.code) return list();
  // re-express every rate against the new base so the stored rates stay consistent
  const rows = await list(); const f = c.rate_to_usd; const t = new Date(); const d = day();
  for (const r of rows) { const nr = r.rate_to_usd / f; await run('UPDATE currencies SET rate_to_usd=:r, is_base=:b, updated_at=:t WHERE code=:c', { r: r.code === c.code ? 1 : nr, b: r.code === c.code, t, c: r.code }); await run('INSERT INTO currency_rate_history (code,rate_to_usd,rate_date,source,changed_by,created_at,updated_at) VALUES (:c,:r,:d,:s,:u,:t,:t)', { c: r.code, r: r.code === c.code ? 1 : nr, d, s: `Re-based to ${c.code}`, u: u ? u.id : null, t }); }
  return list();
}

const history = (code) => q('SELECT * FROM currency_rate_history WHERE code = :c ORDER BY rate_date DESC, id DESC LIMIT 60', { c: String(code).toUpperCase() });

/** Historical rate effective on a date (latest history row on/before it); falls back to the current rate. */
async function rateOn(code, date) { code = String(code || '').toUpperCase(); const d = String(date || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
  const [h] = await q('SELECT rate_to_usd, rate_date, source FROM currency_rate_history WHERE code = :c AND rate_date <= :d ORDER BY rate_date DESC, id DESC LIMIT 1', { c: code, d }); if (h) return { rate_to_usd: Number(h.rate_to_usd), rate_date: h.rate_date, source: h.source };
  const c = await get(code); return c ? { rate_to_usd: c.rate_to_usd, rate_date: c.rate_date, source: c.source } : null; }
module.exports = { round: (v, cur) => CR.round(v, cur), rateOn, list, get, baseCode, snapshot, convert, upsert, setBase, history };
