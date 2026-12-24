'use strict';
/** Admin side of customer quotes: list the requests waiting for a price and "Send quote" (price + line items + validity). */
const { sequelize } = require('../models');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const one = async (sql, r) => (await q(sql, r))[0];
const str = (v) => (v == null ? '' : String(v).trim());
const err = (status, message, errors = {}) => Object.assign(new Error(message), { status, errors });
const parse = (v) => { if (v && typeof v === 'object') return v; try { return v ? JSON.parse(v) : {}; } catch (e) { return {}; } };
const VAT = 19.25;

/** Quotes a customer is waiting on (Pending / Under Review), plus ones already sent that can be re-priced. */
async function list(perms = { view: true, quote: true, send: true }) {
  const QW = require('./QuoteWorkflow'); await QW.expireDue();
  const rows = await q("SELECT t.id, t.number, t.official_number, t.current_revision, t.status, t.service, t.route, t.amount, t.currency, t.valid_until, t.booking_id, t.lines, t.created_at, t.updated_at, c.name customer, b.number booking_no, b.created_at booking_date, b.service booking_service, b.scope booking_scope, b.mode booking_mode, b.currency booking_currency FROM quotations t LEFT JOIN customers c ON c.id = t.customer_id LEFT JOIN bookings b ON b.id = t.booking_id WHERE t.deleted_at IS NULL AND t.workflow IS NULL AND t.status IN ('Pending', 'Under Review', 'Approved', 'Accepted', 'Declined', 'Expired') ORDER BY CASE WHEN t.status IN ('Pending', 'Under Review') THEN 0 WHEN t.status = 'Approved' THEN 1 ELSE 2 END, t.id DESC LIMIT 100");
  const allRevs = rows.length ? await q(`SELECT quotation_id, revision, status FROM quotation_revisions WHERE quotation_id IN (${rows.map((r) => Number(r.id)).join(',')}) ORDER BY revision`) : [];
  const out = [];
  for (const r of rows) {
    const mine = allRevs.filter((x) => Number(x.quotation_id) === Number(r.id)); const pricing_status = QW.pricingStatus(r, mine); const sentLike = !['PENDING_PRICING', 'DRAFT'].includes(pricing_status);
    const l = parse(r.lines); let offer = null; let revision = null;
    if (r.status === 'Under Review') {   // a customer counter-offer is the last event, after the last staff quote
      const ev = await q("SELECT kind, amount, note, created_at FROM quote_events WHERE quotation_id=:i AND kind IN ('negotiate','quote') ORDER BY id DESC LIMIT 1", { i: r.id });
      if (ev[0] && ev[0].kind === 'negotiate') offer = { amount: Number(ev[0].amount) || 0, message: ev[0].note || '', at: ev[0].created_at };
      const rv = await q("SELECT kind, note, created_at FROM quote_events WHERE quotation_id=:i AND kind IN ('revision','negotiate','quote') ORDER BY id DESC LIMIT 1", { i: r.id });
      if (rv[0] && rv[0].kind === 'revision') revision = { note: rv[0].note || '', at: rv[0].created_at };   // the customer asked for changes (no counter-offer)
    }
    const cargo = l.cargo && ['Project & Heavy Lift', 'Specialised & Hazardous', 'Bulk Cargo'].includes(r.booking_service) ? { ...l.cargo, weight_kg: null } : (l.cargo || null);   // quote-only bookings: the kg is server-derived, not entered by the customer
    const FS = require('./FreightAdminSync'); const vat = l.vat_rate !== undefined && l.vat_rate !== null ? Number(l.vat_rate) : FS.defaultVatRate({ scope: r.booking_scope, mode: r.booking_mode });
    out.push({ ...r, amount: sentLike ? Number(r.amount) || 0 : 0, cargo, line_items: sentLike ? (l.line_items || []) : [], offer, revision, default_vat_rate: vat, customer_status: FS.quoteLabel(r.status === 'Approved' ? 'Approved' : r.status),
      pricing_status, revision_count: mine.length, current_revision: Number(r.current_revision || 0), quotation_status: { Pending: 'Pending pricing', 'Under Review': offer || revision ? 'Customer response' : 'Pending pricing', Approved: 'Sent', Accepted: 'Accepted', Declined: 'Rejected', Expired: 'Expired' }[r.status] || r.status, actions: QW.actionsFor(pricing_status, perms),
      completion: { PENDING_PRICING: 0, DRAFT: 50, REVISION_DRAFT: 50 }[pricing_status] ?? 100 });
  }
  return out;
}

/** body: { base, fuel, handling, tax?, valid_days?, currency?, note? } - tax defaults to 19.25% of the other lines. */
async function price(id, body, user) {
  const r = await one('SELECT * FROM quotations WHERE id=:i AND deleted_at IS NULL', { i: id });
  if (!r) throw err(404, 'Quote not found.');
  if (r.workflow) throw err(409, 'This quotation is managed by the pricing engine (Pricing > Quotation Approval); it cannot be re-priced here.');
  if (!['Pending', 'Under Review', 'Approved'].includes(r.status)) throw err(409, `A ${String(r.status).toLowerCase()} quote cannot be priced.`);
  const errs = {};
  const n = (k, req) => {
    const raw = body[k];
    if (raw === undefined || raw === '' || raw === null) { if (req) errs[k] = [`The ${k} field is required.`]; return 0; }
    const v = Number(raw); if (!(v >= 0) || !Number.isFinite(v)) errs[k] = [`The ${k} must be zero or more.`];
    return v;
  };
  const base = n('base', true); const fuel = n('fuel'); const handling = n('handling');
  if (!errs.base && !(base > 0)) errs.base = ['Base freight must be greater than zero.'];
  const sub = base + fuel + handling;
  const FS = require('./FreightAdminSync'); const bk = r.booking_id ? await one('SELECT * FROM bookings WHERE id=:i', { i: r.booking_id }) : null;
  const rate = body.vat_rate === undefined || body.vat_rate === '' ? FS.defaultVatRate(bk) : Number(body.vat_rate);
  if (!(rate >= 0 && rate <= 100)) errs.vat_rate = ['The VAT rate must be between 0 and 100.'];
  const tax = body.tax === undefined || body.tax === '' ? Math.round(sub * rate / 100) : n('tax');
  const days = body.valid_days === undefined || body.valid_days === '' ? 7 : Number(body.valid_days);
  if (!Number.isInteger(days) || days < 1 || days > 90) errs.valid_days = ['Validity must be between 1 and 90 days.'];
  let cur = (str(body.currency) || '').toUpperCase(); try { cur = require('../support/CurrencyRule').forBooking(bk ? { ...bk, currency: bk.currency || r.currency } : { currency: r.currency, origin: r.route }, cur).currency; } catch (e) { if (e.fieldErrors) Object.assign(errs, e.fieldErrors); else throw e; }
  if (Object.keys(errs).length) throw err(422, 'The given data was invalid.', errs);
  const total = sub + tax; const t = new Date(); const valid = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  const lines = parse(r.lines);
  const alts = []; for (const [k, label] of [['express', 'Express'], ['economy', 'Economy']]) { const a = Number(body[`${k}_amount`]); if (a > 0) alts.push({ id: k, label, amount: Math.round(a), transit_days: Number(body[`${k}_days`]) > 0 ? Number(body[`${k}_days`]) : null, inclusions: [] }); }
  lines.options = alts; if (Number(body.transit_days) > 0) lines.transit_days = Number(body.transit_days);
  lines.vat_rate = rate;
  lines.line_items = [{ code: 'base', label: 'Base freight', amount: base }, { code: 'fuel', label: 'Fuel surcharge', amount: fuel }, { code: 'handling', label: 'Handling', amount: handling }, { code: 'tax', label: `VAT (${rate}%)`, amount: tax }];
  await sequelize.query("UPDATE quotations SET amount=:a, currency=:c, valid_until=:v, status='Approved', lines=:l, decided_by=:u, updated_at=:t WHERE id=:i", { replacements: { a: total, c: cur, v: valid, l: JSON.stringify(lines), u: (user && user.id) || null, t, i: r.id } });
  await sequelize.query('INSERT INTO quote_events (quotation_id, kind, amount, note, created_at, updated_at) VALUES (:q,:k,:a,:n,:t,:t)', { replacements: { q: r.id, k: 'quote', a: total, n: str(body.note).slice(0, 255) || 'Priced by operations.', t } });
  await require('./QuoteWorkflow').recordLegacy(r, total, cur, valid, lines, user);   // the previous sent price is kept as a superseded revision
  await FS.applyQuotePrice({ ...r, amount: total, currency: cur, lines: JSON.stringify(lines) });
  if (r.booking_id) await FS.logEvent(r.booking_id, 'Quote sent', `Quote ${r.number}: ${total} ${cur} (valid until ${valid}).`, { id: user && user.id, name: user && user.name, role: user && user.role, kind: 'quote' }).catch(() => {});
  try { await require('./Notifier').notify(r.customer_id, 'quote', 'Quote ready', `Quote ${r.number} is ready: ${total} ${cur}, valid until ${valid}.`, { quote_id: r.id, booking_id: r.booking_id || null }); } catch (e) { /* notification is best effort */ }
  return { id: r.id, number: r.number, status: 'Approved', customer_status: 'Quoted', default_vat_rate: rate, vat_rate: rate, amount: total, currency: cur, valid_until: require('../support/Zone').endOfDay(valid, cur), valid_until_date: valid, line_items: lines.line_items };
}
/** Staff answer to a customer counter-offer: accept (the offered amount becomes the quote) or reject (the quoted price stands). Reprice goes through price(). */
async function respondOffer(id, body, user) {
  const r = await one('SELECT * FROM quotations WHERE id=:i AND deleted_at IS NULL', { i: id }); if (!r) throw err(404, 'Quote not found.');
  if (r.workflow) throw err(409, 'This quotation is managed by the pricing engine.');
  if (r.status !== 'Under Review') throw err(409, 'There is no open counter-offer on this quote.');
  const [ev] = await q("SELECT kind, amount, note FROM quote_events WHERE quotation_id=:i AND kind IN ('negotiate','quote') ORDER BY id DESC LIMIT 1", { i: id });
  if (!ev || ev.kind !== 'negotiate') throw err(409, 'There is no open counter-offer on this quote.');
  const action = str(body.action).toLowerCase(); if (!['accept', 'reject'].includes(action)) throw err(422, 'The action must be accept or reject.', { action: ['Use accept or reject.'] });
  const t = new Date(); const note = str(body.note).slice(0, 255); const valid = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10); const lines = parse(r.lines); let amount = Number(r.amount) || 0;
  if (action === 'accept') {
    amount = Number(ev.amount); const items = (lines.line_items || []).filter((x) => x.code !== 'offer_adjustment'); const sum = items.reduce((s, x) => s + (Number(x.amount) || 0), 0);
    lines.line_items = [...items, { code: 'offer_adjustment', label: 'Agreed discount', amount: amount - sum }];
  }
  await sequelize.query("UPDATE quotations SET amount=:a, valid_until=:v, status='Approved', lines=:l, decided_by=:u, updated_at=:t WHERE id=:i", { replacements: { a: amount, v: valid, l: JSON.stringify(lines), u: (user && user.id) || null, t, i: id } });
  await sequelize.query('INSERT INTO quote_events (quotation_id, kind, amount, note, created_at, updated_at) VALUES (:q,:k,:a,:n,:t,:t)', { replacements: { q: id, k: 'quote', a: amount, n: note || (action === 'accept' ? 'Your offer was accepted.' : 'Your offer was declined; the quoted price stands.'), t } });
  await require('./FreightAdminSync').applyQuotePrice({ ...r, amount, lines: JSON.stringify(lines) });
  try { await require('./Notifier').notify(r.customer_id, 'quote', action === 'accept' ? 'Offer accepted' : 'Offer declined', action === 'accept' ? `Your offer on quote ${r.number} was accepted: ${amount} ${r.currency || 'XAF'}.` : `Your offer on quote ${r.number} was declined; the quoted price of ${amount} ${r.currency || 'XAF'} stands.`, { quote_id: id, booking_id: r.booking_id || null }); } catch (e) { /* best effort */ }
  return { id, number: r.number, status: 'Approved', customer_status: 'Quoted', amount, currency: r.currency || 'XAF', valid_until: require('../support/Zone').endOfDay(valid, r.currency), valid_until_date: valid, action };
}
module.exports = { list, price, respondOffer, VAT };
