'use strict';
/** Customer app: countries / transit corridors, document requirements, customs declaration on a draft, and warehouses. */
const { sequelize } = require('../../models');
const { ApiError, ok } = require('../../utils/apiResponse');
const { customerOf } = require('./CustomerAppController');
const { CATALOGUE } = require('./ServiceCatalogueController');
const R = require('../../support/MobileReference');

const str = (v) => (v == null ? '' : String(v).trim());
const E = (field, msg) => new ApiError(422, 'The given data was invalid.', { [field]: [msg] });
const country = (code) => R.COUNTRIES.find((c) => c.code === str(code).toUpperCase());
const wrap = (fn) => async (req, res) => fn(req, res, await customerOf(req.apiUser));

module.exports = {
  async countries(req, res) {
    await require('../../services/OperatingCountries').refresh();
    const s = str(req.query.q || req.query.search).toLowerCase();
    ok(res, require('../../support/Locales').orderCountries(R.COUNTRIES)
      .filter((c) => req.query.scope === 'land' ? (c.cities && c.cities.length) : true)   // default: full ISO list (air/sea ship worldwide); ?scope=land limits to land-corridor countries
      .filter((c) => !s || (/^[a-z]{2}$/.test(s) ? c.code.toLowerCase() === s : c.name.toLowerCase().includes(s) || (c.dial_code || '').toLowerCase().includes(s)))
      .map(({ cities, ...c }) => ({ ...c, country_code: c.code, iso2: c.code, flag: c.flag_url, flagUrl: c.flag_url, flagEmoji: c.flag_emoji, countryCode: c.code, dialCode: c.dial_code })));
  },

  cities(req, res) {
    const c = country(req.params.code); if (!c) throw new ApiError(404, 'Country not found.');
    const s = str(req.query.q || req.query.search).toLowerCase();
    ok(res, c.cities.filter((n) => !s || n.toLowerCase().includes(s)).map((name) => ({ name, country: c.code })));
  },

  /** Countries a land shipment crosses between two countries (either direction). */
  transit(req, res) {
    const a = str(req.query.origin).toUpperCase(); const b = str(req.query.destination).toUpperCase();
    if (!a || !b) throw E(a ? 'destination' : 'origin', 'Both origin and destination country codes are required.');
    for (const x of [a, b]) if (!country(x)) throw E('origin', `Unknown country code ${x}.`);
    if (a === b) throw E('destination', 'The destination country must differ from the origin.');
    const path = R.CORRIDORS[`${a}-${b}`] || (R.CORRIDORS[`${b}-${a}`] || []).slice().reverse();
    if (!path.length) throw new ApiError(422, 'No land corridor is available between these countries.', { route: ['No land corridor is available between these countries.'] });
    ok(res, { origin: a, destination: b, countries: path.map((c) => { const { cities, ...x } = country(c); return x; }), transit: path.slice(1, -1) });
  },

  documents(req, res) {
    const svc = CATALOGUE.find((s) => s.id === req.query.service || s.code === req.query.service);
    if (!svc) throw E('service', 'A valid service is required.');
    ok(res, { service: svc.id, group: svc.group, documents: R.documentsFor(svc.group) });
  },

  saveCustoms: wrap(async (req, res, c) => {
    const id = parseInt(req.params.id, 10);
    const d = id && (await sequelize.query('SELECT * FROM booking_drafts WHERE id=:i AND customer_id=:c', { replacements: { i: id, c: c.id }, type: 'SELECT' }))[0];
    if (!d) throw new ApiError(404, 'Draft not found.');
    if (d.status !== 'Draft') throw new ApiError(409, 'This booking has already been submitted.', {}, 'CONFLICT');
    const data = typeof d.data === 'string' ? JSON.parse(d.data || '{}') : (d.data || {});
    const svc = data.route && CATALOGUE.find((s) => s.id === data.route.service);
    if (svc && svc.group !== 'international') throw new ApiError(409, 'A customs declaration applies to international bookings only.', {}, 'CONFLICT');
    const b = req.body || {}; const errs = {};
    const hs = str(b.hs_code); if (!/^\d{4}(\.?\d{2}){0,3}$/.test(hs)) errs.hs_code = ['The HS code must be 4 to 10 digits (e.g. 0901 or 0901.11).'];
    const inc = str(b.incoterm).toUpperCase(); if (!R.META.incoterms.some((x) => x.id === inc)) errs.incoterm = ['Unknown incoterm.'];
    if (!(Number(b.declared_value) > 0)) errs.declared_value = ['The declared value must be a positive number.'];
    const cur = str(b.currency).toUpperCase() || 'USD'; if (!/^[A-Z]{3}$/.test(cur)) errs.currency = ['The currency must be a 3-letter code.'];
    const og = country(b.origin_country); const dg = country(b.destination_country);
    if (!og) errs.origin_country = ['A valid origin_country code is required.'];
    if (!dg) errs.destination_country = ['A valid destination_country code is required.'];
    if (!str(b.goods_description)) errs.goods_description = ['The goods description field is required.'];
    if (Object.keys(errs).length) throw new ApiError(422, 'The given data was invalid.', errs);
    const customs = { hs_code: hs, incoterm: inc, declared_value: Number(b.declared_value), currency: cur, origin_country: og.code, destination_country: dg.code, goods_description: str(b.goods_description).slice(0, 255) };
    data.customs = customs;
    await sequelize.query('UPDATE booking_drafts SET data=:j, updated_at=:t WHERE id=:i', { replacements: { j: JSON.stringify(data), t: new Date(), i: d.id } });
    ok(res, { id: d.id, customs }, 'Customs declaration saved.');
  }),

  /** Bookable warehouses: operational and with a storage rate. storage_types is a list; `type` is kept (first type) for older app builds. */
  async warehouses(req, res) {
    const WB = require('../../support/WarehouseBooking');
    const w = ["status='Operational'", 'deleted_at IS NULL', 'rate_per_m2 > 0']; const r = {};
    if (req.query.city) { w.push('lower(city)=:c'); r.c = str(req.query.city).toLowerCase(); }
    const rows = await sequelize.query(`SELECT id, name, city, address, type, storage_types, capacity, rate_per_m2 FROM warehouses WHERE ${w.join(' AND ')} ORDER BY name`, { replacements: r, type: 'SELECT' });
    const t = str(req.query.type).toLowerCase();
    ok(res, rows.map((x) => { const st = WB.types(x); return { id: x.id, name: x.name, city: x.city, address: x.address || null, type: st[0], storage_types: st, capacity: Number(x.capacity) || 0, capacity_m2: Number(x.capacity) || 0, rate_per_m2: Number(x.rate_per_m2) || 0, currency: 'XAF', rate_unit: 'per_m2_per_month' }; }).filter((x) => !t || x.storage_types.some((y) => y.toLowerCase() === t)));
  },
};
