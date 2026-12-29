'use strict';
/**
 * Customer app: price estimates and formal quotations from the central pricing engine.
 * The customer only ever sends cargo/route facts; amounts are always recalculated server-side. Internal tariff ids, rates and other
 * customers' contract terms are never returned.
 */
const { ApiError, ok } = require('../../utils/apiResponse');
const { customerOf } = require('./CustomerAppController');
const E = require('../../services/PricingEngine');
const P = require('../../services/Pricing');
const { sequelize } = require('../../models');

const wrap = (fn) => async (req, res) => {
  try { return await fn(req, res, await customerOf(req.apiUser)); } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e.status && e.status < 500) throw new ApiError(e.status, e.code === 'NO_TARIFF' || e.code === 'PRICING_CONFLICT' ? (e.code === 'NO_TARIFF' ? 'No price is available online for this request. Please request a formal quotation.' : 'A price could not be determined automatically. Please request a formal quotation.') : e.message, e.code === 'PRICING_CONFLICT' ? {} : (e.errors || {}), e.code || undefined);
    throw e;
  }
};
const VISIBLE = ['Sent to Customer', 'Customer Accepted', 'Customer Declined', 'Expired', 'Converted to Booking'];
const LABEL = { Draft: 'Under Review', 'Pending Approval': 'Under Review', 'Under Review': 'Under Review', 'Revision Requested': 'Under Review', Approved: 'Under Review', Rejected: 'Not Available', 'Sent to Customer': 'Quoted', 'Customer Accepted': 'Accepted', 'Customer Declined': 'Declined', Expired: 'Expired', 'Converted to Booking': 'Booked' };
const parse = E.parse;
const SYSTEM = P.SYSTEM;
const view = (r) => { const sent = VISIBLE.includes(r.workflow); const ln = parse(r.lines); return { id: r.id, number: r.number, status: LABEL[r.workflow] || r.workflow, service: r.service, route: r.route, kind: r.kind, scope: r.scope, revision: r.revision, amount: sent ? Number(r.amount) : null, currency: r.currency, valid_until: r.valid_until ? E.day(r.valid_until) : null, cargo: ln.cargo || null, items: sent ? (ln.line_items || []).map((i) => ({ code: i.code, label: String(i.label).replace(/ - CTR-\d+/, ''), amount: i.amount })) : [], can_accept: r.workflow === 'Sent to Customer', booking: r.booking_id ? { id: r.booking_id, number: r.booking_no } : null, requested_at: r.created_at }; };
const mine = async (req, c) => {
  const i = parseInt(req.params.id, 10); const [r] = i ? await sequelize.query("SELECT t.*, b.number booking_no FROM quotations t LEFT JOIN bookings b ON b.id=t.booking_id WHERE t.id=:i AND t.customer_id=:c AND t.deleted_at IS NULL AND t.workflow IS NOT NULL AND (t.workflow IN ('Sent to Customer','Customer Accepted','Customer Declined','Expired','Converted to Booking') OR (t.prepared_by IS NULL AND t.workflow <> 'Rejected'))", { replacements: { i, c: c.id }, type: 'SELECT' }) : [];
  if (!r) throw new ApiError(404, 'Quote not found.'); return r;
};
const fail = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { if (e instanceof ApiError) throw e; if (e.status && e.status < 500) throw new ApiError(e.status, e.message, e.errors || {}, e.code || undefined); throw e; } };

/** Household moves need no weight: answer "price on request" with the item estimate instead of asking for it. */
async function householdEstimate(res, c, b) {
  const HH = require('../../services/Household'); let data = null;
  if (b.draft_id) {
    const [dr] = await sequelize.query('SELECT data FROM booking_drafts WHERE id=:i AND customer_id=:c', { replacements: { i: Number(b.draft_id), c: c.id }, type: 'SELECT' });
    if (!dr) throw new ApiError(404, 'Draft not found.');
    try { data = typeof dr.data === 'string' ? JSON.parse(dr.data) : dr.data; } catch (e) { data = {}; }
  }
  if (b.booking_type !== 'household' && !(data && data.booking_type === 'household')) return false;   // other values are left to the normal estimate
  const r = (data && data.route) || {};
  const items = data && data.items ? data.items : (b.items ? await HH.cleanItems(b.items) : []);
  const pt = (side) => { const o = b[side] || {}; return { lat: r[`${side}_lat`] ?? o.lat ?? o.latitude ?? b[`${side}_lat`], lng: r[`${side}_lng`] ?? o.lng ?? o.longitude ?? b[`${side}_lng`] }; };
  const z = await HH.classify(pt('pickup'), pt('delivery'));
  ok(res, { booking_type: 'household', price_on_request: true, reason: 'Household moves are quoted after submit.', service_type: z.service_type, estimate: await HH.estimate(items, r.pickup_country), ...(b.draft_id ? { draft_id: Number(b.draft_id) } : {}) });
  return true;
}

module.exports = {
  meta: wrap(async (req, res) => { const m = await P.meta(); ok(res, { services: [{ kind: 'domestic', label: 'Domestic Freight' }, { kind: 'ftl', label: 'Full Truckload (FTL)' }, { kind: 'ltl', label: 'Less than Truckload (LTL)' }, { kind: 'international', label: 'International' }, { kind: 'air', label: 'Air Freight' }, { kind: 'sea', label: 'Sea Freight (FCL / LCL)' }, { kind: 'specialized', label: 'Heavy & Specialized Cargo' }], vehicle_types: m.vehicle_types.map((v) => v.name), container_types: m.container_types, cargo_categories: m.cargo_categories, special_categories: m.special_categories, currencies: m.currencies.map((x) => x.currency), sea_types: ['FCL', 'LCL'], modes: m.transport_modes }); }),
  estimate: wrap(fail(async (req, res, c) => { const b = req.body || {}; if (await householdEstimate(res, c, b)) return; if (b.pickup || b.delivery || String(b.kind || '').toLowerCase() === 'road') { const RP = require('../../services/RoadPricing'); let inp = b; if (b.draft_id) { const [dr] = await sequelize.query('SELECT * FROM booking_drafts WHERE id=:i AND customer_id=:c', { replacements: { i: Number(b.draft_id), c: c.id }, type: 'SELECT' }); if (!dr) throw new ApiError(404, 'Draft not found.'); let data = dr.data; try { data = typeof data === 'string' ? JSON.parse(data) : data; } catch (e) { data = {}; } inp = RP.fromDraft({ id: dr.id, data }, b); } return ok(res, { ...RP.publicView(await RP.estimate({ ...inp, customer_id: c.id })), ...(b.draft_id ? { draft_id: Number(b.draft_id), priced_from: 'draft' } : {}) }); } const r = await E.calculate({ ...req.body, customer_id: c.id }, { persist: true, source: 'customer' }); ok(res, E.publicView(r)); })),
  compare: wrap(fail(async (req, res, c) => { const r = await E.compare({ ...req.body, customer_id: c.id }, ['ftl', 'ltl'], { persist: false, source: 'customer' }); ok(res, { cheapest: r.cheapest, options: r.options.map((o) => (o.ok ? { kind: o.kind, total: o.total, currency: o.currency, chargeable_weight_kg: o.chargeable_weight_kg } : { kind: o.kind, available: false, message: o.code === 'NO_TARIFF' ? 'Not offered on this route.' : o.error })) }); })),
  requestQuote: wrap(fail(async (req, res, c) => {
    const body = { ...req.body, customer_id: c.id }; delete body.amount; delete body.total; delete body.prepared_by;
    const dup = await sequelize.query("SELECT id FROM quotations WHERE customer_id=:c AND workflow IN ('Draft','Pending Approval','Under Review','Revision Requested') AND created_at > :t AND deleted_at IS NULL AND route=:r AND kind=:k AND service IS NOT NULL", { replacements: { c: c.id, t: new Date(Date.now() - 120000), r: `${E.str(body.origin_city || body.origin_point || body.origin_country) || '-'} → ${E.str(body.dest_city || body.destination_city || body.dest_point || body.destination_airport || body.destination_seaport || body.dest_country || body.destination_country) || '-'}`.slice(0, 120), k: E.str(body.kind)}, type: 'SELECT' }).catch(() => []);
    if (dup.length) throw new ApiError(409, 'An identical quotation request was just submitted.', {}, 'DUPLICATE');
    const gen = await P.quotes.generate(body, SYSTEM, 'customer'); await P.quotes.submit(gen.id, SYSTEM); const row = await mine({ params: { id: gen.id } }, c); ok(res, view(row), 'Quotation requested. You will be notified once it is approved.', 201);
  })),
  list: wrap(async (req, res, c) => {
    const per = Math.min(50, Math.max(1, parseInt(req.query.per_page, 10) || 20)); const pg = Math.max(1, parseInt(req.query.page, 10) || 1);
    const rows = await sequelize.query("SELECT t.*, b.number booking_no FROM quotations t LEFT JOIN bookings b ON b.id=t.booking_id WHERE t.customer_id=:c AND t.deleted_at IS NULL AND t.workflow IS NOT NULL AND (t.workflow IN ('Sent to Customer','Customer Accepted','Customer Declined','Expired','Converted to Booking') OR (t.prepared_by IS NULL AND t.workflow <> 'Rejected')) ORDER BY t.id DESC LIMIT :l OFFSET :o", { replacements: { c: c.id, l: per, o: (pg - 1) * per }, type: 'SELECT' });
    const [{ n }] = await sequelize.query("SELECT COUNT(*) n FROM quotations WHERE customer_id=:c AND deleted_at IS NULL AND workflow IS NOT NULL AND (workflow IN ('Sent to Customer','Customer Accepted','Customer Declined','Expired','Converted to Booking') OR (prepared_by IS NULL AND workflow <> 'Rejected'))", { replacements: { c: c.id }, type: 'SELECT' });
    ok(res, { items: rows.map(view), meta: { page: pg, per_page: per, total: Number(n), last_page: Math.max(1, Math.ceil(Number(n) / per)) } });
  }),
  get: wrap(async (req, res, c) => ok(res, view(await mine(req, c)))),
  pdf: wrap(fail(async (req, res, c) => { const r = await mine(req, c); if (!VISIBLE.includes(r.workflow)) throw new ApiError(409, 'The quotation is not available yet.'); const d = await P.quotes.pdf(r.id, { customerId: c.id }); res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${d.name}"` }); res.send(d.buffer); })),
  accept: wrap(fail(async (req, res, c) => { const r = await mine(req, c); await P.quotes.accept(r.id, null, { customerId: c.id }); ok(res, view(await mine(req, c)), 'Quotation accepted.'); })),
  decline: wrap(fail(async (req, res, c) => { const r = await mine(req, c); await P.quotes.decline(r.id, req.body || {}, null, { customerId: c.id }); ok(res, view(await mine(req, c)), 'Quotation declined.'); })),
  convert: wrap(fail(async (req, res, c) => { const r = await mine(req, c); const out = await P.quotes.convert(r.id, null, { customerId: c.id }); ok(res, { booking: out.booking, quotation: view(await mine(req, c)) }, 'Booking created from your quotation.', 201); })),
};
