'use strict';
/** Cross-border multi-currency quotes: decimal (BigInt) arithmetic, FX snapshot, margin threshold, versioning, customer-safe view. */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');
const Cur = require('./Currencies');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const SCALE = 10n ** 10n;                                   // rates carry 10 decimals (matches currencies.rate_to_usd)
const minor = (v) => { const s = String(v ?? '0').trim(); const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s); if (!m) throw new HttpError(422, `Invalid amount: ${s}`); const n = BigInt(m[2] + (m[3] || '').slice(0, 2).padEnd(2, '0')); return m[1] ? -n : n; };
const rateScaled = (v) => { const [i, f = ''] = String(v).split('.'); return BigInt(i + f.slice(0, 10).padEnd(10, '0')); };
const fmt = (m) => { const neg = m < 0n; const a = (neg ? -m : m).toString().padStart(3, '0'); return (neg ? '-' : '') + a.slice(0, -2) + '.' + a.slice(-2); };
/** minor units of `from` -> minor units of `to` via USD rates, rounded half-up. */
const conv = (m, rFrom, rTo, mode = 'half_up') => { const num = m * rFrom, den = rTo; if (mode === 'down') return num / den; if (mode === 'up') return (num + den - 1n) / den; return (num * 2n + den) / (den * 2n); };
const fxSetting = async (c) => { try { const [r] = await q('SELECT validity_days, rounding FROM xb_fx_settings WHERE currency = :c', { c }); return r || null; } catch (e) { return null; } };
const minPct = () => Number(process.env.XB_MIN_MARGIN_PCT || 5);
const validityDays = () => Number(process.env.XB_FX_VALIDITY_DAYS || 3);

async function rates(codes) {
  const out = {};
  for (const c of codes) { const row = await Cur.get(c); if (!row || !(row.rate_to_usd > 0)) throw new HttpError(422, `No exchange rate configured for ${c}.`); out[c] = { rate_to_usd: String(row.rate_to_usd), rate_date: row.rate_date, source: row.source || null }; }
  return out;
}

/** Build and store a new quote version. items: [{side:'customer'|'provider', kind, label, amount, currency, pass_through}] */
async function create(bookingId, b, user) {
  const [bk] = await q('SELECT id, corridor_id FROM bookings WHERE id = :i', { i: bookingId }); if (!bk) throw new HttpError(404, 'Booking not found.');
  const items = Array.isArray(b.items) ? b.items : []; const cust = items.filter((i) => i.side === 'customer'); const prov = items.filter((i) => i.side === 'provider');
  if (!cust.length || !prov.length) throw new HttpError(422, 'A quote needs customer items and provider cost items.');
  const customerCurrency = String(b.customer_currency || cust[0].currency || '').toUpperCase(); const base = String(b.base_currency || await Cur.baseCode()).toUpperCase();
  if (cust.some((i) => String(i.currency).toUpperCase() !== customerCurrency)) throw new HttpError(422, 'All customer items must use the customer currency.');
  for (const i of items) if (!/^[A-Za-z]{3}$/.test(String(i.currency || ''))) throw new HttpError(422, 'Every amount needs a currency.');
  const [last] = await q("SELECT version, status FROM xb_quotes WHERE booking_id = :b ORDER BY version DESC LIMIT 1", { b: bookingId });
  if ((await q("SELECT 1 FROM xb_quotes WHERE booking_id = :b AND status = 'accepted'", { b: bookingId })).length && !String(b.change_order_reason || '').trim()) throw new HttpError(409, 'An accepted quote changes only through an approved change order (change_order_reason required).');
  for (const i of items) { const [cu] = await q('SELECT decimals FROM currencies WHERE code = :c', { c: String(i.currency).toUpperCase() }); const dp = cu ? Number(cu.decimals) : 2; const frac = (String(i.amount).split('.')[1] || '').replace(/0+$/, ''); if (frac.length > dp) throw new HttpError(422, `${String(i.currency).toUpperCase()} amounts allow at most ${dp} decimal place(s).`); }
  const baseSet = await fxSetting(base); const custSet = await fxSetting(customerCurrency); const mode = (baseSet && baseSet.rounding) || 'half_up';
  const codes = [...new Set([...items.map((i) => String(i.currency).toUpperCase()), base])]; const fx = await rates(codes);
  const R = (c) => rateScaled(fx[c].rate_to_usd); const toBase = (it) => (String(it.currency).toUpperCase() === base ? minor(it.amount) : conv(minor(it.amount), R(String(it.currency).toUpperCase()), R(base), mode));
  const custTotal = cust.filter((i) => !i.pass_through).reduce((s, i) => s + minor(i.amount), 0n);
  const duties = cust.filter((i) => i.pass_through).reduce((s, i) => s + minor(i.amount), 0n);
  const custBase = cust.filter((i) => !i.pass_through).reduce((s, i) => s + toBase(i), 0n);
  const costBase = prov.filter((i) => !i.pass_through).reduce((s, i) => s + toBase(i), 0n);
  const margin = custBase - costBase; const pct = custBase > 0n ? Number((margin * 10000n) / custBase) / 100 : 0;
  const below = pct < minPct();
  if (below && !String(b.margin_override_reason || '').trim()) throw new HttpError(422, `Margin ${pct}% is below the ${minPct()}% threshold; provide margin_override_reason to proceed.`);
  const days = Math.min(30, Math.max(1, Number(b.fx_validity_days) || (custSet && Number(custSet.validity_days)) || validityDays())); const until = new Date(Date.now() + days * 864e5).toISOString().slice(0, 19).replace('T', ' ');
  const version = last ? last.version + 1 : 1;
  await sequelize.transaction(async (tx) => {
    if (last) await sequelize.query("UPDATE xb_quotes SET status = 'superseded', updated_at = CURRENT_TIMESTAMP WHERE booking_id = :b AND status IN ('draft','sent','expired')", { replacements: { b: bookingId }, transaction: tx });
    await sequelize.query(`INSERT INTO xb_quotes (booking_id, version, customer_currency, base_currency, customer_total, duties_excluded, provider_cost_base, margin_base, margin_pct, fx_snapshot, fx_valid_until, status, transporter_id, pattern, transit_days_min, transit_days_max, margin_override_reason, change_order_reason, created_by, created_at, updated_at)
      VALUES (:b,:v,:cc,:base,:ct,:du,:pc,:m,:mp,:fx,:vu,'draft',:tr,:pat,:dmin,:dmax,:mo,:co,:u,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    { transaction: tx, replacements: { b: bookingId, v: version, cc: customerCurrency, base, ct: fmt(custTotal), du: fmt(duties), pc: fmt(costBase), m: fmt(margin), mp: pct, fx: JSON.stringify(fx), vu: until, tr: b.transporter_id || null, pat: b.pattern === 'relay' ? 'relay' : 'end_to_end', dmin: b.transit_days_min || null, dmax: b.transit_days_max || null, mo: below ? String(b.margin_override_reason).slice(0, 255) : null, co: b.change_order_reason ? String(b.change_order_reason).slice(0, 255) : null, u: user ? user.id : null } });
    const [{ id }] = await sequelize.query('SELECT id FROM xb_quotes WHERE booking_id = :b AND version = :v', { replacements: { b: bookingId, v: version }, type: 'SELECT', transaction: tx });
    for (const i of items) await sequelize.query('INSERT INTO xb_quote_items (quote_id, side, kind, label, amount, currency, pass_through, created_at, updated_at) VALUES (:q,:s,:k,:l,:a,:c,:p,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)',
      { transaction: tx, replacements: { q: id, s: i.side, k: String(i.kind || 'freight').slice(0, 30), l: i.label ? String(i.label).slice(0, 120) : null, a: fmt(minor(i.amount)), c: String(i.currency).toUpperCase(), p: !!i.pass_through } });
  });
  return adminView(bookingId, version);
}

async function adminView(bookingId, version) {
  const [qt] = await q(`SELECT * FROM xb_quotes WHERE booking_id = :b ${version ? 'AND version = :v' : ''} ORDER BY version DESC LIMIT 1`, { b: bookingId, v: version || 0 }); if (!qt) throw new HttpError(404, 'No quote for this booking.');
  return { ...qt, fx_snapshot: JSON.parse(qt.fx_snapshot), items: await q('SELECT * FROM xb_quote_items WHERE quote_id = :i ORDER BY id', { i: qt.id }) };
}
const versions = (bookingId) => q('SELECT id, version, status, customer_currency, customer_total, margin_pct, fx_valid_until, created_at FROM xb_quotes WHERE booking_id = :b ORDER BY version DESC', { b: bookingId });
async function send(bookingId, version) {
  const [draft] = await q("SELECT 1 AS x FROM xb_quotes WHERE booking_id = :b AND version = :v AND status = 'draft'", { b: bookingId, v: version });
  await run("UPDATE xb_quotes SET status = 'sent', updated_at = CURRENT_TIMESTAMP WHERE booking_id = :b AND version = :v AND status = 'draft'", { b: bookingId, v: version });
  if (draft) { const [b] = await q('SELECT customer_id FROM bookings WHERE id = :b', { b: bookingId }); await require('./CrossBorderFlow').toCustomer(b && b.customer_id, 'Quote ready', 'Your cross-border quote is ready.', { code: 'quote_ready', booking_id: Number(bookingId), type: 'quote' }); }
  return adminView(bookingId, version); }

/** Customer-safe view: customer items, total, exclusions, rate and validity, transit range. Never provider cost, payout or margin. */
async function customerView(bookingId) {
  const rows = await q("SELECT * FROM xb_quotes WHERE booking_id = :b AND status <> 'draft' ORDER BY version DESC", { b: bookingId }); if (!rows.length) return null;
  const view = async (qt) => { const fx = JSON.parse(qt.fx_snapshot); const items = await q("SELECT kind, label, amount, currency, pass_through FROM xb_quote_items WHERE quote_id = :i AND side = 'customer' ORDER BY id", { i: qt.id }); const expired = qt.status === 'sent' && new Date(String(qt.fx_valid_until).replace(' ', 'T') + 'Z') < new Date();
    return require('./CrossBorderApp').quoteExtras(qt, { version: qt.version, status: expired ? 'expired' : qt.status, currency: qt.customer_currency, total: qt.customer_total, duties_and_taxes: { excluded: true, estimated: qt.duties_excluded }, valid_until: qt.fx_valid_until,
      exchange_rate: { base: qt.base_currency, rates_to_usd: Object.fromEntries(Object.entries(fx).map(([k, v]) => [k, v.rate_to_usd])), valid_until: qt.fx_valid_until }, transit_days: { min: qt.transit_days_min, max: qt.transit_days_max, note: 'Includes estimated border time.' },
      items }, items); };
  return { current: await view(rows[0]), history: await Promise.all(rows.slice(1).map(view)) };
}
/** Accept: idempotent on key; refused after the FX validity expires (re-quote required). */
async function accept(bookingId, key) {
  key = String(key || '').trim(); if (!key) throw new HttpError(422, 'idempotency_key is required.');
  const [done] = await q("SELECT version FROM xb_quotes WHERE booking_id = :b AND accepted_key = :k", { b: bookingId, k: key }); if (done) return { accepted_version: done.version, duplicate: true };
  const [qt] = await q("SELECT * FROM xb_quotes WHERE booking_id = :b AND status = 'sent' ORDER BY version DESC LIMIT 1", { b: bookingId }); if (!qt) throw new HttpError(409, 'There is no open quote to accept.');
  if (new Date(String(qt.fx_valid_until).replace(' ', 'T') + 'Z') < new Date()) { await run("UPDATE xb_quotes SET status = 'expired', updated_at = CURRENT_TIMESTAMP WHERE id = :i", { i: qt.id }); throw new HttpError(409, 'This quote and its exchange rate have expired. Please request a new quote.'); }
  await run("UPDATE xb_quotes SET status = 'accepted', accepted_key = :k, updated_at = CURRENT_TIMESTAMP WHERE id = :i", { k: key, i: qt.id });
  const inv = await require('./CrossBorderFlow').invoiceForAcceptedQuote(bookingId).catch((e) => { console.error('[xb] invoice failed:', e.message); return null; });
  return { accepted_version: qt.version, duplicate: false, invoices: inv };
}
async function reject(bookingId, reason) {
  const [qt] = await q("SELECT * FROM xb_quotes WHERE booking_id = :b AND status = 'sent' ORDER BY version DESC LIMIT 1", { b: bookingId }); if (!qt) throw new HttpError(409, 'There is no open quote to reject.');
  await run("UPDATE xb_quotes SET status = 'rejected', change_order_reason = :r, updated_at = CURRENT_TIMESTAMP WHERE id = :i", { r: String(reason || '').slice(0, 250) || null, i: qt.id });
  return { rejected_version: qt.version };
}
async function ask(bookingId, body, kind = 'question') {
  if (!String(body || '').trim()) throw new HttpError(422, 'Please type your question.');
  const [qt] = await q('SELECT id FROM xb_quotes WHERE booking_id = :b ORDER BY version DESC LIMIT 1', { b: bookingId });
  await run('INSERT INTO xb_quote_questions (booking_id, quote_id, kind, body, status, created_at, updated_at) VALUES (:b,:q,:k,:t,\'open\',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { b: bookingId, q: qt ? qt.id : null, k: kind, t: String(body).trim() });
  return { status: 'open' };
}
const questions = (bookingId) => q('SELECT id, kind, body, answer, status, answered_by, created_at FROM xb_quote_questions WHERE booking_id = :b ORDER BY id DESC', { b: bookingId });
async function answer(id, text, by) { if (!String(text || '').trim()) throw new HttpError(422, 'An answer is required.'); await run("UPDATE xb_quote_questions SET answer = :a, status = 'answered', answered_by = :u, updated_at = CURRENT_TIMESTAMP WHERE id = :i", { a: String(text).trim(), u: by || null, i: id }); return { id: Number(id), status: 'answered' }; }
module.exports = { reject, ask, questions, answer, create, adminView, versions, send, customerView, accept };
