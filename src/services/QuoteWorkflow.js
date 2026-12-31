'use strict';
/**
 * Pricing-first quotation workflow for customer booking quote requests (Pricing > Quotation Approval).
 *   request (PENDING_PRICING) -> draft(s) -> finalize & send (SENT) -> ACCEPTED | REJECTED | EXPIRED | SUPERSEDED by revision N+1
 * Reuses `quotations` (the request / the customer-visible current quote) and `quote_events`; every priced version is a row in `quotation_revisions`.
 * Nothing is visible to the customer until finalize(): drafts live only in quotation_revisions (status DRAFT), a SENT revision is never edited.
 * Amounts: integer minor units via public/shared/quote-math.js (the same file the admin form runs); the server result is authoritative.
 */
const crypto = require('crypto');
const { sequelize } = require('../models');
const QM = require('../../public/shared/quote-math');
const CR = require('../support/CurrencyRule');

const q = (sql, r = {}, tx) => sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: tx || null });
const one = async (sql, r, tx) => (await q(sql, r, tx))[0];
const run = (sql, r = {}, tx) => sequelize.query(sql, { replacements: r, transaction: tx || null });
const guarded = async (sql, r, tx) => (await sequelize.query(`${sql} RETURNING id`, { replacements: r, transaction: tx || null, type: 'SELECT' })).length;
const str = (v) => (v == null ? '' : String(v).trim());
const asJson = (v) => (v == null ? null : typeof v === 'string' ? v : JSON.stringify(v));   // pg returns JSON columns as objects; bind them as text
const parse = (v, d = null) => { if (v && typeof v === 'object') return v; try { return v ? JSON.parse(v) : d; } catch (e) { return d; } };
const err = (status, message, errors = {}, code) => Object.assign(new Error(message), { status, errors, code });
const today = () => new Date().toISOString().slice(0, 10);
const plusDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10));
const P = () => require('./Pricing');
const FS = () => require('./FreightAdminSync');

const DEFAULT_TERMS = 'Prices are valid until the date shown and apply to the cargo, route and services described. Charges not listed are excluded. Payment is due as stated on the invoice. Transit times are estimates. Cargo is carried under ASHIA Logistics standard terms and conditions.';

// ───────────── which components apply to which booking
const CATALOGUE = [
  { code: 'base_freight', line: 'base', label: 'Base Freight', description: 'Transport charge for the route and cargo', required: true, positive: true, when: () => true },
  { code: 'fuel_adjustment', line: 'fuel', label: 'Fuel Adjustment', description: 'Fuel price adjustment for the trip', when: () => true },
  { code: 'toll', label: 'Toll Charges', description: 'Road tolls along the route', when: (c) => c.road },
  { code: 'arto_permit', label: 'ARTO / Permit Fee', description: 'Transport authority and cross-border permit fees', when: (c) => c.road && (c.international || c.special) },
  { code: 'packing', label: 'Packing Charges', description: 'Packing, crating and palletising', when: () => true },
  { code: 'gps_tracking', label: 'GPS Tracking', description: 'Live vehicle tracking for the shipment', when: (c) => c.road },
  { code: 'security_escort', label: 'Security Escort', description: 'Escort vehicle / security personnel', when: (c) => c.road && (c.international || c.special) },
  { code: 'sms_alerts', label: 'SMS Delivery Alerts', description: 'SMS status alerts to sender and consignee', when: () => true },
  { code: 'cargo_insurance', label: 'Cargo Insurance', description: 'Insurance against loss and damage in transit', when: () => true },
];
const LINE = Object.fromEntries(CATALOGUE.map((c) => [c.code, c.line || c.code]));   // quotations.lines keeps the legacy codes base / fuel so booking pricing sync keeps working

function contextOf(b) {
  const svc = String(b.service || '').toLowerCase(); const mode = String(b.mode || '').toLowerCase() || (/air/.test(svc) ? 'air' : /sea|ocean|container|fcl|lcl/.test(svc) ? 'sea' : 'road');
  let scope = String(b.scope || '').toLowerCase(); if (!scope) { try { scope = CR.decide({ origin: b.origin, destination: b.destination }).scope; } catch (e) { scope = 'domestic'; } }
  return { mode, road: mode === 'road', scope, international: scope === 'international', special: /heavy|special|hazard|bulk|project|oversize|abnormal/.test(svc) };
}
const isRelevant = (c, ctx) => c.when(ctx);

/** Currencies the admin may choose and the default (CurrencyRule: domestic = the country's own, international = USD / EUR / CNY). */
function currencyRule(b) {
  const def = CR.forBooking(b, null); const ctx = contextOf(b);
  const allowed = def.scope === 'international' ? CR.INTERNATIONAL.slice() : [def.currency];
  return { default: def.currency, allowed, scope: def.scope, country: def.country || null, symbols: Object.fromEntries(allowed.map((c) => [c, QM.symbol(c)])), decimals: Object.fromEntries(allowed.map((c) => [c, QM.decimals(c)])), mode: ctx.mode };
}
function defaultTaxes(b, currency) {
  if (currency === 'INR') return [{ code: 'GST', label: 'GST', rate: 18, suggested: true }];
  const v = FS().defaultVatRate(b ? { ...b, scope: contextOf(b).scope } : null);
  return [{ code: 'VAT', label: 'VAT', rate: v, suggested: true }];
}

// ───────────── rows
async function requestRow(id, tx) {
  const r = await one('SELECT t.*, c.name customer_name, c.email customer_email, c.phone customer_phone FROM quotations t LEFT JOIN customers c ON c.id=t.customer_id WHERE t.id=:i AND t.deleted_at IS NULL AND t.workflow IS NULL', { i: id }, tx);
  if (!r) throw err(404, 'Quote request not found.');
  return r;
}
const bookingOf = (r, tx) => (r.booking_id ? one('SELECT * FROM bookings WHERE id=:i', { i: r.booking_id }, tx) : null);
const revs = (id, tx) => q('SELECT * FROM quotation_revisions WHERE quotation_id=:i ORDER BY revision', { i: id }, tx);
const present = (v) => v && ({ id: v.id, revision: Number(v.revision), status: v.status, quote_number: v.quote_number, currency: v.currency, components: parse(v.components, []), taxes: parse(v.taxes, []), rounding_mode: v.rounding_mode, discount: parse(v.discount), discount_total: v.discount_total == null ? null : Number(v.discount_total), subtotal: v.subtotal == null ? null : Number(v.subtotal), tax_total: v.tax_total == null ? null : Number(v.tax_total), rounding: v.rounding == null ? null : Number(v.rounding), total: v.total == null ? null : Number(v.total), validity_days: v.validity_days, valid_until: day(v.valid_until) || null, terms: v.terms, note: v.note, conversion: parse(v.conversion), created_by_name: v.created_by_name, sent_by_name: v.sent_by_name, sent_at: v.sent_at, responded_at: v.responded_at, response_reason: v.response_reason, created_at: v.created_at, updated_at: v.updated_at });

/** PENDING_PRICING | DRAFT | SENT | NEGOTIATION | ACCEPTED | REJECTED | EXPIRED | REVISION_DRAFT */
function pricingStatus(r, list) {
  const draft = list.find((x) => x.status === 'DRAFT'); const sent = list.filter((x) => ['SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED'].includes(x.status)).slice(-1)[0];
  const fromStatus = { Accepted: 'ACCEPTED', Declined: 'REJECTED', Expired: 'EXPIRED' }[r.status] || (r.status === 'Under Review' ? 'NEGOTIATION' : 'SENT');
  if (!sent && Number(r.amount) > 0) return draft ? 'REVISION_DRAFT' : fromStatus;   // priced before revisions existed
  if (!sent) return draft ? 'DRAFT' : 'PENDING_PRICING';
  if (draft) return 'REVISION_DRAFT';
  return fromStatus;
}
function actionsFor(ps, perms) {
  const a = ['view_booking']; const can = (p) => perms[p];
  if (ps === 'PENDING_PRICING' && can('quote')) a.push('price_send');
  if ((ps === 'DRAFT' || ps === 'REVISION_DRAFT') && can('quote')) a.push('continue_draft');
  if (['SENT', 'NEGOTIATION', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'REVISION_DRAFT'].includes(ps)) a.push('view_sent');
  if (['SENT', 'NEGOTIATION', 'REJECTED', 'EXPIRED'].includes(ps) && can('quote')) a.push('revise');
  if (ps === 'DRAFT') a.push('preview');
  return a;
}

// ───────────── form context
/** The estimate the customer app showed before submitting (Road Pricing snapshot). Reference for the admin only; it is never the quotation. */
async function estimateOf(r, b) {
  const ref = (parse(r.lines, {}) || {}).estimate_ref || (b && b.price_snapshot_id); if (!ref) return null;
  const s = await one('SELECT output FROM road_price_snapshots WHERE reference=:r', { r: ref }).catch(() => null); if (!s) return null;
  const o = parse(s.output, {}) || {}; const cur = String(o.currency || '').toUpperCase(); const amounts = {}; const other = [];
  const kind = (l) => { const c = String(l.code || ''); const t = String(l.label || '').toLowerCase(); if (c === 'freight') return 'base_freight'; if (c === 'fuel') return 'fuel_adjustment'; if (c === 'toll') return 'toll'; if (c === 'insurance') return 'cargo_insurance'; if (/arto|permit/.test(t)) return 'arto_permit'; if (/escort/.test(t)) return 'security_escort'; if (/packing/.test(t)) return 'packing'; if (/sms/.test(t)) return 'sms_alerts'; if (/gps/.test(t)) return 'gps_tracking'; return null; };
  for (const l of o.lines || []) { const k = kind(l); const m = QM.toMinor(Number(l.amount).toFixed(QM.decimals(cur)), cur); if (m === null) continue; if (k) amounts[k] = QM.fromMinor((QM.toMinor(amounts[k] || '0', cur) || 0) + m, cur); else other.push({ label: l.label, amount: QM.fromMinor(m, cur) }); }
  return { reference: ref, currency: cur, amounts, other, taxes: (o.taxes || []).map((t) => ({ code: String(t.code || 'TAX').toUpperCase(), label: t.label || String(t.code || 'Tax').toUpperCase(), rate: Number(t.rate), suggested: true })), total: o.total == null ? null : String(o.total) };
}
function componentDefs(b, est) {
  const ctx = contextOf(b);
  return CATALOGUE.map((c) => ({ code: c.code, label: c.label, description: c.description, required: !!c.required, positive: !!c.positive, relevant: isRelevant(c, ctx) || !!(est && est.amounts[c.code] !== undefined) }));
}
function blankComponents(b, est, cur) {
  return componentDefs(b, est).filter((c) => c.relevant).map((c) => ({ code: c.code, label: c.label, description: c.description, applicable: c.required ? true : null, amount: c.required && est && est.amounts && est.amounts[c.code] && (!cur || est.currency === cur) ? est.amounts[c.code] : '', taxable: true, custom: false, optional: false }));   // a required charge (Base Freight) starts at the customer's estimate; Admin adjusts it
}

async function context(id, user) {
  P().need(user, 'view'); await expireDue();
  const r = await requestRow(id); const b = await bookingOf(r); const est = await estimateOf(r, b); const list = await revs(id); const rule = b ? currencyRule(b) : currencyRule({ currency: r.currency, origin: String(r.route || '').split(' → ')[0], destination: String(r.route || '').split(' → ')[1] });
  const ps = pricingStatus(r, list); const draft = list.find((x) => x.status === 'DRAFT'); const sent = list.filter((x) => ['SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED'].includes(x.status)).slice(-1)[0];
  const base = draft || sent || null; const nextRevision = draft ? Number(draft.revision) : (list.length ? Number(list[list.length - 1].revision) + 1 : 1);
  const bcur = rule.default;
  let form;
  if (base) form = { currency: base.currency || bcur, components: parse(base.components, []), taxes: parse(base.taxes, []), rounding: base.rounding_mode || 'none', discount: parse(base.discount) || { type: 'percent', value: '' }, validity_days: base.validity_days || 7, terms: base.terms || DEFAULT_TERMS, note: base.note || '' };
  else form = { currency: bcur, components: blankComponents(b || {}, est, bcur), taxes: est && est.taxes.length && est.currency === bcur ? est.taxes : defaultTaxes(b, bcur), rounding: 'none', discount: { type: 'percent', value: '' }, validity_days: 7, terms: DEFAULT_TERMS, note: '' };
  const defs = componentDefs(b || {}, est);
  const bookingInfo = b ? { id: b.id, number: b.number, service: b.service, scope: contextOf(b).scope, mode: contextOf(b).mode, origin: b.origin, destination: b.destination, pickup_date: day(b.pickup_date), status: b.status, cargo_description: b.cargo_description, weight_kg: b.weight_kg == null ? null : Number(b.weight_kg), currency: b.currency, details: parse(b.details, {}), created_at: b.created_at } : null;
  const messages = (await q("SELECT id, kind, amount, note, created_at FROM quote_events WHERE quotation_id=:i AND kind IN ('negotiate','revision','decline','accept') ORDER BY id DESC LIMIT 20", { i: id }).catch(() => [])).map((e) => ({ id: e.id, kind: e.kind, amount: e.amount == null ? null : Number(e.amount), note: e.note || '', at: e.created_at }));   // what the customer told us (counter-offer, revision request, decline reason)
  const perms = Object.fromEntries(['view', 'quote', 'send', 'approve'].map((x) => [x, P().can(user, x)]));
  return {
    request: { id: r.id, request_ref: r.number, status: r.status, pricing_status: ps, amount: ps === 'PENDING_PRICING' || ps === 'DRAFT' ? null : Number(r.amount), currency: r.currency, official_number: r.official_number || null, current_revision: Number(r.current_revision || 0), valid_until: day(r.valid_until), response_reason: r.response_reason || null, customer: { id: r.customer_id, name: r.customer_name, email: r.customer_email, phone: r.customer_phone }, route: r.route, service: r.service, cargo: (parse(r.lines, {}) || {}).cargo || null },
    booking: bookingInfo, pricing_status: ps, actions: actionsFor(ps, perms), can: perms, customer_messages: messages, next_revision: nextRevision, editable: perms.quote && !['ACCEPTED'].includes(ps),
    currency_rule: rule, components_catalogue: defs, estimate: est, form, draft: present(draft) || null, current: present(sent) || null, revisions: list.map(present), default_terms: DEFAULT_TERMS,
  };
}

// ───────────── body normalisation + validation + calculation
const yn = (v) => (v === true || ['true', 'yes', '1', 'on'].includes(String(v).toLowerCase()) ? true : v === false || ['false', 'no', '0', 'off'].includes(String(v).toLowerCase()) ? false : null);
function normalise(body) {
  const b = body || {}; const comps = Array.isArray(b.components) ? b.components.slice(0, 40) : [];
  return {
    currency: str(b.currency).toUpperCase(), rounding: str(b.rounding) === 'unit' ? 'unit' : 'none', validity_days: b.validity_days === undefined || b.validity_days === '' ? null : Number(b.validity_days), terms: str(b.terms).slice(0, 4000), note: str(b.note).slice(0, 255),
    components: comps.map((c, i) => ({ code: str(c.code) || `custom_${i + 1}`, label: str(c.label).slice(0, 120), description: str(c.description).slice(0, 255) || null, applicable: yn(c.applicable), amount: c.amount === undefined || c.amount === null ? '' : String(c.amount).trim(), taxable: c.taxable !== false && String(c.taxable) !== 'false', custom: !!c.custom || /^custom_/.test(str(c.code)), optional: !!c.optional })),
    taxes: (Array.isArray(b.taxes) ? b.taxes : []).slice(0, 6).map((t) => ({ code: str(t.code).slice(0, 12).toUpperCase() || 'TAX', label: str(t.label).slice(0, 40) || str(t.code), rate: t.rate === '' || t.rate === undefined ? null : Number(t.rate) })),
    discount: { type: b.discount && b.discount.type === 'amount' ? 'amount' : 'percent', value: b.discount && b.discount.value !== undefined && b.discount.value !== null ? String(b.discount.value).trim().slice(0, 20) : '' },
    expected_total: b.expected_total === undefined || b.expected_total === '' ? null : String(b.expected_total),
  };
}
/** Strict validation + the authoritative calculation. Returns { ok, errors, calc, form }. */
/** A quote request made without a booking (customer app "request a quote") is priced from its own route / service / currency. */
const pseudoOf = (r) => { const [o, d] = String(r.route || '').split(' → '); return { number: null, status: 'Pending', service: r.service, origin: o || null, destination: d || null, currency: r.currency || null, scope: null, mode: null }; };
async function evaluate(r, real, input, { strict = true } = {}) {
  const errors = {}; const add = (k, m) => { (errors[k] = errors[k] || []).push(m); };
  const b = real || pseudoOf(r);
  const f = normalise(input); const defs = componentDefs(b, await estimateOf(r, real));
  if (real && ['Cancelled', 'Rejected'].includes(real.status)) add('booking', `Booking ${real.number} is ${real.status.toLowerCase()}; it cannot be quoted.`);
  // currency
  let cur = f.currency; let conversion = null;
  if (!cur) add('currency', 'Select a currency.');
  else if (b) {
    try { cur = CR.forBooking(b, cur).currency; } catch (e) { if (e.fieldErrors) Object.entries(e.fieldErrors).forEach(([k, v]) => add(k === 'scope' ? 'currency' : k, [].concat(v)[0])); else throw e; }
    if (!errors.currency) conversion = await conversionNote(b, cur, errors);
  }
  // components: every relevant one decided; no duplicates; unknown codes rejected
  const seen = new Set(); const known = new Map(defs.map((d) => [d.code, d]));
  for (const c of f.components) {
    if (seen.has(c.code)) add(`components.${c.code}`, `"${c.label || c.code}" appears twice.`); seen.add(c.code);
    if (!c.custom && !known.has(c.code)) add(`components.${c.code}`, `Unknown charge "${c.code}".`);
    if (!c.custom) { const d = known.get(c.code); if (d) { c.label = d.label; c.description = c.description || d.description; c.required_positive = d.positive; } }
  }
  if (strict) for (const d of defs) { if (d.relevant && !seen.has(d.code)) add(`components.${d.code}`, `"${d.label}" must be marked applicable or not applicable.`); }
  const base = f.components.find((c) => c.code === 'base_freight'); if (strict && (!base || base.applicable !== true)) add('components.base_freight', 'Base Freight must be applicable and greater than zero.');
  // tax configuration
  if (strict && !f.taxes.length) add('taxes', 'Configure at least one tax line (use 0% when no tax applies).');
  for (const t of f.taxes) { if (t.rate === null || !Number.isFinite(t.rate) || QM.rateMilli(t.rate) === null) add(`taxes.${t.code}`, `Tax rate for "${t.label}" must be between 0 and 100 (max 3 decimals).`); }
  // validity
  if (strict && !(Number.isInteger(f.validity_days) && f.validity_days >= 1 && f.validity_days <= 90)) add('validity_days', 'Quotation validity must be a whole number of days between 1 and 90.');
  const calc = QM.calc({ currency: cur, components: f.components.map((c) => ({ ...c, required_positive: c.required_positive })), taxes: f.taxes, rounding: f.rounding, discount: f.discount });
  for (const [k, v] of Object.entries(calc.errors)) { if (!strict && /^components\./.test(k)) continue; (v || []).forEach((m) => add(k, m)); }
  if (strict && calc.ok && !(calc.total_minor > 0)) add('total', 'The grand total must be greater than zero.');
  if (f.expected_total !== null && calc.ok && String(f.expected_total).replace(/,/g, '') !== calc.total && Number(f.expected_total) !== Number(calc.total)) add('total', `The grand total shown (${f.expected_total}) does not match the calculated total (${calc.total}). Reload the form and try again.`);
  return { ok: !Object.keys(errors).length, errors, calc, form: { ...f, currency: cur }, conversion };
}
/** The quotation currency may differ from the booking's only for international bookings; the rate used is recorded, never applied silently. */
async function conversionNote(b, cur, errors) {
  const from = str(b.currency).toUpperCase(); if (!from || from === cur) return null;
  try { CR.forBooking(b, from); } catch (e) { return { note: `Booking currency ${from} does not satisfy the currency rule; the quotation currency ${cur} is set by the rule.`, from, to: cur, rate: null, converted: false }; }
  const rows = await q('SELECT currency, rate_to_xaf, source, effective_from FROM pricing_exchange_rates WHERE currency IN (:a,:b)', { a: from, b: cur });
  const f = rows.find((x) => x.currency === from); const t = rows.find((x) => x.currency === cur);
  if (!f || !t) { (errors.currency = errors.currency || []).push(`The booking is in ${from} and the quotation in ${cur}, but no exchange rate is configured for ${!f ? from : cur}. Add it under Pricing > exchange rates.`); return null; }
  return { from, to: cur, rate: Number(f.rate_to_xaf) / Number(t.rate_to_xaf), source: 'pricing_exchange_rates', effective_from: day(f.effective_from), converted: false, note: 'Reference only: every amount is entered directly in the quotation currency.' };
}

function preview(r, b, ev, rev) {
  const c = ev.calc; const cur = c.currency;
  const lines = c.lines.map((l) => ({ code: l.code, label: l.label, description: l.description, amount: QM.fromMinor(l.amount_minor, cur), taxable: l.taxable }));
  return {
    quotation_number: rev && rev.quote_number ? rev.quote_number : null, quotation_number_note: rev && rev.quote_number ? null : 'Assigned when the quotation is sent', revision: rev ? Number(rev.revision) : null,
    customer: { name: r.customer_name, email: r.customer_email, phone: r.customer_phone }, booking_reference: b ? b.number : null, request_ref: r.number, origin: b ? b.origin : null, destination: b ? b.destination : null, service: b ? b.service : r.service,
    pickup_date: b ? day(b.pickup_date) : null, cargo: { description: b ? b.cargo_description : null, weight_kg: b && b.weight_kg != null ? Number(b.weight_kg) : null, packages: ((b && parse(b.details, {})) || {}).packages || null },
    currency: cur, currency_symbol: QM.symbol(cur), lines, subtotal: c.subtotal, discount: c.discount, discount_label: c.discount_label, total_before_discount: c.gross_total, taxable_amount: QM.fromMinor(c.taxable_minor, cur), taxes: c.taxes.map((t) => ({ code: t.code, label: t.label, rate: t.rate, amount: QM.fromMinor(t.amount_minor, cur) })), tax_total: c.tax_total, rounding: c.rounding, total: c.total,
    validity_days: ev.form.validity_days, valid_until: ev.form.validity_days ? plusDays(ev.form.validity_days) : null, terms: ev.form.terms || DEFAULT_TERMS, conversion: ev.conversion || null,
  };
}

// ───────────── draft / preview
async function history(id, rev, action, note, user, tx, snapshot) {
  await run('INSERT INTO pricing_history (entity_type, entity_id, version, action, from_status, to_status, note, snapshot, actor_id, actor_name, created_at) VALUES (:t,:i,:v,:a,NULL,NULL,:n,:s,:u,:un,:at)', { t: 'quotation', i: id, v: rev, a: action, n: note ? String(note).slice(0, 500) : null, s: snapshot ? JSON.stringify(snapshot) : null, u: user && user.id || null, un: user ? (user.name || user.email) : null, at: new Date() }, tx);
}
const event = (id, kind, amount, note, tx) => run('INSERT INTO quote_events (quotation_id, kind, amount, note, created_at, updated_at) VALUES (:q,:k,:a,:n,:t,:t)', { q: id, k: kind, a: amount, n: note ? String(note).slice(0, 255) : null, t: new Date() }, tx);
function assertEditable(r, list) {
  if (r.status === 'Accepted') throw err(409, 'This quotation was accepted by the customer and can no longer be changed. Use a booking change request instead.', {}, 'ACCEPTED');
  if (['Rejected', 'Cancelled'].includes(r.status)) throw err(409, `A ${r.status.toLowerCase()} request cannot be priced.`);
}
function toRow(ev) {
  const c = ev.calc; const cur = c.currency || null;
  return { cur, components: JSON.stringify(ev.form.components.map(({ required_positive, ...x }) => x)), taxes: JSON.stringify(ev.form.taxes), rm: ev.form.rounding, disc: ev.form.discount && ev.form.discount.value !== '' ? JSON.stringify(ev.form.discount) : null, discamt: c.ok ? c.discount : null, sub: c.ok ? c.subtotal : null, tax: c.ok ? c.tax_total : null, rnd: c.ok ? c.rounding : null, tot: c.ok ? c.total : null, vd: ev.form.validity_days, terms: ev.form.terms || null, note: ev.form.note || null, conv: ev.conversion ? JSON.stringify(ev.conversion) : null };
}
async function saveDraft(id, body, user) {
  P().need(user, 'quote'); const r = await requestRow(id); const b = await bookingOf(r); const list0 = await revs(id); assertEditable(r, list0);
  const ev = await evaluate(r, b, body, { strict: false }); const d = toRow(ev); const now = new Date();
  const complete = await evaluate(r, b, body, { strict: true });   // a draft may be incomplete; the response tells the admin what is still missing
  await sequelize.transaction(async (tx) => {
    const list = await revs(id, tx); const draft = list.find((x) => x.status === 'DRAFT');
    if (draft) await run('UPDATE quotation_revisions SET currency=:cur, components=:components, taxes=:taxes, rounding_mode=:rm, discount=:disc, discount_total=:discamt, subtotal=:sub, tax_total=:tax, rounding=:rnd, total=:tot, validity_days=:vd, terms=:terms, note=:note, conversion=:conv, updated_at=:t WHERE id=:i AND status=\'DRAFT\'', { ...d, t: now, i: draft.id }, tx);
    else {
      const next = list.length ? Number(list[list.length - 1].revision) + 1 : 1;
      try { await run('INSERT INTO quotation_revisions (quotation_id, revision, status, currency, components, taxes, rounding_mode, discount, discount_total, subtotal, tax_total, rounding, total, validity_days, terms, note, conversion, created_by, created_by_name, created_at, updated_at) VALUES (:q,:rev,\'DRAFT\',:cur,:components,:taxes,:rm,:disc,:discamt,:sub,:tax,:rnd,:tot,:vd,:terms,:note,:conv,:u,:un,:t,:t)', { ...d, q: id, rev: next, u: user.id || null, un: user.name || user.email || null, t: now }, tx); }
      catch (e) { if (/unique|duplicate/i.test(String(e.message))) throw err(409, 'Another admin just started a draft for this request. Reload and continue that draft.', {}, 'CONCURRENT'); throw e; }
      await run('UPDATE quotations SET pricing_started_at=COALESCE(pricing_started_at,:t), updated_at=:t WHERE id=:i', { t: now, i: id }, tx);
      await history(id, next, 'draft created', null, user, tx);
    }
  });
  return { saved: true, validation: { ok: complete.ok, errors: complete.errors }, context: await context(id, user) };
}
async function previewQuote(id, body, user) {
  P().need(user, 'view'); const r = await requestRow(id); const b = await bookingOf(r); const list = await revs(id); const ev = await evaluate(r, b, body, { strict: true });
  const draft = list.find((x) => x.status === 'DRAFT');
  return { ok: ev.ok, errors: ev.errors, preview: ev.calc.ok ? preview(r, b, ev, draft) : null };
}

// ───────────── finalize & send
const baseNumber = (id) => `QTN-${new Date().getFullYear()}-${String(id).padStart(6, '0')}`;
const pricingKey = (ev) => crypto.createHash('sha1').update(JSON.stringify({ c: ev.calc.currency, l: ev.calc.lines.map((l) => [l.code, l.label, l.amount_minor, l.taxable]), t: ev.calc.taxes.map((t) => [t.code, t.rate]), r: ev.calc.rounding_minor, d: ev.calc.discount_minor, v: ev.form.validity_days })).digest('hex');
function lineItems(ev) {
  const cur = ev.calc.currency; const out = ev.calc.lines.map((l) => ({ code: LINE[l.code] || l.code, label: l.label, amount: Number(QM.fromMinor(l.amount_minor, cur)), ...(l.description ? { description: l.description } : {}) }));
  for (const t of ev.calc.taxes) out.push({ code: 'tax', label: `${t.label} (${t.rate}%)`, amount: Number(QM.fromMinor(t.amount_minor, cur)), tax_code: t.code, rate: t.rate });
  if (ev.calc.discount_minor > 0) out.push({ code: 'discount', label: ev.calc.discount_label || 'Discount', amount: -Number(QM.fromMinor(ev.calc.discount_minor, cur)) });
  if (ev.calc.rounding_minor) out.push({ code: 'rounding', label: 'Rounding adjustment', amount: Number(QM.fromMinor(ev.calc.rounding_minor, cur)) });
  return out;
}
async function finalize(id, body, user) {
  P().need(user, 'quote'); P().need(user, 'send'); const r = await requestRow(id); const b = await bookingOf(r); const list0 = await revs(id); assertEditable(r, list0);
  const ev = await evaluate(r, b, body, { strict: true });
  if (!ev.ok) throw err(422, 'The quotation is incomplete or invalid. Fix the highlighted fields.', ev.errors, 'VALIDATION');
  const key = pricingKey(ev); const cur = ev.calc.currency; const d = toRow(ev); const now = new Date(); const valid = plusDays(ev.form.validity_days);
  const sentNow = list0.find((x) => x.status === 'SENT');
  if (sentNow && sentNow.pricing_key === key && day(r.valid_until) >= today()) throw err(409, `Quotation ${sentNow.quote_number} already has exactly this pricing and is active. Change the pricing to issue a revision.`, {}, 'DUPLICATE');
  const out = await sequelize.transaction(async (tx) => {
    const list = await revs(id, tx); const cr = await one('SELECT current_revision FROM quotations WHERE id=:i', { i: id }, tx); let rev = list.find((x) => x.status === 'DRAFT');
    const sentTx = list.find((x) => x.status === 'SENT');   // a concurrent finalize may have committed after the check above
    if (sentTx && sentTx.pricing_key === key && (!sentNow || sentNow.id !== sentTx.id)) throw err(409, `Quotation ${sentTx.quote_number} already has exactly this pricing and is active. Change the pricing to issue a revision.`, {}, 'DUPLICATE');
    if (!rev) { const next = list.length ? Number(list[list.length - 1].revision) + 1 : 1; await run('INSERT INTO quotation_revisions (quotation_id, revision, status, created_by, created_by_name, created_at, updated_at) VALUES (:q,:rev,\'DRAFT\',:u,:un,:t,:t)', { q: id, rev: next, u: user.id || null, un: user.name || user.email || null, t: now }, tx); rev = (await revs(id, tx)).find((x) => x.status === 'DRAFT'); }
    const base = list.length && r.official_number ? String(r.official_number).replace(/-R\d+$/, '') : baseNumber(id); const number = Number(rev.revision) > 1 ? `${base}-R${rev.revision}` : base;
    const snap = { preview: preview(r, b, ev, { ...rev, quote_number: number }), calculation: { lines: ev.calc.lines, taxes: ev.calc.taxes, subtotal_minor: ev.calc.subtotal_minor, tax_minor: ev.calc.tax_minor, rounding_minor: ev.calc.rounding_minor, total_minor: ev.calc.total_minor } };
    const n = await guarded("UPDATE quotation_revisions SET status='SENT', quote_number=:num, currency=:cur, components=:components, taxes=:taxes, rounding_mode=:rm, discount=:disc, discount_total=:discamt, subtotal=:sub, tax_total=:tax, rounding=:rnd, total=:tot, validity_days=:vd, valid_until=:vu, terms=:terms, note=:note, conversion=:conv, snapshot=:snap, pricing_key=:key, sent_by=:u, sent_by_name=:un, sent_at=:t, updated_at=:t WHERE id=:i AND status='DRAFT'",
      { ...d, num: number, vu: valid, snap: JSON.stringify(snap), key, u: user.id || null, un: user.name || user.email || null, t: now, i: rev.id }, tx);
    if (!n) throw err(409, 'This quotation was already sent (repeated click or another admin). Reload to see the current state.', {}, 'CONCURRENT');
    await run("UPDATE quotation_revisions SET status='SUPERSEDED', updated_at=:t WHERE quotation_id=:q AND id<>:i AND status IN ('SENT','REJECTED','EXPIRED')", { t: now, q: id, i: rev.id }, tx);
    const ok = await guarded('UPDATE quotations SET current_revision=:rev WHERE id=:i AND current_revision=:old', { rev: rev.revision, i: id, old: Number(cr.current_revision || 0) }, tx);
    if (!ok) throw err(409, 'The quotation was changed by someone else. Reload and retry.', {}, 'CONCURRENT');
    const lines = parse(r.lines, {}) || {}; lines.line_items = lineItems(ev); lines.vat_rate = ev.calc.taxes.length ? ev.calc.taxes.reduce((s, t) => s + t.rate, 0) : 0; lines.subtotal = Number(ev.calc.subtotal); lines.total_before_discount = Number(ev.calc.gross_total); lines.discount = Number(ev.calc.discount); lines.discount_label = ev.calc.discount_label; lines.tax_total = Number(ev.calc.tax_total); lines.rounding = Number(ev.calc.rounding); lines.taxes = ev.calc.taxes.map((t) => ({ code: t.code, label: t.label, rate: t.rate, amount: Number(QM.fromMinor(t.amount_minor, cur)) })); lines.revision = Number(rev.revision); lines.options = []; lines.currency_symbol = QM.symbol(cur);
    await run("UPDATE quotations SET amount=:a, currency=:cur, valid_until=:v, status='Approved', lines=:l, terms=:terms, official_number=:num, sent_at=:t, decided_by=:u, response_reason=NULL, responded_at=NULL, updated_at=:t WHERE id=:i", { a: ev.calc.total, cur, v: valid, l: JSON.stringify(lines), terms: (ev.form.terms || DEFAULT_TERMS).slice(0, 500), num: number, u: user.id || null, t: now, i: id }, tx);
    await event(id, 'quote', Number(ev.calc.total), `${Number(rev.revision) > 1 ? 'Revised quotation' : 'Quotation'} ${number} sent: ${QM.fmt(ev.calc.total_minor, cur)} ${cur}`, tx);
    await history(id, rev.revision, Number(rev.revision) > 1 ? 'revision sent' : 'sent', `${number}: ${QM.fmt(ev.calc.total_minor, cur)} ${cur}`, user, tx, snap);
    return { number, revision: Number(rev.revision), total: ev.calc.total };
  });
  // customer + booking side effects (after commit; failures are logged, never undo a sent quotation)
  const quote = await one('SELECT * FROM quotations WHERE id=:i', { i: id });
  try { await FS().applyQuotePrice(quote); } catch (e) { console.error('[quote-workflow] booking price sync', e.message); }
  if (r.booking_id) await FS().logEvent(r.booking_id, out.revision > 1 ? 'Quote revised' : 'Quote sent', `Quotation ${out.number}: ${QM.fmt(ev.calc.total_minor, cur)} ${cur} (valid until ${valid}).`, { id: user.id, name: user.name, role: user.role, kind: 'quote' }).catch(() => {});
  try { await require('./Notifier').notify(r.customer_id, 'quote', out.revision > 1 ? 'Quotation revised' : 'Quotation received', `Quotation ${out.number}: ${QM.fmt(ev.calc.total_minor, cur)} ${cur}, valid until ${valid}.`, { quote_id: id, quotation: out.number, booking_id: r.booking_id || null }); } catch (e) { /* best effort */ }
  return { sent: true, quotation_number: out.number, revision: out.revision, total: out.total, currency: cur, valid_until: valid, context: await context(id, user) };
}

/** New revision from the latest priced version (sent, declined or expired). The old revision stays untouched and active until the new one is sent. */
async function revise(id, user) {
  P().need(user, 'quote'); const r = await requestRow(id); const list = await revs(id); assertEditable(r, list);
  if (list.find((x) => x.status === 'DRAFT')) return context(id, user);
  const last = list.filter((x) => ['SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED'].includes(x.status)).slice(-1)[0];
  if (!last) throw err(409, 'There is no sent quotation to revise. Use Price & Send.');
  const now = new Date(); const next = Number(list[list.length - 1].revision) + 1;
  try {
    await sequelize.transaction(async (tx) => {
      await run('INSERT INTO quotation_revisions (quotation_id, revision, status, currency, components, taxes, rounding_mode, discount, discount_total, subtotal, tax_total, rounding, total, validity_days, terms, note, conversion, created_by, created_by_name, created_at, updated_at) VALUES (:q,:rev,\'DRAFT\',:cur,:c,:tx,:rm,:disc,NULL,NULL,NULL,NULL,NULL,:vd,:terms,NULL,:conv,:u,:un,:t,:t)', { q: id, rev: next, cur: last.currency, c: asJson(last.components), tx: asJson(last.taxes), rm: last.rounding_mode || 'none', disc: asJson(last.discount), vd: last.validity_days || 7, terms: last.terms, conv: asJson(last.conversion), u: user.id || null, un: user.name || user.email || null, t: now }, tx);
      await history(id, next, 'revision started', `Revising ${last.quote_number || `revision ${last.revision}`}`, user, tx);
    });
  } catch (e) { if (/unique|duplicate/i.test(String(e.message))) return context(id, user); throw e; }
  return context(id, user);
}
async function discardDraft(id, user) {
  P().need(user, 'quote'); const r = await requestRow(id); const n = await guarded("DELETE FROM quotation_revisions WHERE quotation_id=:q AND status='DRAFT'", { q: id });
  if (n) await history(id, 0, 'draft discarded', null, user); void r; return context(id, user);
}

// ───────────── legacy single-step Price & send keeps working but is recorded as a revision too
async function recordLegacy(r, total, cur, valid, lines, user) {
  try {
    await sequelize.transaction(async (tx) => {
      const list = await revs(r.id, tx); const next = list.length ? Number(list[list.length - 1].revision) + 1 : 1; const base = r.official_number ? String(r.official_number).replace(/-R\d+$/, '') : baseNumber(r.id); const number = next > 1 ? `${base}-R${next}` : base; const now = new Date();
      await run("UPDATE quotation_revisions SET status='SUPERSEDED', updated_at=:t WHERE quotation_id=:q AND status IN ('SENT','REJECTED','EXPIRED','DRAFT')", { t: now, q: r.id }, tx);
      const items = (lines.line_items || []); const comps = items.filter((x) => x.code !== 'tax').map((x) => ({ code: x.code, label: x.label, applicable: true, amount: String(x.amount), taxable: true, custom: false }));
      await run("INSERT INTO quotation_revisions (quotation_id, revision, status, quote_number, currency, components, taxes, rounding_mode, subtotal, tax_total, rounding, total, valid_until, snapshot, created_by, sent_by, sent_by_name, sent_at, created_at, updated_at) VALUES (:q,:rev,'SENT',:num,:cur,:c,:tx,'none',:sub,:tax,0,:tot,:v,:sn,:u,:u,:un,:t,:t,:t)", { q: r.id, rev: next, num: number, cur, c: JSON.stringify(comps), tx: JSON.stringify([{ code: 'VAT', label: 'VAT', rate: lines.vat_rate || 0 }]), sub: Number(total) - Number((items.find((x) => x.code === 'tax') || {}).amount || 0), tax: Number((items.find((x) => x.code === 'tax') || {}).amount || 0), tot: total, v: valid, sn: JSON.stringify({ legacy: true, line_items: items }), u: user && user.id || null, un: user && (user.name || user.email) || null, t: now }, tx);
      await run('UPDATE quotations SET official_number=:n, current_revision=:rev, response_reason=NULL, responded_at=NULL WHERE id=:i', { n: number, rev: next, i: r.id }, tx);
    });
  } catch (e) { console.error('[quote-workflow] legacy revision record failed:', e.message); }
}

// ───────────── customer responses, expiry
/** The customer may only act on the CURRENT sent revision. */
function assertCurrent(r, revision) {
  if (revision !== undefined && revision !== null && revision !== '' && Number(revision) !== Number(r.current_revision || 0)) throw err(409, `This is not the latest quotation${r.official_number ? ` (current: ${r.official_number})` : ''}. Reload to see the revised quotation.`, { revision: ['Outdated quotation revision.'] }, 'OUTDATED_REVISION');
}
async function currentRevision(id, tx) { return one("SELECT * FROM quotation_revisions WHERE quotation_id=:q AND status IN ('SENT','ACCEPTED','REJECTED','EXPIRED') ORDER BY revision DESC", { q: id }, tx); }
async function onAccepted(r, actor) {
  const rv = await currentRevision(r.id); const now = new Date();
  if (rv) await run("UPDATE quotation_revisions SET status='ACCEPTED', responded_at=:t, updated_at=:t WHERE id=:i AND status='SENT'", { t: now, i: rv.id });
  await run('UPDATE quotations SET responded_at=:t WHERE id=:i', { t: now, i: r.id }); await event(r.id, 'accept', Number(r.amount), `Accepted by the customer${rv ? ` (quotation ${rv.quote_number || `revision ${rv.revision}`})` : ''}.`);
  await history(r.id, rv ? rv.revision : 0, 'accepted', 'Accepted by the customer', { id: null, name: (actor && actor.name) || 'Customer' });
  return { revision: rv ? Number(rv.revision) : null, quotation_number: rv ? rv.quote_number : r.official_number || null, accepted_at: now.toISOString() };
}
async function onDeclined(r, reason) {
  const rv = await currentRevision(r.id); const now = new Date(); const why = str(reason).slice(0, 255) || null;
  if (rv) await run("UPDATE quotation_revisions SET status='REJECTED', responded_at=:t, response_reason=:w, updated_at=:t WHERE id=:i AND status='SENT'", { t: now, w: why, i: rv.id });
  await run('UPDATE quotations SET responded_at=:t, response_reason=:w WHERE id=:i', { t: now, w: why, i: r.id });
  await history(r.id, rv ? rv.revision : 0, 'rejected', why || 'Declined by the customer', { id: null, name: 'Customer' });
  if (r.booking_id) await FS().logEvent(r.booking_id, 'Quote declined', `Quotation ${(rv && rv.quote_number) || r.number} declined by the customer${why ? `: ${why}` : '.'}`, { name: 'Customer', role: 'customer', kind: 'quote' }).catch(() => {});
}
/** Mark every sent quotation past its validity as EXPIRED (once), tell the customer once, keep the history. Cheap enough to run on reads. */
async function expireDue() {
  const due = await q("SELECT id, number, official_number, customer_id, booking_id, amount, currency, valid_until FROM quotations WHERE deleted_at IS NULL AND workflow IS NULL AND status='Approved' AND valid_until < :d AND amount > 0", { d: today() }).catch(() => []);
  for (const r of due) {
    const n = await guarded("UPDATE quotations SET status='Expired', updated_at=:t WHERE id=:i AND status='Approved'", { t: new Date(), i: r.id }).catch(() => 0); if (!n) continue;
    await run("UPDATE quotation_revisions SET status='EXPIRED', responded_at=:t, updated_at=:t WHERE quotation_id=:q AND status='SENT'", { t: new Date(), q: r.id }).catch(() => {});
    await event(r.id, 'expired', null, `Quotation ${r.official_number || r.number} expired on ${day(r.valid_until)}.`).catch(() => {});
    if (r.booking_id) await FS().logEvent(r.booking_id, 'Quote expired', `Quotation ${r.official_number || r.number} expired. A new quotation can be issued.`, { kind: 'quote' }).catch(() => {});
    require('./Notifier').notify(r.customer_id, 'quote', 'Quotation expired', `Quotation ${r.official_number || r.number} has expired. Request or wait for a new quotation.`, { quote_id: r.id, quotation: r.official_number || r.number, booking_id: r.booking_id || null }).catch(() => {});
  }
  return due.length;
}

/** What the customer may see of a request: nothing priced until a quotation was sent. */
function customerPricing(r) {
  const sent = Number(r.amount) > 0;   // amount is only written when a quotation is sent; drafts live in quotation_revisions
  return { sent, under_review: !sent && !['Declined', 'Rejected'].includes(r.status), message: sent ? null : 'Your booking request was received. Pricing is under review; your quotation will appear here once it is ready.' };
}

module.exports = { CATALOGUE, DEFAULT_TERMS, contextOf, currencyRule, defaultTaxes, componentDefs, pricingStatus, actionsFor, context, saveDraft, previewQuote, finalize, revise, discardDraft, recordLegacy, assertCurrent, onAccepted, onDeclined, expireDue, customerPricing, evaluate, revs, present };
