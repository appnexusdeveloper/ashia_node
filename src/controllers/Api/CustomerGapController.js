'use strict';
/** Customer-app endpoints that were missing (404): lookup aliases, recents, search, calendar and thin aliases over existing handlers. */
const { sequelize } = require('../../models');
const { ApiError, ok } = require('../../utils/apiResponse');
const { CATALOGUE } = require('./ServiceCatalogueController');
const BF = require('./BookingFlowController');
const CA = require('./CustomerAppController');
const QP = require('./QuotePaymentController');
const AC = require('./CustomerAccountController');
const SC = require('./ServiceCatalogueController');
const R = require('../../support/MobileReference');
const LM = require('../../services/LocalMoves');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const str = (v) => (v == null ? '' : String(v).trim());
const cust = async (req) => CA.customerOf(req.apiUser);

// path -> lookup key served by BookingFlowController.meta (same shape as /meta/:key)
const LOOKUPS = {
  '/cargo/categories': 'cargo-categories', '/handling/options': 'loading-options', '/additional-services': 'additional-services', '/vehicles/types': 'vehicle-types',
  '/airports': 'airports', '/ports': 'ports', '/air/service-types': 'air-service-types', '/sea/container-types': 'container-types', '/parcel/service-levels': 'parcel-service-levels',
  '/international/incoterms': 'incoterms', '/mobile/business-sectors': 'industries', '/mobile/business-types': 'business-types', '/mobile/legal-entity-types': 'legal-entities',
};
const lookup = (key) => (req, res) => { req.params = { ...req.params, key }; return BF.meta(req, res); };
const withParams = (fn, extra) => (req, res) => { req.params = { ...req.params, ...extra }; return fn(req, res); };

module.exports = {
  LOOKUPS, lookup, withParams,

  cargoOptions(req, res) {
    const M = BF.META; ok(res, { categories: M['cargo-categories'], natures: M['cargo-natures'], special_handling: M['special-handling'] });
  },

  /** GET /schedule/available-dates?month=YYYY-MM&days=&pickup_lat=&pickup_lng= — same query as /schedule/slots. Starts today while a slot is open. */
  async availableDates(req, res) {
    const month = str(req.query.month);
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ApiError(422, 'The given data was invalid.', { month: ['The month must be in YYYY-MM format.'] });
    const { from, type } = await BF.scheduleQuery(req.query);
    const now = LM.localNow(LM.timezoneFor(from));   // "today" at the pickup location
    const days = Math.min(60, Math.max(1, parseInt(req.query.days, 10) || (month ? 31 : 14)));
    const first = month && `${month}-01` > now.date ? `${month}-01` : now.date;
    const out = [];
    for (let i = 0; out.length < days && i < 120; i++) {
      const x = new Date(Date.parse(first) + i * 86400000); const date = x.toISOString().slice(0, 10);
      if (month && !date.startsWith(month)) break;   // past month: nothing
      if (x.getUTCDay() !== 0 && LM.openSlots(date, type, now).length) out.push({ date, available: true });   // no Sunday pickups
    }
    ok(res, out);
  },

  async intlDocuments(req, res) { ok(res, R.documentsFor('international')); },

  // Express 5: req.query is a read-only getter, so shadow it on the request instead of assigning.
  async recentBookings(req, res) { Object.defineProperty(req, 'query', { value: { ...req.query, per_page: req.query.per_page || 5 }, configurable: true, writable: true }); return CA.bookings(req, res); },

  async draftList(req, res) {
    const c = await cust(req);
    const rows = await q("SELECT id, status, data, updated_at FROM booking_drafts WHERE customer_id=:c AND status='Draft' ORDER BY id DESC LIMIT 50", { c: c.id });
    ok(res, rows.map((r) => { let data = {}; try { data = typeof r.data === 'object' ? r.data : JSON.parse(r.data || '{}'); } catch (e) { /* ignore */ } return { id: r.id, status: r.status, route: data.route || null, sections_done: ['route', 'cargo', 'vehicle', 'schedule', 'handling'].filter((s) => data[s]), updated_at: r.updated_at }; }));
  },

  async recentRoutes(req, res) {
    const c = await cust(req);
    ok(res, await q('SELECT origin, destination, MAX(created_at) last_used FROM bookings WHERE customer_id=:c AND deleted_at IS NULL GROUP BY origin, destination ORDER BY last_used DESC LIMIT 10', { c: c.id }));
  },

  async search(req, res) {
    const s = str(req.query.q || req.query.search).toLowerCase(); if (!s) return ok(res, { services: [], shipments: [], bookings: [] });
    const c = await cust(req); const like = `%${s}%`;
    ok(res, {
      services: CATALOGUE.filter((x) => `${x.id} ${x.name || ''}`.toLowerCase().includes(s)).map((x) => ({ id: x.id, name: x.name })),
      shipments: await q('SELECT id, number, status FROM shipments WHERE customer_id=:c AND deleted_at IS NULL AND LOWER(number) LIKE :l LIMIT 10', { c: c.id, l: like }),
      bookings: await q('SELECT id, number, status FROM bookings WHERE customer_id=:c AND deleted_at IS NULL AND LOWER(number) LIKE :l LIMIT 10', { c: c.id, l: like }),
    });
  },
  suggestions(req, res) { ok(res, ['Track shipment', 'New booking', 'Get a quote', ...CATALOGUE.map((x) => x.name || x.id)].slice(0, 8)); },

  servicesMore(req, res) { return SC.list(req, res); },
  serviceNotices(req, res) { ok(res, []); },

  async shipmentEta(req, res) {
    const c = await cust(req); const s = (await q('SELECT id, number, status, eta FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: parseInt(req.params.id, 10) || 0, c: c.id }))[0];
    if (!s) throw new ApiError(404, 'Shipment not found.');
    const full = await q('SELECT * FROM shipments WHERE id=:i', { i: s.id }).then((r) => r[0]); const t = await require('./CustomerAppController').timeline(full).catch(() => ({}));   // same figures as the milestones screen: ETA from the latest position, the trip's stage
    ok(res, { shipment_id: s.id, number: s.number, status: s.status, eta: s.eta, eta_at: t.eta_at || null, eta_basis: t.eta_basis || null, distance_km: t.distance_km == null ? null : t.distance_km, route_eta: t.route_eta || null, stage: t.stage || null, stage_label: t.stage_label || null, on_hold: !!t.on_hold, hold_reason: t.hold_reason || null, location_updated_at: t.location_updated_at || null, position_source: t.driver_location ? t.driver_location.position_source : null, set_by_admin: !!(t.driver_location && t.driver_location.set_by_admin), driver_location: t.driver_location || null, steps: t.steps || null });
  },
  async shipmentShare(req, res) {
    const c = await cust(req); const s = (await q('SELECT number FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: parseInt(req.params.id, 10) || 0, c: c.id }))[0];
    if (!s) throw new ApiError(404, 'Shipment not found.'); ok(res, { tracking_number: s.number, share_url: `${(process.env.APP_URL || '').replace(/\/$/, '')}/track/${encodeURIComponent(s.number)}` });
  },
  async shipmentException(req, res) { ok(res, { exception: null }); },

  /** Terms of the customer's own quotation: validity, currency and text come from the quotation itself (no demo values). */
  async quoteTerms(req, res) {
    const { customerOf } = require('./CustomerAppController'); const { sequelize } = require('../../models'); const c = await customerOf(req.apiUser);
    const [r] = await sequelize.query('SELECT id, number, official_number, amount, currency, valid_until, terms FROM quotations WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { replacements: { i: parseInt(req.params.id, 10) || 0, c: c.id }, type: 'SELECT' });
    if (!r) throw new (require('../../utils/apiResponse').ApiError)(404, 'Quote not found.');
    const priced = Number(r.amount) > 0; const vu = r.valid_until instanceof Date ? r.valid_until.toISOString().slice(0, 10) : String(r.valid_until || '').slice(0, 10);
    ok(res, { quotation_number: priced ? (r.official_number || null) : null, priced, validity_days: priced && vu ? Math.max(0, Math.ceil((new Date(`${vu}T23:59:59Z`) - Date.now()) / 86400000)) : null, valid_until: priced ? vu : null, payment_terms: 'Payment on acceptance', cancellation: 'Free cancellation up to 24h before pickup', currency: priced ? r.currency : null, terms: priced ? (r.terms || require('../../services/QuoteWorkflow').DEFAULT_TERMS) : null });
  },

  passwordValidate(req, res) {
    const p = String((req.body || {}).password || ''); const issues = [];
    if (p.length < 8) issues.push('At least 8 characters'); if (!/[A-Z]/.test(p)) issues.push('An uppercase letter'); if (!/[a-z]/.test(p)) issues.push('A lowercase letter'); if (!/\d/.test(p)) issues.push('A number');
    ok(res, { valid: issues.length === 0, missing: issues });
  },
  addressValidate(req, res) {
    const b = req.body || {}; const missing = ['city', 'address'].filter((k) => !str(b[k] || b[`${k}_line`] || b.street)); ok(res, { valid: missing.length === 0, missing });
  },
  twoFactor(enabled) { return (req, res) => { req.body = { ...(req.body || {}), enabled }; return AC.setTwoFactor(req, res); }; },
  receipt: QP.receipt,

  // ── generic customer records (customer_records table) ──────────────────────────────────
  records: (kind, { fields = [], required = [], status } = {}) => ({
    async list(req, res) { const c = await cust(req); ok(res, (await q('SELECT * FROM customer_records WHERE customer_id=:c AND kind=:k AND deleted_at IS NULL ORDER BY id DESC', { c: c.id, k: kind })).map(view)); },
    async create(req, res) {
      const c = await cust(req); const data = pick(req.body, fields); chk(data, required); const t = new Date();
      await sequelize.query('INSERT INTO customer_records (customer_id, kind, ref, status, data, created_at, updated_at) VALUES (:c,:k,:r,:s,:d,:t,:t)', { replacements: { c: c.id, k: kind, r: str(req.params.id) || null, s: status || null, d: JSON.stringify(data), t } });
      const [row] = await q('SELECT * FROM customer_records WHERE customer_id=:c AND kind=:k ORDER BY id DESC LIMIT 1', { c: c.id, k: kind }); ok(res, view(row), 'Saved.', 201);
    },
    async get(req, res) { const c = await cust(req); ok(res, view(await own(c, kind, req.params.id))); },
    async update(req, res) {
      const c = await cust(req); const r = await own(c, kind, req.params.id); const data = { ...parseJ(r.data), ...pick(req.body, fields) };
      await sequelize.query('UPDATE customer_records SET data=:d, updated_at=:t WHERE id=:i', { replacements: { d: JSON.stringify(data), t: new Date(), i: r.id } }); ok(res, view({ ...r, data }), 'Updated.');
    },
    async remove(req, res) { const c = await cust(req); const r = await own(c, kind, req.params.id); await sequelize.query('UPDATE customer_records SET deleted_at=:t WHERE id=:i', { replacements: { t: new Date(), i: r.id } }); ok(res, { deleted: true }, 'Deleted.'); },
    // singleton per customer (emergency contact, personal details, photo)
    async getOne(req, res) { const c = await cust(req); const r = (await q('SELECT * FROM customer_records WHERE customer_id=:c AND kind=:k AND deleted_at IS NULL ORDER BY id DESC LIMIT 1', { c: c.id, k: kind }))[0]; ok(res, r ? view(r) : {}); },
    async putOne(req, res) {
      const c = await cust(req); const data = pick(req.body, fields); chk(data, required); const t = new Date();
      const r = (await q('SELECT id, data FROM customer_records WHERE customer_id=:c AND kind=:k AND deleted_at IS NULL LIMIT 1', { c: c.id, k: kind }))[0];
      if (r) { const merged = { ...parseJ(r.data), ...data }; await sequelize.query('UPDATE customer_records SET data=:d, updated_at=:t WHERE id=:i', { replacements: { d: JSON.stringify(merged), t, i: r.id } }); return ok(res, merged, 'Saved.'); }
      await sequelize.query('INSERT INTO customer_records (customer_id, kind, data, created_at, updated_at) VALUES (:c,:k,:d,:t,:t)', { replacements: { c: c.id, k: kind, d: JSON.stringify(data), t } }); ok(res, data, 'Saved.');
    },
  }),

  async deleteNotification(req, res) {
    const c = await cust(req); const n = (await q('SELECT id FROM notifications WHERE id=:i AND customer_id=:c', { i: parseInt(req.params.id, 10) || 0, c: c.id }))[0];
    if (!n) throw new ApiError(404, 'Notification not found.'); await sequelize.query('DELETE FROM notifications WHERE id=:i', { replacements: { i: n.id } }); ok(res, { deleted: true }, 'Notification deleted.');
  },

  async setDefaultAddress(req, res) {
    const c = await cust(req); const id = parseInt(req.params.id, 10) || 0;
    if (!(await q('SELECT id FROM customer_addresses WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: id, c: c.id }))[0]) throw new ApiError(404, 'Address not found.');
    await sequelize.query('UPDATE customer_addresses SET is_default=:f WHERE customer_id=:c', { replacements: { f: false, c: c.id } });
    await sequelize.query('UPDATE customer_addresses SET is_default=:t WHERE id=:i', { replacements: { t: true, i: id } }); ok(res, { id, is_default: true }, 'Default address updated.');
  },
  async setAddressGeo(req, res) {
    const c = await cust(req); const id = parseInt(req.params.id, 10) || 0; const lat = Number((req.body || {}).lat); const lon = Number((req.body || {}).lon ?? (req.body || {}).lng ?? (req.body || {}).longitude);
    if (!(lat >= -90 && lat <= 90) || !(lon >= -180 && lon <= 180)) throw new ApiError(422, 'The given data was invalid.', { lat: ['Valid lat and lon are required.'] });
    if (!(await q('SELECT id FROM customer_addresses WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: id, c: c.id }))[0]) throw new ApiError(404, 'Address not found.');
    await sequelize.query('UPDATE customer_addresses SET lat=:a, lon=:o, geo_source=\'device\', updated_at=:t WHERE id=:i', { replacements: { a: lat, o: lon, t: new Date(), i: id } }); ok(res, { id, lat, lon, lng: lon, geo_point: { lat, lng: lon } }, 'Location saved.');
  },

  async credit(req, res) { return AC.wallet(req, res); },
  async downloadInvoice(req, res) { req.params = { ...req.params, id: `invoice-${req.params.id}` }; return require('./CustomerDocumentController').documentDownloadUrl(req, res); },
  async downloadQuote(req, res) { req.params = { ...req.params, id: `quote-${req.params.id}` }; return require('./CustomerDocumentController').documentDownloadUrl(req, res); },
  async registerCorporate(req, res) { req.body = { ...(req.body || {}), account_type: 'company' }; return require('./MobileAuthController').register(req, res); },
};

const parseJ = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
const e164 = (p) => { const s = p == null ? '' : String(p).replace(/[^\d+]/g, ''); return s && !s.startsWith('+') ? `+${s}` : (s || null); };
const view = (r) => { const d = parseJ(r.data); if (d.phone) d.phone = e164(d.phone); return { id: r.id, ref: r.ref, status: r.status, ...d, created_at: r.created_at }; };
const pick = (b, fields) => { const o = {}; for (const k of fields) if ((b || {})[k] !== undefined) o[k] = typeof b[k] === 'string' ? b[k].trim().slice(0, 500) : b[k]; return o; };
const chk = (d, req) => { const e = {}; req.forEach((k) => { if (d[k] === undefined || d[k] === '') e[k] = [`The ${k} field is required.`]; }); if (Object.keys(e).length) throw new ApiError(422, 'The given data was invalid.', e); };
async function own(c, kind, id) { const r = (await q('SELECT * FROM customer_records WHERE id=:i AND customer_id=:c AND kind=:k AND deleted_at IS NULL', { i: parseInt(id, 10) || 0, c: c.id, k: kind }))[0]; if (!r) throw new ApiError(404, 'Record not found.'); return r; }
