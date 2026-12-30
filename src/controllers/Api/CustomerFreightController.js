'use strict';
/** Customer freight application: air/sea/import/export bookings, booking documents, customs clearance, delivery scheduling, outstanding payments.
 *  Everything is scoped to the caller's customer record; the admin side (review, quotation, customs, location) lives in StaffFreightController. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const { sequelize } = require('../../models');
const GP = require('../../services/GeoPoints');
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
  need('origin'); need('destination'); need('cargo_description');
  if (str(b.origin) && str(b.origin).toLowerCase() === str(b.destination).toLowerCase()) errs.destination = ['Destination must differ from origin.'];
  const pick = str(b.pickup_date); if (!validDate(pick)) errs.pickup_date = ['A valid pickup_date (YYYY-MM-DD) is required.']; else if (pick < today()) errs.pickup_date = ['The pickup date cannot be in the past.'];
  const wt = Number(b.weight_kg); if (!(wt > 0)) errs.weight_kg = ['The weight must be a positive number.'];
  const pk = Number(b.packages); if (!Number.isInteger(pk) || pk < 1) errs.packages = ['Number of packages must be a whole number of at least 1.'];
  const d = {};
  if (mode === 'sea') {
    const load = str(b.load_type).toUpperCase(); if (!['FCL', 'LCL'].includes(load)) errs.load_type = ['load_type must be FCL or LCL.'];
    if (load === 'FCL') { if (!F.CONTAINERS.includes(str(b.container_size))) errs.container_size = [`container_size must be one of: ${F.CONTAINERS.join(', ')}.`]; d.container_size = str(b.container_size); }
    if ((load === 'LCL' || str(b.volume_cbm) !== '') && !(Number(b.volume_cbm) > 0)) errs.volume_cbm = ['Cargo volume (CBM) must be a positive number.'];
    need('port_of_loading'); need('port_of_discharge');
    const R0 = require('../../support/MobileReference'); const cc0 = (v) => { const x = str(v).toLowerCase(); const c = R0.COUNTRIES.find((y) => y.code.toLowerCase() === x || y.name.toLowerCase() === x); return c ? c.code : null; };
    const pol = F.portByInput(b.port_of_loading); const pod = F.portByInput(b.port_of_discharge);
    if (str(b.port_of_loading) && !pol) errs.port_of_loading = [`${str(b.port_of_loading)} is not a recognised seaport.`];
    if (str(b.port_of_discharge) && !pod) errs.port_of_discharge = [`${str(b.port_of_discharge)} is not a recognised seaport.`];
    if (pol && pod) {
      if (pol.code === pod.code) errs.port_of_discharge = ['Port of discharge must differ from the port of loading.'];
      else if (scope === 'domestic' && pol.country !== pod.country) errs.port_of_discharge = ['Both ports of a domestic booking must be in the same country.'];
      if (scope === 'international') {
        let oc = cc0(b.origin_country) || cc0(b.origin); let dc = cc0(b.destination_country) || cc0(b.destination);   // derive from the free-text place when the country field is missing
        const gw = (c) => Object.values(F.LANDLOCKED || {}).some((l) => l.includes(c));
        if (!dc && gw(pod.country) && !errs.port_of_discharge) errs.destination_country = [`${pod.name} is a gateway port. Send destination_country (the final destination country, e.g. a landlocked country served through it).`];
        if (!oc && gw(pol.country) && !errs.port_of_loading) errs.origin_country = [`${pol.name} is a gateway port. Send origin_country (the country the cargo starts in).`];
        // Landlocked countries are served through gateway ports (e.g. TD via Douala, CM): the port may be in a gateway country, the final country stays the landlocked one.
        const hint = (c) => (F.gatewaysFor(c).length ? ` Landlocked ${c} is served via ports in ${F.gatewaysFor(c).join(', ')}.` : '');
        if (oc && !F.portServes(pol.country, oc) && !errs.port_of_loading) errs.port_of_loading = [`${pol.name} (${pol.code}) is in ${pol.country}, not in the origin country ${oc}.${hint(oc)}`];
        if (dc && !F.portServes(pod.country, dc) && !errs.port_of_discharge) errs.port_of_discharge = [`${pod.name} (${pod.code}) is in ${pod.country}, not in the destination country ${dc}.${hint(dc)}`];
        if (oc && pol.country !== oc && F.portServes(pol.country, oc)) { d.transit_country = pol.country; d.transit_role = 'origin_gateway'; }
        if (dc && pod.country !== dc && F.portServes(pod.country, dc)) { d.transit_country = pod.country; d.transit_role = 'destination_gateway'; d.final_destination_country = dc; }
        if (dc) d.destination_country = dc; if (oc) d.origin_country = oc;
      }
    }
    Object.assign(d, { load_type: load, port_of_loading: pol ? pol.name : str(b.port_of_loading), port_of_discharge: pod ? pod.name : str(b.port_of_discharge) }); if (Number(b.volume_cbm) > 0) d.volume_cbm = Number(b.volume_cbm);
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
  if (mode === 'air' && scope === 'domestic' && str(b.origin_airport) && str(b.destination_airport) && !errs.origin_airport && !errs.destination_airport) {
    const a1 = F.airportByCode(b.origin_airport); const a2 = F.airportByCode(b.destination_airport);
    if (!a1 || a1.status !== 'Active') errs.origin_airport = [`${str(b.origin_airport).toUpperCase()} is not a valid, active airport code.`];
    if (!a2 || a2.status !== 'Active') errs.destination_airport = [`${str(b.destination_airport).toUpperCase()} is not a valid, active airport code.`];
    if (a1 && a2 && a1.country !== a2.country && !errs.destination_airport) errs.destination_airport = [`A domestic flight must stay in one country: ${a1.code} is in ${a1.country} but ${a2.code} is in ${a2.country}.`];
  }
  for (const k of ['dimensions', 'special_handling', 'delivery_requirements', 'cargo_type', 'delivery_time_window']) if (str(b[k])) d[k] = str(b[k]).slice(0, 255);
  d.packages = pk; d.category = cat;
  // currency rule: domestic = the country's own currency, international = USD / EUR / CNY (USD by default)
  let currency = null;
  if (!errs.scope) {
    const CR = require('../../support/CurrencyRule'); const air = (c) => (F.airportByCode(c) || {}).country; let oc = null; let dc = null;
    if (scope === 'international') { oc = CR.countryCode(b.origin_country) || CR.countryCode(d.origin_country) || null; dc = CR.countryCode(b.destination_country) || CR.countryCode(d.destination_country) || null; }
    else if (mode === 'air') { oc = air(b.origin_airport) || null; dc = air(b.destination_airport) || null; }
    else { const pl = F.portByInput(b.port_of_loading); const pd = F.portByInput(b.port_of_discharge); oc = pl ? pl.country : null; dc = pd ? pd.country : null; }
    try {
      const r = CR.decide({ scope: oc && dc && scope === 'international' ? undefined : scope, currency: b.currency, origin: b.origin, destination: b.destination, originCountry: oc, destinationCountry: dc });
      currency = r.currency;
      if (scope === 'international' && r.scope === 'domestic' && oc && dc) errs.scope = ['The origin and destination are in the same country: this booking is domestic, not international.'];
    } catch (e) { if (e.fieldErrors) Object.assign(errs, e.fieldErrors); else throw e; }
  }
  if (Object.keys(errs).length) throw E(errs);
  d.currency = currency;
  return { scope, mode, trade, d, pick, wt, currency };
}
// International bookings keep the exact legacy names ('Air Freight'/'Sea Freight') so the admin customs-before-delivery rule applies; trade_type holds import/export.
const serviceLabel = (v) => (v.scope === 'international' ? F.MODES[v.mode].label : `Domestic ${F.MODES[v.mode].label}`);

async function mine(req, c) {
  const b = await one('SELECT * FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id });
  if (!b) throw new ApiError(404, 'Booking not found.');
  return b;
}
const EDIT_RULE = 'A booking can be edited only while it is Pending (or Info Requested) and no quotation has been issued or accepted.';
/** Edit rule shown in the app and enforced by PUT/PATCH: status Pending / Info Requested, not yet quoted, accepted or paid. */
async function editability(b) {
  const cx = await one("SELECT id FROM booking_changes WHERE booking_id=:i AND change_type='Cancellation' AND status='Requested' AND deleted_at IS NULL", { i: b.id }).catch(() => null);
  if (cx) return { editable: false, reason: 'A cancellation request is open for this booking, so it can no longer be edited. Withdraw the request first.' };
  if (!['Pending', 'Info Requested'].includes(b.status)) return { editable: false, reason: `A booking in status ${b.status} can no longer be edited. ${EDIT_RULE}` };
  if (b.payment_status === 'Paid') return { editable: false, reason: `A paid booking can no longer be edited. ${EDIT_RULE}` };
  const qt = await one("SELECT status FROM quotations WHERE booking_id=:i AND deleted_at IS NULL AND status IN ('Approved','Accepted') ORDER BY id DESC", { i: b.id });
  if (qt) return { editable: false, reason: `A quotation (${qt.status === 'Accepted' ? 'accepted' : 'issued'}) already exists for this booking, so it can no longer be edited. ${EDIT_RULE}` };
  return { editable: true, reason: null };
}
async function bookingView(b) {
  const d = parse(b.details); const infoReq = await require('../../services/FreightAdminSync').infoRequestFields(b);
  const docs = await q("SELECT id, doc_type, original_name, size, status, created_at FROM freight_documents WHERE owner_type='booking' AND owner_id=:i AND deleted_at IS NULL ORDER BY id", { i: b.id });
  const need = d.category ? F.requiredDocs({ scope: b.scope, mode: b.mode, trade_type: b.trade_type, category: d.category }) : [];
  const have = new Set(docs.map((x) => x.doc_type));
  await require('../../services/QuoteWorkflow').expireDue();
  const quotes = await q('SELECT id, number, official_number, current_revision, amount, currency, status, valid_until, lines, terms FROM quotations WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: b.id });
  const FS = require('../../services/FreightAdminSync');
  const quote = await one('SELECT id, number, official_number, current_revision, status, amount, currency, valid_until FROM quotations WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: b.id });
  const sentQuote = !!quote && Number(quote.amount) > 0;
  const cs = FS.stageFields({ ...b, awaiting_transporter: (await FS.awaitingTransporter([b.id])).has(Number(b.id)) }, quote); const ed = await editability(b);
  return {
    customer_status: cs.customer_status, customer_status_key: cs.customer_status_key, customer_status_text: cs.customer_status_text, payment_required: cs.payment_required,
    pricing_under_review: !!quote && !sentQuote && !['Rejected', 'Cancelled'].includes(b.status), pricing_message: quote && !sentQuote && !['Rejected', 'Cancelled'].includes(b.status) ? 'Your booking request was received. Pricing is under review; your quotation will appear here once it is ready.' : null,
    quotation_id: quote ? quote.id : null, quotation_number: sentQuote ? (quote.official_number || null) : null, quotation_revision: sentQuote && Number(quote.current_revision) > 0 ? Number(quote.current_revision) : null, quotation_request_ref: quote ? quote.number : null, quotation_status: quote ? quote.status : null, quotation_status_text: quote ? FS.quoteLabel(quote.status) : null,
    quoted_amount: quote && Number(quote.amount) > 0 ? Number(quote.amount) : null, payment_status: b.payment_status || 'Unpaid', approval_status: b.approval_status || 'Not Submitted',
    editable: ed.editable, edit_rule: EDIT_RULE, edit_blocked_reason: ed.reason,
    category: d.category ? { code: d.category, label: (F.CATEGORIES[d.category] || {}).label || d.category } : null, category_label: d.category ? ((F.CATEGORIES[d.category] || {}).label || d.category) : null,
    id: b.id, number: b.number, service: b.service, scope: b.scope, mode: b.mode, trade_type: b.trade_type, origin: b.origin, destination: b.destination, pickup_date: b.pickup_date,
    cargo_description: b.cargo_description, weight_kg: b.weight_kg, status: b.status, amount: Number(b.amount || 0), currency: (quote && Number(quote.amount) > 0 && quote.currency) || b.currency || 'XAF', ...infoReq, details: { ...d, category_label: d.category ? ((F.CATEGORIES[d.category] || {}).label || d.category) : undefined }, documents: docs.map((x) => ({ ...x, label: F.DOCS[x.doc_type] || x.doc_type, type: x.doc_type })),
    required_documents: F.docList(need).map((r) => ({ ...r, uploaded: have.has(r.id) })), missing_documents: need.filter((r) => !have.has(r)),
    quotations: quotes.map((x) => { const sent = Number(x.amount) > 0; const ln = parse(x.lines) || {}; return { ...x, quotation_number: sent ? (x.official_number || null) : null, amount: Number(x.amount), lines: sent ? ln : { cargo: ln.cargo || null }, subtotal: sent && ln.subtotal !== undefined ? Number(ln.subtotal) : null, tax_total: sent && ln.tax_total !== undefined ? Number(ln.tax_total) : null, rounding: sent && ln.rounding !== undefined ? Number(ln.rounding) : null, taxes: sent && Array.isArray(ln.taxes) ? ln.taxes : [] }; }), created_at: b.created_at,
  };
}
async function insertDocs(c, owner, id, type, files) {
  const t = new Date();
  for (const f of files) await run("INSERT INTO freight_documents (customer_id, owner_type, owner_id, doc_type, file_path, original_name, mime, size, status, created_at, updated_at) VALUES (:c,:ow,:o,:ty,:p,:n,:m,:s,'Pending',:t,:t)", { c: c.id, ow: owner, o: id, ty: type, p: DC.store(`freight/${c.id}`, f), n: f.name, m: f.mime, s: f.size, t });
}
async function myCustoms(req, c) { const r = await one('SELECT * FROM customs_declarations WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!r) throw new ApiError(404, 'Customs request not found.'); return r; }
async function myShipment(req, c) { const r = await one('SELECT * FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!r) throw new ApiError(404, 'Shipment not found.'); return r; }
const CLEARANCE_TEXT = { 'Not Started': 'Customs clearance has not started yet.', 'Documents Pending': 'We are waiting for documents to start clearance.', Submitted: 'Your declaration was submitted to customs.', 'Under Review': 'Customs is reviewing your declaration.', 'Inspection Pending': 'Customs inspection is pending.', 'Inspection Completed': 'Customs inspection is complete.', 'Duty/Tax Pending': 'Duty / tax payment is pending.', 'Additional Information Required': 'More information is needed to continue clearance. Please answer the request.', Cleared: 'Customs clearance is complete.', Rejected: 'Customs clearance was rejected.', 'On Hold': 'Customs clearance is on hold.' };
// customs amounts are in the booking's currency (the accepted quote's when it has a price), never a silent XAF
async function bookingCurrency(bookingId) {
  if (!bookingId) return null;
  const qt = await one("SELECT currency FROM quotations WHERE booking_id=:b AND amount > 0 AND currency IS NOT NULL ORDER BY id DESC", { b: bookingId }).catch(() => null);
  if (qt && qt.currency) return String(qt.currency).toUpperCase();
  const b = await one('SELECT currency FROM bookings WHERE id=:b', { b: bookingId }).catch(() => null); return b && b.currency ? String(b.currency).toUpperCase() : null;
}
async function clearanceOf(declarationId) {
  const k = await one('SELECT * FROM ie_clearances WHERE declaration_id=:d', { d: declarationId }).catch(() => null); if (!k) return null;
  if (!k.currency) { const d = await one('SELECT booking_id FROM customs_declarations WHERE id=:d', { d: declarationId }); k.currency = await bookingCurrency(d && d.booking_id); }
  const info = k.status === 'Additional Information Required';
  return { ref: k.ref, status: k.status, message: CLEARANCE_TEXT[k.status] || k.status, info_required: info, info_request: info ? (k.remarks || null) : null, status_reason: ['On Hold', 'Rejected', 'Additional Information Required'].includes(k.status) ? (k.remarks || null) : null, remarks: k.remarks || null, customs_ref: k.customs_ref, inspection_status: k.inspection_status, payment_status: k.payment_status, duty: Number(k.duty) || 0, tax: Number(k.tax) || 0, currency: k.currency, cleared_on: k.cleared_on, updated_at: k.updated_at };
}
async function customsView(r) {
  const clearance = await clearanceOf(r.id);
  const mine = await q("SELECT id, doc_type, original_name, status, created_at FROM freight_documents WHERE owner_type='customs' AND owner_id=:i AND deleted_at IS NULL", { i: r.id });
  // documents the customs side issued (certificate, receipt, inspection report) are customer-visible; download with GET /customer/freight/files/:id
  const issued = clearance ? await q("SELECT id, doc_type, original_name, status, created_at FROM freight_documents WHERE owner_type='clearance' AND owner_id=(SELECT id FROM ie_clearances WHERE declaration_id=:i) AND doc_type IN ('clearance_certificate','customs_receipt','inspection_report') AND status <> 'Rejected' AND deleted_at IS NULL", { i: r.id }) : [];
  const docs = mine.map((x) => ({ ...x, source: 'customer' })).concat(issued.map((x) => ({ ...x, source: 'customs' })));
  const cur = r.currency || (clearance && clearance.currency) || await bookingCurrency(r.booking_id);
  const bkn = r.booking_id ? await one('SELECT number FROM bookings WHERE id=:i', { i: r.booking_id }) : null;
  return { id: r.id, number: r.number, booking_id: r.booking_id, booking_number: bkn ? bkn.number : null, shipment_id: r.shipment_id, kind: r.kind, goods: r.goods, hs_code: r.hs_code, border: r.border, status: clearance && clearance.status !== 'Not Started' ? clearance.status : r.status, declaration_status: r.status, clearance, info_required: !!(clearance && clearance.info_required), status_reason: clearance ? clearance.status_reason : null, charges: r.charges == null ? null : Number(r.charges), currency: cur, pending_documents: r.missing_docs ? r.missing_docs.split(',').map((x) => x.trim()).filter(Boolean) : [], notes: r.notes, completed_at: r.completed_at, documents: docs, created_at: r.created_at };
}
async function deliveryView(s) {
  const a = await one('SELECT d.status, dr.name AS driver, dr.driver_type AS driver_type, v.plate AS vehicle, t.name AS transporter FROM dispatches d LEFT JOIN drivers dr ON dr.id=d.driver_id LEFT JOIN vehicles v ON v.id=d.vehicle_id LEFT JOIN transporters t ON t.id=d.transporter_id WHERE d.shipment_id=:i ORDER BY d.id DESC LIMIT 1', { i: s.id });
  return { id: s.id, number: s.number, origin: s.origin, destination: s.destination, status: s.status, pickup_date: s.pickup_date, pickup_window: s.pickup_window, delivery_date: s.delivery_date, delivery_window: s.delivery_window, delivery_address: s.delivery_address, delivery_instructions: s.delivery_instructions, receiver_name: s.receiver_name, delivered_at: s.delivered_at, pod_available: !!s.pod_path, current_location: s.current_location, assignment: a ? { driver: a.driver, driver_type: a.driver_type || null, vehicle: a.vehicle, transporter: a.transporter } : null };
}

module.exports = {
  config: async (req, res) => { await F.loadPorts(); ok(res, { modes: F.MODES, categories: Object.entries(F.CATEGORIES).map(([id, v]) => ({ id, label: v.label, required_documents: F.docList(v.docs) })), documents: F.DOCS, containers: F.CONTAINERS, airports: F.AIRPORTS, seaports: F.SEAPORTS, required_fields: F.requiredFieldMatrix(), optional_fields: F.OPTIONAL_FIELDS, landlocked_gateways: F.LANDLOCKED }); },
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
  seaports: async (req, res) => { await F.loadPorts(); const c = str(req.query.country).toUpperCase(); const s = str(req.query.search || req.query.q).toLowerCase(); ok(res, F.SEAPORTS.filter((p) => !p.closed && (!c || p.country === c || F.gatewaysFor(c).includes(p.country)) && (!s || `${p.code} ${p.name}`.toLowerCase().includes(s)))); },
  /** GET /freight/required-fields?scope=&mode=&trade_type=&load_type= : machine-readable required/optional/conditional fields. */
  requiredFields: (req, res) => ok(res, F.formSchema({ scope: str(req.query.scope).toLowerCase(), mode: str(req.query.mode).toLowerCase(), trade_type: str(req.query.trade_type).toLowerCase(), load_type: str(req.query.load_type).toUpperCase() })),
  cargoCategories: (req, res) => ok(res, Object.entries(F.CATEGORIES).map(([id, v]) => ({ id, label: v.label, required_documents: F.docList(v.docs) }))),

  createBooking: wrap(async (req, res, c) => {
    await F.loadPorts(); const v = validateBooking(req.body || {});
    const key = crypto.createHash('sha1').update(JSON.stringify([c.id, req.body])).digest('hex');
    const dup = await one('SELECT number FROM bookings WHERE customer_id=:c AND request_key=:k AND created_at > :t AND deleted_at IS NULL', { c: c.id, k: key, t: new Date(Date.now() - 120000) });
    if (dup) throw new ApiError(409, `Duplicate submission: booking ${dup.number} was just created.`, {}, 'CONFLICT');
    const [{ n }] = await q('SELECT COUNT(*) n FROM bookings'); const number = `BKG-${String(92000 + Number(n) + 1)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`; const t = new Date();
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, cargo_description, weight_kg, pickup_address, delivery_address, scope, mode, trade_type, transport_mode, details, request_key, currency, created_at, updated_at) VALUES (:n,:c,:sv,:o,:d,:p,0,'Pending',:cd,:w,:pa,:da,:sc,:m,:tt,:tm,:dt,:k,:cur,:t,:t)",
        { transaction, replacements: { n: number, c: c.id, sv: serviceLabel(v), o: str(req.body.origin).slice(0, 80), d: str(req.body.destination).slice(0, 80), p: v.pick, cd: str(req.body.cargo_description).slice(0, 255), w: v.wt, pa: str(req.body.pickup_address) || null, da: str(req.body.delivery_address) || null, sc: v.scope, m: v.mode, tt: v.trade, tm: v.mode === 'air' ? 'Air' : 'Sea', dt: JSON.stringify(v.d), k: key, cur: v.currency, t } });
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
    const ed = await editability(b);
    if (!ed.editable) throw new ApiError(409, ed.reason, {}, 'CONFLICT');
    const cur = { ...parse(b.details), scope: b.scope, mode: b.mode, trade_type: b.trade_type, origin: b.origin, destination: b.destination, cargo_description: b.cargo_description, weight_kg: b.weight_kg, pickup_date: b.pickup_date };
    const m = { ...cur, ...req.body }; await F.loadPorts(); const v = validateBooking(m);
    await run("UPDATE bookings SET service=:sv, origin=:o, destination=:d, pickup_date=:p, cargo_description=:cd, weight_kg=:w, scope=:sc, mode=:m, trade_type=:tt, details=:dt, currency=COALESCE(currency,:cur), status='Pending', info_request=NULL, updated_at=:t WHERE id=:i",
      { i: b.id, sv: serviceLabel(v), o: str(m.origin).slice(0, 80), d: str(m.destination).slice(0, 80), p: v.pick, cd: str(m.cargo_description).slice(0, 255), w: v.wt, sc: v.scope, m: v.mode, tt: v.trade, dt: JSON.stringify(v.d), cur: v.currency, t: new Date() });
    ok(res, await bookingView(await one('SELECT * FROM bookings WHERE id=:i', { i: b.id })), 'Booking updated.');
  }),
  listBookings: wrap(async (req, res, c) => {
    const p = paging(req); const w = ['customer_id=:c', 'deleted_at IS NULL']; const r = { c: c.id };
    if (req.query.status) { w.push('status=:s'); r.s = str(req.query.status); }
    if (req.query.search) { w.push('(number LIKE :q OR origin LIKE :q OR destination LIKE :q)'); r.q = `%${str(req.query.search)}%`; }
    if (req.query.from) { w.push('created_at >= :f'); r.f = str(req.query.from); }
    if (req.query.to) { w.push('created_at <= :to'); r.to = `${str(req.query.to)} 23:59:59`; }
    const [{ n }] = await q(`SELECT COUNT(*) n FROM bookings WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT id, number, service, scope, mode, trade_type, origin, destination, pickup_date, status, payment_status, amount, currency, created_at FROM bookings WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT ${p.per} OFFSET ${p.off}`, r);
    const FS = require('../../services/FreightAdminSync');
    const items = [];
    const waiting = await FS.awaitingTransporter(rows.map((x) => x.id));
    for (const x of rows) {
      const cs = FS.stageFields({ ...x, awaiting_transporter: waiting.has(Number(x.id)) }, await one('SELECT id, number, status, amount FROM quotations WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: x.id }));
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
    await run("UPDATE booking_reviews SET status='Resolved', resolved_at=:t WHERE booking_id=:i AND kind='info_request' AND status='Open'", { t: new Date(), i: b.id }).catch(() => {});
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
  /** POST /customer/customs/:id/info-response {message}: answer the clearance's "Additional Information Required" (upload files first via /customer/customs/:id/documents); clearance goes back to Under Review. */
  customsInfoResponse: wrap(async (req, res, c) => {
    const cu = await myCustoms(req, c); const k = await one('SELECT * FROM ie_clearances WHERE declaration_id=:d', { d: cu.id });
    if (!k || k.status !== 'Additional Information Required') throw new ApiError(409, 'No additional information is being requested for this customs request.', {}, 'CONFLICT');
    const msg = str(req.body.message); if (!msg) throw E({ message: ['Enter your answer to the information request.'] });
    const t = new Date();
    await run("UPDATE ie_clearances SET status='Under Review', updated_at=:t WHERE id=:i", { t, i: k.id });
    await run("INSERT INTO ie_clearance_events (clearance_id, event, from_status, to_status, note, created_at, updated_at) VALUES (:i,'info_response',:f,'Under Review',:n,:t,:t)", { i: k.id, f: k.status, n: msg.slice(0, 500), t });
    ok(res, await customsView(cu), 'Thanks. Your answer was sent and clearance is back under review.');
  }),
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
    let pt = null; try { pt = GP.parse(b.delivery_lat, b.delivery_lng, { lat: 'delivery_lat', lng: 'delivery_lng' }); } catch (e) { Object.assign(errs, e.errors || {}); }
    if (Object.keys(errs).length) throw E(errs);
    if (pt && s.booking_id) await GP.saveBookingPoint(s.booking_id, 'Delivery', { ...pt, source: 'device' });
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
    const rows = await q('SELECT id, number, amount, paid, due_on, booking_id FROM invoices WHERE customer_id=:c AND deleted_at IS NULL AND amount > paid ORDER BY id DESC', { c: c.id });
    const waiting = await require('../../services/FreightAdminSync').awaitingTransporter(rows.map((r) => r.booking_id));
    const due = rows.filter((r) => !waiting.has(Number(r.booking_id)));
    ok(res, { total: due.reduce((a, r) => a + Number(r.amount) - Number(r.paid), 0), items: due.map((r) => ({ ...r, amount: Number(r.amount), paid: Number(r.paid), balance: Number(r.amount) - Number(r.paid) })) });
  }),
  portalDashboard: wrap(async (req, res, c) => {
    const w = ['customer_id=:c', 'deleted_at IS NULL']; const r = { c: c.id };
    if (req.query.from) { w.push('created_at >= :f'); r.f = str(req.query.from); }
    if (req.query.to) { w.push('created_at <= :t'); r.t = `${str(req.query.to)} 23:59:59`; }
    const where = w.join(' AND ');
    const cnt = async (t, extra = '') => Number((await one(`SELECT COUNT(*) n FROM ${t} WHERE ${where} ${extra}`, r)).n);
    const lim = 'ORDER BY id DESC LIMIT 5';
    // pending payments = only money that can actually be paid now, per currency: (a) unpaid invoice balances, (b) unpaid bookings with an ACCEPTED quote and no invoice yet (Waiting For Payment).
    // Submitted / Under Review / Pending Approval / Additional Information Required bookings and zero amounts are excluded.
    const unpaidByCur = {};
    // nothing is payable until the chosen transporter confirms
    const held = [...await require('../../services/FreightAdminSync').awaitingTransporter((await q('SELECT id FROM bookings WHERE customer_id=:c', { c: c.id })).map((x) => x.id))];
    const notHeld = (col) => (held.length ? ` AND (${col} IS NULL OR ${col} NOT IN (${held.join(',')}))` : '');
    for (const x of await q("SELECT UPPER(COALESCE(NULLIF(currency,''),'XAF')) cur, SUM(amount-paid) s FROM invoices WHERE customer_id=:c AND deleted_at IS NULL AND amount>paid" + notHeld('booking_id') + " GROUP BY 1", { c: c.id })) if (Number(x.s) > 0) unpaidByCur[x.cur] = Number(x.s);
    for (const x of await q(`SELECT UPPER(COALESCE(NULLIF(t.currency,''),NULLIF(b.currency,''),'XAF')) cur, SUM(t.amount) s FROM quotations t JOIN bookings b ON b.id=t.booking_id WHERE b.customer_id=:c AND b.deleted_at IS NULL AND t.deleted_at IS NULL AND t.status='Accepted' AND t.amount>0 AND COALESCE(b.payment_status,'Unpaid')='Unpaid' AND b.status NOT IN ('Cancelled','Rejected','Draft') AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.booking_id=b.id AND i.deleted_at IS NULL)${notHeld('b.id')} GROUP BY 1`, { c: c.id }).catch(() => [])) if (Number(x.s) > 0) unpaidByCur[x.cur] = (unpaidByCur[x.cur] || 0) + Number(x.s);
    const out = (await one(`SELECT COALESCE(SUM(amount-paid),0) o FROM invoices WHERE customer_id=:c AND deleted_at IS NULL AND amount>paid${notHeld('booking_id')}`, { c: c.id })).o;
    const PENDING_B = ['Submitted', 'Pending', 'Under Review', 'Pending Approval', 'Additional Information Required', 'Info Requested'];
    const CONFIRMED_B = ['Approved', 'Confirmed', 'Shipment Created'];
    const CANCELLED_B = ['Cancelled', 'Rejected'];
    ok(res, {
      cards: {
        total_bookings: await cnt('bookings'),
        // pending = awaiting an admin decision; confirmed = accepted/in fulfilment; cancelled = Cancelled/Rejected; other = anything else (Draft, Completed...) so the cards always add up
        pending_bookings: await cnt('bookings', `AND status IN (${PENDING_B.map((s) => `'${s}'`).join(',')})`),
        confirmed_bookings: await cnt('bookings', `AND status IN (${CONFIRMED_B.map((s) => `'${s}'`).join(',')})`),
        cancelled_bookings: await cnt('bookings', `AND status IN (${CANCELLED_B.map((s) => `'${s}'`).join(',')})`),
        other_bookings: await cnt('bookings', `AND status NOT IN (${[...PENDING_B, ...CONFIRMED_B, ...CANCELLED_B].map((s) => `'${s}'`).join(',')})`),
        pending_payments_by_currency: unpaidByCur,
        active_shipments: await cnt('shipments', "AND status NOT IN ('Delivered','Cancelled')"), in_transit: await cnt('shipments', `AND status IN (${require('../../support/ShipmentStages').sqlList(require('../../support/ShipmentStages').IN_TRANSIT)})`), delivered: await cnt('shipments', "AND status='Delivered'"),
        cancelled: (await cnt('shipments', "AND status='Cancelled'")) + (await cnt('bookings', "AND status='Cancelled'")), pending_payments: Number(out), // legacy single figure (unpaid invoices); use pending_payments_by_currency
      },
      recent_bookings: await q(`SELECT id, number, service, origin, destination, status, created_at FROM bookings WHERE ${where} ${lim}`, r),
      recent_shipments: (await q(`SELECT id, number, origin, destination, status, current_location, eta FROM shipments WHERE ${where} ${lim}`, r)).map((x) => {
        const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(String(x.current_location || ''));   // raw "lat, lng" -> separate fields, never shown as the place name
        return { ...x, status_key: require('../../support/ShipmentStages').key(x.status), current_location: m ? null : x.current_location, last_known_lat: m ? Number(m[1]) : null, last_known_lng: m ? Number(m[2]) : null };
      }),
      // upcoming = confirmed booking whose shipment has NOT been picked up yet (no shipment yet, or still Created / Confirmed / Pending / Pending Pickup).
      // pickup_type: "scheduled" once a pickup date is set on the shipment or a driver/transporter is dispatched; otherwise the date is only the customer's "preferred" one.
      ...(String(req.query.debug || '') === '1' ? { upcoming_pickups_debug: await (async () => {
        // every Approved / Confirmed / Shipment Created booking with "included" or the exact reason it is left out of upcoming_pickups
        const PRE = ['Draft', 'Created', 'Confirmed', 'Pending', 'Pending Pickup']; const td = String(today()).slice(0, 10);
        const bs = await q(`SELECT id, number, status, pickup_date FROM bookings WHERE customer_id=:c AND deleted_at IS NULL AND status IN (${CONFIRMED_B.map((x) => `'${x}'`).join(',')}) ORDER BY id`, { c: c.id });
        const out = [];
        for (const b of bs) {
          const sh = await q('SELECT s.id, s.number, s.status, s.pickup_date, (SELECT COUNT(*) FROM dispatches d WHERE d.shipment_id = s.id) dispatches FROM shipments s WHERE s.booking_id=:b AND s.deleted_at IS NULL', { b: b.id });
          const moved = sh.find((x) => !PRE.concat('Cancelled').includes(x.status)); const first = sh[0];
          const date = String((first && first.pickup_date) || b.pickup_date || '').slice(0, 10);
          let reason = 'included';
          if (moved) reason = `excluded: shipment ${moved.number} already ${moved.status} (picked up or beyond)`;
          else if (sh.length && !sh.some((x) => PRE.includes(x.status))) reason = 'excluded: only cancelled shipments';
          else if (!date) reason = 'excluded: no pickup date';
          else if (date < td) reason = `excluded: pickup date ${date} is in the past`;
          out.push({ booking: b.number, booking_status: b.status, booking_pickup_date: b.pickup_date, shipments: sh.map((x) => ({ number: x.number, status: x.status, pickup_date: x.pickup_date, dispatches: Number(x.dispatches) })), result: reason });
        }
        return out;
      })() } : {}),
      upcoming_pickups: (await q(`SELECT b.number, b.origin, b.status, COALESCE(s.pickup_date, b.pickup_date) pickup_date,
          CASE WHEN s.pickup_date IS NOT NULL OR EXISTS (SELECT 1 FROM dispatches d WHERE d.shipment_id = s.id) THEN 'scheduled' ELSE 'preferred' END pickup_type
        FROM bookings b LEFT JOIN shipments s ON s.booking_id = b.id AND s.deleted_at IS NULL
        WHERE b.customer_id=:c AND b.deleted_at IS NULL AND b.status IN (${CONFIRMED_B.map((x) => `'${x}'`).join(',')})
          AND COALESCE(s.pickup_date, b.pickup_date) >= :d
          AND (s.id IS NULL OR s.status IN ('Draft','Created','Confirmed','Pending','Pending Pickup'))
          AND NOT EXISTS (SELECT 1 FROM shipments s2 WHERE s2.booking_id = b.id AND s2.deleted_at IS NULL AND s2.status NOT IN ('Draft','Created','Confirmed','Pending','Pending Pickup','Cancelled'))
        ORDER BY COALESCE(s.pickup_date, b.pickup_date), b.number LIMIT 5`, { c: c.id, d: today() })).map((x) => ({ number: x.number, origin: x.origin, pickup_date: x.pickup_date, booking_status: x.status, pickup_type: x.pickup_type })),
      notifications: await q('SELECT id, title, body, created_at, read_at FROM notifications WHERE customer_id=:c ORDER BY id DESC LIMIT 5', { c: c.id }),
      payments: await q('SELECT id, number, amount, paid FROM invoices WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC LIMIT 5', { c: c.id }),
    });
  }),
};
module.exports.notify = notify;
