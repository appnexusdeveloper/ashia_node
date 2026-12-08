'use strict';
/** Customer freight application: air/sea/import/export bookings, booking documents, customs clearance, delivery scheduling, outstanding payments.
 *  Everything is scoped to the caller's customer record; the admin side (review, quotation, customs, location) lives in StaffFreightController. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const { sequelize } = require('../../models');
const { ApiError, ok } = require('../../utils/apiResponse');
const { customerOf } = require('./CustomerAppController');
const DC = require('./CustomerDocumentController');
const F = require('../../support/FreightConfig');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const one = async (sql, r) => (await q(sql, r))[0];
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const str = (v) => (v == null ? '' : String(v).trim());
const E = (errs) => new ApiError(422, 'The given data was invalid.', errs);
const wrap = (fn) => async (req, res) => fn(req, res, await customerOf(req.apiUser));
const idOf = (req) => { const i = parseInt(req.params.id, 10); if (!i) throw new ApiError(404, 'Record not found.'); return i; };
const parse = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
const today = () => new Date().toISOString().slice(0, 10);
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
const paging = (req) => { const per = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20)); const page = Math.max(1, parseInt(req.query.page, 10) || 1); return { per, page, off: (page - 1) * per }; };
const meta = (total, p) => ({ page: p.page, per_page: p.per, total, last_page: Math.max(1, Math.ceil(total / p.per)) });
const notify = (...a) => require('../../services/Notifier').notify(...a);

/** Validate + normalise a freight booking body. */
function validateBooking(b) {
  const errs = {}; const need = (k, m) => { if (!str(b[k])) errs[k] = [m || `The ${k.replace(/_/g, ' ')} field is required.`]; };
  const scope = str(b.scope).toLowerCase(); const mode = str(b.mode).toLowerCase(); const trade = str(b.trade_type || 'none').toLowerCase(); const cat = str(b.category).toLowerCase();
  if (!['domestic', 'international'].includes(scope)) errs.scope = ['scope must be domestic or international.'];
  if (!F.MODES[mode]) errs.mode = ['mode must be air or sea.'];
  if (!['none', 'import', 'export'].includes(trade)) errs.trade_type = ['trade_type must be none, import or export.'];
  else if (trade !== 'none' && scope === 'domestic') errs.trade_type = ['Import/export bookings must be international.'];
  else if (scope === 'international' && trade === 'none') errs.trade_type = ['Choose import or export for an international booking.'];
  if (!F.CATEGORIES[cat]) errs.category = [`category must be one of: ${Object.keys(F.CATEGORIES).join(', ')}.`];
  if (scope === 'domestic' && mode === 'sea') errs.mode = ['Sea freight is available for international bookings only.'];
  need('origin'); need('destination'); need('cargo_description');
  if (str(b.origin) && str(b.origin).toLowerCase() === str(b.destination).toLowerCase()) errs.destination = ['Destination must differ from origin.'];
  const pick = str(b.pickup_date); if (!validDate(pick)) errs.pickup_date = ['A valid pickup_date (YYYY-MM-DD) is required.']; else if (pick < today()) errs.pickup_date = ['The pickup date cannot be in the past.'];
  const wt = Number(b.weight_kg); if (!(wt > 0)) errs.weight_kg = ['The weight must be a positive number.'];
  const pk = Number(b.packages); if (!Number.isInteger(pk) || pk < 1) errs.packages = ['Number of packages must be a whole number of at least 1.'];
  const d = {};
  if (mode === 'sea') {
    const load = str(b.load_type).toUpperCase(); if (!['FCL', 'LCL'].includes(load)) errs.load_type = ['load_type must be FCL or LCL.'];
    if (load === 'FCL') { if (!F.CONTAINERS.includes(str(b.container_size))) errs.container_size = [`container_size must be one of: ${F.CONTAINERS.join(', ')}.`]; d.container_size = str(b.container_size); }
    if (!(Number(b.volume_cbm) > 0)) errs.volume_cbm = ['Cargo volume (CBM) must be a positive number.'];
    need('port_of_loading'); need('port_of_discharge'); Object.assign(d, { load_type: load, volume_cbm: Number(b.volume_cbm), port_of_loading: str(b.port_of_loading), port_of_discharge: str(b.port_of_discharge) });
  } else if (mode === 'air') { need('origin_airport'); need('destination_airport'); if (str(b.origin_airport) && str(b.origin_airport).toUpperCase() === str(b.destination_airport).toUpperCase()) errs.destination_airport = ['Destination airport must differ from origin airport.']; Object.assign(d, { origin_airport: str(b.origin_airport).toUpperCase(), destination_airport: str(b.destination_airport).toUpperCase() }); }
  if (trade !== 'none') {
    need('supplier_name', 'Supplier / consignee name is required.'); need('origin_country'); need('destination_country');
    const norm = (v) => { const x = str(v).toLowerCase(); const c = require('../../support/MobileReference').COUNTRIES.find((y) => y.code.toLowerCase() === x || y.name.toLowerCase() === x); return c ? c.code : x; };
    if (str(b.origin_country) && norm(b.origin_country) === norm(b.destination_country)) errs.destination_country = ['Destination country must differ from origin country for an international booking.'];
    if (str(b.hs_code) && !/^\d{4}(\.?\d{2}){0,3}$/.test(str(b.hs_code))) errs.hs_code = ['The HS code must be 4 to 10 digits.'];
    Object.assign(d, { supplier_name: str(b.supplier_name), origin_country: str(b.origin_country), destination_country: str(b.destination_country), hs_code: str(b.hs_code) || null });
  }
  if (mode === 'air' && trade !== 'none') {
    const R = require('../../support/MobileReference'); const cc = (v) => { const x = str(v).toLowerCase(); const c = R.COUNTRIES.find((y) => y.code.toLowerCase() === x || y.name.toLowerCase() === x); return c && c.code; };
    for (const [ak, ck, label] of [['origin_airport', 'origin_country', 'origin'], ['destination_airport', 'destination_country', 'destination']]) {
      if (!str(b[ak]) || errs[ak]) continue; const ap = F.airportByCode(b[ak]);
      if (!ap || ap.status !== 'Active') errs[ak] = [`${str(b[ak]).toUpperCase()} is not a valid, active airport code.`];
      else if (str(b[ck]) && !errs[ck]) { const c = cc(b[ck]); if (c && c !== ap.country) errs[ak] = [`${ap.code} (${ap.name}) is not in the ${label} country ${c}.`]; }
    }
  }
  for (const k of ['dimensions', 'special_handling', 'delivery_requirements', 'cargo_type', 'delivery_time_window']) if (str(b[k])) d[k] = str(b[k]).slice(0, 255);
  d.packages = pk; d.category = cat;
  if (Object.keys(errs).length) throw E(errs);
  return { scope, mode, trade, d, pick, wt };
}
// International bookings keep the exact legacy names ('Air Freight'/'Sea Freight') so the admin customs-before-delivery rule applies; trade_type holds import/export.
const serviceLabel = (v) => (v.scope === 'international' ? F.MODES[v.mode].label : `Domestic ${F.MODES[v.mode].label}`);

async function mine(req, c) {
  const b = await one('SELECT * FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id });
  if (!b) throw new ApiError(404, 'Booking not found.');
  return b;
}
async function bookingView(b) {
  const d = parse(b.details);
  const docs = await q("SELECT id, doc_type, original_name, size, status, created_at FROM freight_documents WHERE owner_type='booking' AND owner_id=:i AND deleted_at IS NULL ORDER BY id", { i: b.id });
  const need = d.category ? F.requiredDocs({ scope: b.scope, mode: b.mode, trade_type: b.trade_type, category: d.category }) : [];
  const have = new Set(docs.map((x) => x.doc_type));
  const quotes = await q('SELECT id, number, amount, currency, status, valid_until, lines, terms FROM quotations WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: b.id });
  const FS = require('../../services/FreightAdminSync');
  const quote = await one('SELECT id, number, status, amount, currency, valid_until FROM quotations WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: b.id });
  const cs = FS.stageFields(b, quote);
  return {
    customer_status: cs.customer_status, customer_status_key: cs.customer_status_key, customer_status_text: cs.customer_status_text, payment_required: cs.payment_required,
    quotation_id: quote ? quote.id : null, quotation_number: quote ? quote.number : null, quotation_status: quote ? quote.status : null, quotation_status_text: quote ? FS.quoteLabel(quote.status) : null,
    quoted_amount: quote && Number(quote.amount) > 0 ? Number(quote.amount) : null, payment_status: b.payment_status || 'Unpaid', approval_status: b.approval_status || 'Not Submitted',
    id: b.id, number: b.number, service: b.service, scope: b.scope, mode: b.mode, trade_type: b.trade_type, origin: b.origin, destination: b.destination, pickup_date: b.pickup_date,
    cargo_description: b.cargo_description, weight_kg: b.weight_kg, status: b.status, amount: Number(b.amount || 0), info_request: b.info_request, details: d, documents: docs,
    required_documents: F.docList(need).map((r) => ({ ...r, uploaded: have.has(r.id) })), missing_documents: need.filter((r) => !have.has(r)),
    quotations: quotes.map((x) => ({ ...x, amount: Number(x.amount), lines: parse(x.lines) })), created_at: b.created_at,
  };
}
async function insertDocs(c, owner, id, type, files) {
  const t = new Date();
  for (const f of files) await run("INSERT INTO freight_documents (customer_id, owner_type, owner_id, doc_type, file_path, original_name, mime, size, status, created_at, updated_at) VALUES (:c,:ow,:o,:ty,:p,:n,:m,:s,'Pending',:t,:t)", { c: c.id, ow: owner, o: id, ty: type, p: DC.store(`freight/${c.id}`, f), n: f.name, m: f.mime, s: f.size, t });
}
async function myCustoms(req, c) { const r = await one('SELECT * FROM customs_declarations WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!r) throw new ApiError(404, 'Customs request not found.'); return r; }
async function myShipment(req, c) { const r = await one('SELECT * FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!r) throw new ApiError(404, 'Shipment not found.'); return r; }
async function customsView(r) {
  const docs = await q("SELECT id, doc_type, original_name, status, created_at FROM freight_documents WHERE owner_type='customs' AND owner_id=:i AND deleted_at IS NULL", { i: r.id });
  return { id: r.id, number: r.number, booking_id: r.booking_id, shipment_id: r.shipment_id, kind: r.kind, goods: r.goods, hs_code: r.hs_code, border: r.border, status: r.status, charges: r.charges == null ? null : Number(r.charges), currency: r.currency, pending_documents: r.missing_docs ? r.missing_docs.split(',').map((x) => x.trim()).filter(Boolean) : [], notes: r.notes, completed_at: r.completed_at, documents: docs, created_at: r.created_at };
}
async function deliveryView(s) {
  const a = await one('SELECT d.status, dr.name AS driver, v.plate AS vehicle, t.name AS transporter FROM dispatches d LEFT JOIN drivers dr ON dr.id=d.driver_id LEFT JOIN vehicles v ON v.id=d.vehicle_id LEFT JOIN transporters t ON t.id=d.transporter_id WHERE d.shipment_id=:i ORDER BY d.id DESC LIMIT 1', { i: s.id });
  return { id: s.id, number: s.number, origin: s.origin, destination: s.destination, status: s.status, pickup_date: s.pickup_date, pickup_window: s.pickup_window, delivery_date: s.delivery_date, delivery_window: s.delivery_window, delivery_address: s.delivery_address, delivery_instructions: s.delivery_instructions, receiver_name: s.receiver_name, delivered_at: s.delivered_at, pod_available: !!s.pod_path, current_location: s.current_location, assignment: a ? { driver: a.driver, vehicle: a.vehicle, transporter: a.transporter } : null };
}

module.exports = {
  config: (req, res) => ok(res, { modes: F.MODES, categories: Object.entries(F.CATEGORIES).map(([id, v]) => ({ id, label: v.label, required_documents: F.docList(v.docs) })), documents: F.DOCS, containers: F.CONTAINERS, airports: F.AIRPORTS, seaports: F.SEAPORTS, required_fields: F.requiredFieldMatrix(), optional_fields: F.OPTIONAL_FIELDS }),
  airports: (req, res) => { const c = str(req.query.country).toUpperCase(); const s = str(req.query.search || req.query.q).toLowerCase(); ok(res, F.AIRPORTS.filter((a) => (!c || a.country === c) && (!s || `${a.code} ${a.name} ${a.city || ''}`.toLowerCase().includes(s)))); },
  /** All airports grouped by country: [{ country_code, country, count, airports: [{code,name,city}] }]; ?country=FR or ?search= narrows it. */
  airportsByCountry: (req, res) => {
    const R = require('../../support/MobileReference'); const nm = Object.fromEntries(R.COUNTRIES.map((x) => [x.code, x.name]));
    const c = str(req.query.country).toUpperCase(); const s = str(req.query.search || req.query.q).toLowerCase(); const g = new Map();
    for (const a of F.AIRPORTS) {
      if (c && a.country !== c) continue; if (s && !`${a.code} ${a.name} ${a.city || ''}`.toLowerCase().includes(s)) continue;
      if (!g.has(a.country)) g.set(a.country, []); g.get(a.country).push({ code: a.code, name: a.name, city: a.city || null });
    }
    ok(res, [...g].map(([code, list]) => ({ country_code: code, country: nm[code] || code, count: list.length, airports: list.sort((x, y) => x.code.localeCompare(y.code)) })).sort((x, y) => x.country.localeCompare(y.country)));
  },
  seaports: (req, res) => ok(res, F.SEAPORTS),
  cargoCategories: (req, res) => ok(res, Object.entries(F.CATEGORIES).map(([id, v]) => ({ id, label: v.label, required_documents: F.docList(v.docs) }))),

  createBooking: wrap(async (req, res, c) => {
    const v = validateBooking(req.body || {});
    const key = crypto.createHash('sha1').update(JSON.stringify([c.id, req.body])).digest('hex');
    const dup = await one('SELECT number FROM bookings WHERE customer_id=:c AND request_key=:k AND created_at > :t AND deleted_at IS NULL', { c: c.id, k: key, t: new Date(Date.now() - 120000) });
    if (dup) throw new ApiError(409, `Duplicate submission: booking ${dup.number} was just created.`, {}, 'CONFLICT');
    const [{ n }] = await q('SELECT COUNT(*) n FROM bookings'); const number = `BKG-${String(92000 + Number(n) + 1)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`; const t = new Date();
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, cargo_description, weight_kg, pickup_address, delivery_address, scope, mode, trade_type, transport_mode, details, request_key, created_at, updated_at) VALUES (:n,:c,:sv,:o,:d,:p,0,'Pending',:cd,:w,:pa,:da,:sc,:m,:tt,:tm,:dt,:k,:t,:t)",
        { transaction, replacements: { n: number, c: c.id, sv: serviceLabel(v), o: str(req.body.origin).slice(0, 80), d: str(req.body.destination).slice(0, 80), p: v.pick, cd: str(req.body.cargo_description).slice(0, 255), w: v.wt, pa: str(req.body.pickup_address) || null, da: str(req.body.delivery_address) || null, sc: v.scope, m: v.mode, tt: v.trade, tm: v.mode === 'air' ? 'Air' : 'Sea', dt: JSON.stringify(v.d), k: key, t } });
      await sequelize.query("INSERT INTO notifications (customer_id, type, title, body, data, created_at, updated_at) VALUES (:c,'booking','Booking submitted',:b,:d,:t,:t)", { transaction, replacements: { c: c.id, b: `Booking ${number} is pending review.`, d: JSON.stringify({ booking: number }), t } });
    });
    const created = await one('SELECT * FROM bookings WHERE number=:n', { n: number });
    await require('../../services/FreightAdminSync').ensureRecords(created.id);   // admin detail records + linked quote ("Quote under review")
    await require('../../services/FreightAdminSync').logEvent(created.id, 'Booking submitted', `Booking ${created.number} submitted by the customer.`, { id: req.apiUser && req.apiUser.id, name: c.name || 'Customer', role: 'customer', kind: 'status' }).catch(() => {});
    ok(res, await bookingView(created), 'Booking submitted for review.', 201);
  }),
  getBooking: wrap(async (req, res, c) => ok(res, await bookingView(await mine(req, c)))),
  updateBooking: wrap(async (req, res, c) => {
    const b = await mine(req, c);
    if (!['Pending', 'Info Requested'].includes(b.status)) throw new ApiError(409, `A booking in status ${b.status} can no longer be edited.`, {}, 'CONFLICT');
    const cur = { ...parse(b.details), scope: b.scope, mode: b.mode, trade_type: b.trade_type, origin: b.origin, destination: b.destination, cargo_description: b.cargo_description, weight_kg: b.weight_kg, pickup_date: b.pickup_date };
    const m = { ...cur, ...req.body }; const v = validateBooking(m);
    await run("UPDATE bookings SET service=:sv, origin=:o, destination=:d, pickup_date=:p, cargo_description=:cd, weight_kg=:w, scope=:sc, mode=:m, trade_type=:tt, details=:dt, status='Pending', info_request=NULL, updated_at=:t WHERE id=:i",
      { i: b.id, sv: serviceLabel(v), o: str(m.origin).slice(0, 80), d: str(m.destination).slice(0, 80), p: v.pick, cd: str(m.cargo_description).slice(0, 255), w: v.wt, sc: v.scope, m: v.mode, tt: v.trade, dt: JSON.stringify(v.d), t: new Date() });
    ok(res, await bookingView(await one('SELECT * FROM bookings WHERE id=:i', { i: b.id })), 'Booking updated.');
  }),
  listBookings: wrap(async (req, res, c) => {
    const p = paging(req); const w = ['customer_id=:c', 'deleted_at IS NULL']; const r = { c: c.id };
    if (req.query.status) { w.push('status=:s'); r.s = str(req.query.status); }
    if (req.query.search) { w.push('(number LIKE :q OR origin LIKE :q OR destination LIKE :q)'); r.q = `%${str(req.query.search)}%`; }
    if (req.query.from) { w.push('created_at >= :f'); r.f = str(req.query.from); }
    if (req.query.to) { w.push('created_at <= :to'); r.to = `${str(req.query.to)} 23:59:59`; }
    const [{ n }] = await q(`SELECT COUNT(*) n FROM bookings WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT id, number, service, scope, mode, trade_type, origin, destination, pickup_date, status, payment_status, amount, created_at FROM bookings WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT ${p.per} OFFSET ${p.off}`, r);
    const FS = require('../../services/FreightAdminSync');
    const items = [];
    for (const x of rows) {
      const cs = FS.stageFields(x, await one('SELECT id, number, status, amount FROM quotations WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: x.id }));
      items.push({ ...x, amount: Number(x.amount || 0), ...cs });
    }
    ok(res, { items, meta: meta(Number(n), p) });
  }),

  uploadBookingDoc: wrap(async (req, res, c) => {
    const b = await mine(req, c);
    if (['Cancelled', 'Rejected'].includes(b.status)) throw new ApiError(409, `Documents cannot be added to a ${b.status} booking.`, {}, 'CONFLICT');
    const type = str(req.body.doc_type); if (!F.DOCS[type]) throw E({ doc_type: [`doc_type must be one of: ${Object.keys(F.DOCS).join(', ')}.`] });
    const files = DC.takeFiles(req, ['pdf', 'jpg', 'png']); if (files.some((f) => f.size > 10 * 1024 * 1024)) throw E({ file: ['Max file size is 10 MB.'] });
    await insertDocs(c, 'booking', b.id, type, files);
    await require('../../services/FreightAdminSync').logEvent(b.id, 'Document uploaded', `${F.DOCS[type]}: ${files.map((f) => f.name).join(', ')}`, { id: req.apiUser && req.apiUser.id, name: c.name || 'Customer', role: 'customer', kind: 'document' }).catch(() => {});
    if (b.status === 'Info Requested') await run("UPDATE bookings SET status='Pending', info_request=NULL, updated_at=:t WHERE id=:i", { t: new Date(), i: b.id });
    ok(res, await bookingView(await one('SELECT * FROM bookings WHERE id=:i', { i: b.id })), 'Document uploaded.', 201);
  }),
  downloadDoc: wrap(async (req, res, c) => {
    const d = await one('SELECT * FROM freight_documents WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id });
    if (!d) throw new ApiError(404, 'Document not found.');
    const abs = DC.resolveFile(d.file_path); if (!fs.existsSync(abs)) throw new ApiError(404, 'File missing.');
    res.set({ 'Content-Type': d.mime, 'Content-Disposition': `inline; filename="${d.original_name.replace(/[^\w.\- ]/g, '_')}"` }); res.send(fs.readFileSync(abs));
  }),

  requestCustoms: wrap(async (req, res, c) => {
    if (!parseInt((req.body || {}).booking_id, 10)) throw E({ booking_id: ['The booking_id field is required.'] });
    const bk = await mine({ params: { id: (req.body || {}).booking_id } }, c); const d = parse(bk.details);
    if (bk.scope !== 'international') throw E({ booking_id: ['Customs clearance applies to international bookings only.'] });
    if (['Pending', 'Rejected', 'Cancelled', 'Info Requested'].includes(bk.status)) throw new ApiError(409, 'The booking must be approved before requesting clearance.', {}, 'CONFLICT');
    if (await one('SELECT id FROM customs_declarations WHERE booking_id=:b AND deleted_at IS NULL', { b: bk.id })) throw new ApiError(409, 'Customs clearance was already requested for this booking.', {}, 'CONFLICT');
    const hs = str(req.body.hs_code || d.hs_code); if (hs && !/^\d{4}(\.?\d{2}){0,3}$/.test(hs)) throw E({ hs_code: ['The HS code must be 4 to 10 digits.'] });
    const ship = await one('SELECT id FROM shipments WHERE booking_id=:b AND deleted_at IS NULL', { b: bk.id }); const [{ n }] = await q('SELECT COUNT(*) n FROM customs_declarations'); const num = `CUS-${String(5000 + Number(n) + 1)}`;
    await run("INSERT INTO customs_declarations (number, shipment_id, customer_id, booking_id, kind, goods, hs_code, border, status, submitted_on, created_at, updated_at) VALUES (:n,:s,:c,:b,:k,:g,:h,:bo,'Requested',:d,:t,:t)",
      { n: num, s: ship ? ship.id : null, c: c.id, b: bk.id, k: bk.trade_type === 'export' ? 'export' : 'import', g: str(req.body.goods || bk.cargo_description).slice(0, 255), h: hs || null, bo: (bk.trade_type === 'export' ? bk.origin : bk.destination).slice(0, 80), d: today(), t: new Date() });
    await notify(c.id, 'customs', 'Customs clearance requested', `${num} for booking ${bk.number} was received.`, { customs: num });
    ok(res, await customsView(await one('SELECT * FROM customs_declarations WHERE number=:n', { n: num })), 'Customs clearance requested.', 201);
  }),
  listCustoms: wrap(async (req, res, c) => {
    const p = paging(req); const w = ['customer_id=:c', 'deleted_at IS NULL']; const r = { c: c.id }; if (req.query.status) { w.push('status=:s'); r.s = str(req.query.status); }
    const [{ n }] = await q(`SELECT COUNT(*) n FROM customs_declarations WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT * FROM customs_declarations WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT ${p.per} OFFSET ${p.off}`, r);
    ok(res, { items: await Promise.all(rows.map(customsView)), meta: meta(Number(n), p) });
  }),
  getCustoms: wrap(async (req, res, c) => ok(res, await customsView(await myCustoms(req, c)))),
  uploadCustomsDoc: wrap(async (req, res, c) => {
    const cu = await myCustoms(req, c); if (cu.status === 'Cleared') throw new ApiError(409, 'Clearance is already complete.', {}, 'CONFLICT');
    const type = str(req.body.doc_type) || 'customs_declaration'; if (!F.DOCS[type]) throw E({ doc_type: ['Unknown document type.'] });
    await insertDocs(c, 'customs', cu.id, type, DC.takeFiles(req, ['pdf', 'jpg', 'png']));
    if (cu.status === 'Documents Pending') await run("UPDATE customs_declarations SET status='Requested', updated_at=:t WHERE id=:i", { t: new Date(), i: cu.id });
    ok(res, await customsView(await one('SELECT * FROM customs_declarations WHERE id=:i', { i: cu.id })), 'Customs document uploaded.', 201);
  }),

  scheduleDelivery: wrap(async (req, res, c) => {
    const s = await myShipment(req, c); const b = req.body || {}; const errs = {};
    if (['Delivered', 'Cancelled'].includes(s.status)) throw new ApiError(409, `A ${s.status} shipment cannot be rescheduled.`, {}, 'CONFLICT');
    if (!validDate(str(b.delivery_date)) || str(b.delivery_date) < today()) errs.delivery_date = ['A valid future delivery_date (YYYY-MM-DD) is required.'];
    if (!str(b.delivery_address)) errs.delivery_address = ['The delivery address is required.'];
    if (str(b.window) && !['morning', 'afternoon', 'evening'].includes(str(b.window))) errs.window = ['window must be morning, afternoon or evening.'];
    if (Object.keys(errs).length) throw E(errs);
    await run('UPDATE shipments SET delivery_date=:d, delivery_window=:w, delivery_address=:a, delivery_instructions=:i, updated_at=:t WHERE id=:s', { d: str(b.delivery_date), w: str(b.window) || null, a: str(b.delivery_address).slice(0, 255), i: str(b.instructions).slice(0, 255) || null, t: new Date(), s: s.id });
    await notify(c.id, 'delivery', 'Delivery scheduled', `Delivery of ${s.number} set for ${b.delivery_date}.`, { shipment: s.number });
    ok(res, await deliveryView(await one('SELECT * FROM shipments WHERE id=:i', { i: s.id })), 'Delivery scheduled.');
  }),
  schedulePickup: wrap(async (req, res, c) => {
    const s = await myShipment(req, c); const d = str((req.body || {}).pickup_date);
    if (!validDate(d) || d < today()) throw E({ pickup_date: ['A valid future pickup_date is required.'] });
    await run('UPDATE shipments SET pickup_date=:d, pickup_window=:w, updated_at=:t WHERE id=:s', { d, w: str(req.body.window) || null, t: new Date(), s: s.id });
    ok(res, await deliveryView(await one('SELECT * FROM shipments WHERE id=:i', { i: s.id })), 'Pickup scheduled.');
  }),
  listDeliveries: wrap(async (req, res, c) => {
    const p = paging(req); const [{ n }] = await q('SELECT COUNT(*) n FROM shipments WHERE customer_id=:c AND deleted_at IS NULL', { c: c.id });
    const rows = await q(`SELECT * FROM shipments WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC LIMIT ${p.per} OFFSET ${p.off}`, { c: c.id });
    ok(res, { items: await Promise.all(rows.map(deliveryView)), meta: meta(Number(n), p) });
  }),
  getDelivery: wrap(async (req, res, c) => ok(res, await deliveryView(await myShipment(req, c)))),

  outstanding: wrap(async (req, res, c) => {
    const rows = await q('SELECT id, number, amount, paid, due_on FROM invoices WHERE customer_id=:c AND deleted_at IS NULL AND amount > paid ORDER BY id DESC', { c: c.id });
    ok(res, { total: rows.reduce((a, r) => a + Number(r.amount) - Number(r.paid), 0), items: rows.map((r) => ({ ...r, amount: Number(r.amount), paid: Number(r.paid), balance: Number(r.amount) - Number(r.paid) })) });
  }),
  portalDashboard: wrap(async (req, res, c) => {
    const w = ['customer_id=:c', 'deleted_at IS NULL']; const r = { c: c.id };
    if (req.query.from) { w.push('created_at >= :f'); r.f = str(req.query.from); }
    if (req.query.to) { w.push('created_at <= :t'); r.t = `${str(req.query.to)} 23:59:59`; }
    const where = w.join(' AND ');
    const cnt = async (t, extra = '') => Number((await one(`SELECT COUNT(*) n FROM ${t} WHERE ${where} ${extra}`, r)).n);
    const out = (await one('SELECT COALESCE(SUM(amount-paid),0) o FROM invoices WHERE customer_id=:c AND deleted_at IS NULL AND amount>paid', { c: c.id })).o;
    const lim = 'ORDER BY id DESC LIMIT 5';
    ok(res, {
      cards: {
        total_bookings: await cnt('bookings'), pending_bookings: await cnt('bookings', "AND status IN ('Pending','Info Requested')"), confirmed_bookings: await cnt('bookings', "AND status IN ('Approved','Confirmed')"),
        active_shipments: await cnt('shipments', "AND status NOT IN ('Delivered','Cancelled')"), in_transit: await cnt('shipments', "AND status='In Transit'"), delivered: await cnt('shipments', "AND status='Delivered'"),
        cancelled: (await cnt('shipments', "AND status='Cancelled'")) + (await cnt('bookings', "AND status='Cancelled'")), pending_payments: Number(out),
      },
      recent_bookings: await q(`SELECT id, number, service, origin, destination, status, created_at FROM bookings WHERE ${where} ${lim}`, r),
      recent_shipments: await q(`SELECT id, number, origin, destination, status, current_location, eta FROM shipments WHERE ${where} ${lim}`, r),
      upcoming_pickups: await q("SELECT number, origin, pickup_date FROM bookings WHERE customer_id=:c AND deleted_at IS NULL AND pickup_date >= :d AND status NOT IN ('Cancelled','Rejected') ORDER BY pickup_date LIMIT 5", { c: c.id, d: today() }),
      notifications: await q('SELECT id, title, body, created_at, read_at FROM notifications WHERE customer_id=:c ORDER BY id DESC LIMIT 5', { c: c.id }),
      payments: await q('SELECT id, number, amount, paid FROM invoices WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC LIMIT 5', { c: c.id }),
    });
  }),
};
module.exports.notify = notify;
