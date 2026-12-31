'use strict';
/** Customer app API (/api/v1/customer/*, /api/v1/shipments/*): every query is scoped to the authenticated user's customer record. */
const { sequelize } = require('../../models');
const { ApiError, ok } = require('../../utils/apiResponse');
const FSY = require('../../services/FreightAdminSync');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const one = async (sql, r) => (await q(sql, r))[0];
const num = (v) => Number(v || 0);
const page = (req) => { const per = Math.min(100, Math.max(1, parseInt(req.query.per_page || req.query.limit, 10) || 20)); const pg = Math.max(1, parseInt(req.query.page, 10) || 1); return { per, pg, off: (pg - 1) * per }; };
const meta = (total, { per, pg }) => ({ page: pg, per_page: per, total, last_page: Math.max(1, Math.ceil(total / per)) });
const idParam = (req) => { const id = parseInt(req.params.id, 10); if (!id) throw new ApiError(404, 'Record not found.'); return id; };
const SERVICE_NAMES = { domestic_road_freight_ftl: 'Domestic Road Freight (FTL)', domestic_road_freight_ltl: 'Domestic Road Freight (LTL)', parcel_express: 'Parcel & Express', express_courier: 'Express Courier' };
const serviceName = (svc, fallback) => (svc ? (SERVICE_NAMES[svc.id] || svc.name) : fallback) || null;
const money = (r) => ({ ...r, amount: r.amount === undefined ? undefined : num(r.amount), paid: r.paid === undefined ? undefined : num(r.paid), value: r.value === undefined ? undefined : num(r.value) });

/** The customer row for this user; created on first use for customer-type accounts. */
async function customerOf(user) {
  if (!['individual', 'company'].includes(user.account_type) && !['individual', 'company'].includes(user.role)) throw new ApiError(403, 'This endpoint is for customer accounts only.', {}, 'FORBIDDEN');
  let c = await one('SELECT * FROM customers WHERE user_id=:u AND deleted_at IS NULL', { u: user.id });
  if (!c && user.phone && user.phone_verified_at) {   // link the one unlinked record with this verified number instead of creating a second
    const PN = require('../../services/PhoneNumbers'); const e164 = PN.toE164(user.phone, user.country);
    const m = e164 ? await PN.match('customers', e164, 'deleted_at IS NULL') : { sure: [] };
    if (m.sure.length === 1 && !m.sure[0].user_id && m.sure[0].customer_type !== 'Corporate') {
      await sequelize.query('UPDATE customers SET user_id=:u, updated_at=:t WHERE id=:i AND user_id IS NULL', { replacements: { u: user.id, t: new Date(), i: m.sure[0].id } });
      c = await one('SELECT * FROM customers WHERE user_id=:u AND deleted_at IS NULL', { u: user.id });
    }
  }
  if (!c) {
    const n = new Date();
    await sequelize.query('INSERT INTO customers (code, name, phone, kyc_status, status, user_id, created_at, updated_at) VALUES (:c,:n,:p,:k,:s,:u,:t,:t)',
      { replacements: { c: `CA-${String(user.id).padStart(5, '0')}`, n: user.name, p: require('../../services/PhoneNumbers').store(user.phone, user.country) || null, k: 'Pending', s: 'Active', u: user.id, t: n } });
    c = await one('SELECT * FROM customers WHERE user_id=:u', { u: user.id });
  }
  return c;
}
const wrap = (fn) => async (req, res) => fn(req, res, await customerOf(req.apiUser));

const iconFor = (kind, svcId, x) => (kind === 'warehousing' ? 'warehouse' : kind === 'parcel' ? 'package' : (svcId === 'air_freight' || /air/i.test(String((x && x.mode) || '')) || /^air/i.test(String((x && x.service) || ''))) ? 'plane' : (svcId === 'sea_freight' || /sea/i.test(String((x && x.mode) || '')) || /^sea/i.test(String((x && x.service) || ''))) ? 'ship' : 'truck');
async function timelineBase(s) {
  if (!s) throw new ApiError(404, 'Shipment not found.');
  const events = await q("SELECT from_status, to_status, note, created_at FROM status_histories WHERE subject_type LIKE '%Shipment' AND subject_id=:i ORDER BY created_at, id", { i: s.id });
  const cu = await one('SELECT number, status FROM customs_declarations WHERE shipment_id=:i AND deleted_at IS NULL ORDER BY id DESC LIMIT 1', { i: s.id });
  const bk = s.booking_id ? await one('SELECT number, service FROM bookings WHERE id=:i', { i: s.booking_id }) : null;
  return { number: s.number, booking_number: bk && bk.number, service: (bk && bk.service) || s.service, origin: s.origin, destination: s.destination, status: s.status, eta: s.eta, current_location: s.current_location || null, milestone: s.milestone || null, container_no: s.container_no || null, customs_status: cu ? cu.status : null, delivery_status: s.status === 'Delivered' ? 'Delivered' : (s.delivery_date ? `Scheduled for ${s.delivery_date}` : 'Not scheduled'), delivered_at: require('../../utils/time').utcIso(s.delivered_at) || s.delivered_at, events: events.map((e) => ({ ...e, created_at: require('../../utils/time').utcIso(e.created_at) || e.created_at })) };
}

const FRESH_DEFAULT = 120;   // default for the admin setting (Shipments > tracking settings): a driver location newer than this is "live", older is "stale"
/** Tracking view + the driver's last known position with its freshness ("live" within 120 s of the device timestamp, else "stale"; null when no location was ever sent). */
/** Customer-facing checkpoint events from the trip records: generic names only (never transporter depot names). */
async function checkpointEvents(s) {
  const rows = await q("SELECT event_type, occurred_at FROM shipment_tracking_events WHERE shipment_id = :i AND event_type IN ('Picked Up','In Transit','Delivered') ORDER BY occurred_at, id", { i: s.id }).catch(() => []);
  const seen = new Set(); const ev = [];
  for (const r of rows) {
    if (seen.has(r.event_type)) continue; seen.add(r.event_type);
    const name = r.event_type === 'Picked Up' ? `Picked up in ${s.origin}` : r.event_type === 'In Transit' ? `Left ${s.origin}` : `Delivered in ${s.destination}`;
    ev.push({ stages: r.event_type === 'Picked Up' ? ['picked_up', 'loaded'] : r.event_type === 'In Transit' ? ['in_transit'] : ['delivered'], from_status: null, to_status: name, note: null, created_at: r.event_type === 'Delivered' && s.delivered_at ? s.delivered_at : r.occurred_at, type: 'checkpoint' });
  }
  const dsp = await one('SELECT id FROM dispatches WHERE shipment_id = :i ORDER BY id DESC LIMIT 1', { i: s.id }).catch(() => null);
  if (dsp) {   // the driver's delivery steps, as generic customer milestones
    const L = { delivery_arrival: 'Arrived at delivery', unloading: 'Unloading', pod: 'Delivered' };
    for (const r of await q("SELECT kind, CASE WHEN kind = 'unloading' THEN MAX(created_at) ELSE MIN(created_at) END at FROM driver_records WHERE dispatch_id = :d AND kind IN ('delivery_arrival','unloading','pod') GROUP BY kind", { d: dsp.id }).catch(() => [])) {
      if (r.kind === 'pod' && seen.has('Delivered')) continue; ev.push({ stages: [{ delivery_arrival: 'at_delivery', unloading: 'unloading', pod: 'delivered' }[r.kind]], from_status: null, to_status: L[r.kind], note: null, created_at: r.kind === 'pod' && s.delivered_at ? s.delivered_at : r.at, type: 'checkpoint' });
    }
  }
  if (dsp) for (const r of await q("SELECT occurred_at FROM geofence_events e JOIN partner_depots d ON d.id = e.depot_id WHERE e.dispatch_id = :d AND e.event = 'enter' AND d.type IN ('border','hub') ORDER BY e.id", { d: dsp.id }).catch(() => [])) ev.push({ from_status: null, to_status: 'Passed a route checkpoint', note: null, created_at: r.occurred_at, type: 'checkpoint' });
  return ev;
}
/** Receiver of a shipment: what the shipment holds, else what the driver recorded, else the booking's delivery contact. */
async function receiverOf(s) {
  const o = { name: s.receiver_name || null, phone: s.receiver_phone || null, company: null };
  try {
    const rec = await one("SELECT r.data FROM driver_records r JOIN dispatches d ON d.id = r.dispatch_id WHERE d.shipment_id = :s AND r.kind = 'receiver' ORDER BY r.id DESC LIMIT 1", { s: s.id });
    if (rec) { const d = typeof rec.data === 'string' ? JSON.parse(rec.data) : (rec.data || {}); o.name = o.name || d.name || null; o.phone = o.phone || d.phone || null; o.company = d.company || null; }
    if ((!o.name || !o.phone) && s.booking_id) { const a = await one("SELECT name, company, phone FROM booking_addresses WHERE booking_id = :b AND type = 'Delivery' LIMIT 1", { b: s.booking_id }); if (a) { o.name = o.name || a.name || a.company || null; o.phone = o.phone || a.phone || null; o.company = o.company || a.company || null; } }
  } catch (e) { /* keep what we have */ }
  return o;
}
/** What the driver recorded at delivery, for the customer's proof of delivery: receiver, OTP check, signature and photos (signed links, valid 1 hour). */
async function podProof(req, number) {
  const out = { receiver_name: null, receiver_phone: null, receiver_company: null, otp_verified: false, signature_url: null, photos: [], delivered_at: null };
  try {
    const dsp = await one('SELECT d.id FROM dispatches d JOIN shipments s ON s.id = d.shipment_id WHERE s.number = :n ORDER BY d.id DESC LIMIT 1', { n: number }); if (!dsp) return out;
    const recs = await q("SELECT kind, status, data, created_at FROM driver_records WHERE dispatch_id = :d AND kind IN ('receiver','delivery_otp','signature','delivery_photo','pod') ORDER BY id", { d: dsp.id });
    const D = (r) => { try { return typeof r.data === 'string' ? JSON.parse(r.data) : (r.data || {}); } catch (e) { return {}; } };
    const link = (f) => (f && f.path ? require('./DriverAppController').link(req, f.path, 3600).url : null);
    for (const r of recs) {
      const d = D(r);
      if (r.kind === 'receiver') { out.receiver_name = d.name || out.receiver_name; out.receiver_phone = d.phone || out.receiver_phone; out.receiver_company = d.company || out.receiver_company; }
      else if (r.kind === 'delivery_otp' && r.status === 'verified') out.otp_verified = true;
      else if (r.kind === 'signature') out.signature_url = link((d.files || [])[0]) || out.signature_url;
      else if (r.kind === 'delivery_photo') for (const f of d.files || []) { const u = link(f); if (u) out.photos.push(u); }
      else if (r.kind === 'pod') out.delivered_at = d.submitted_at || r.created_at;
    }
  } catch (e) { /* proof is best effort */ }
  return out;
}
/** When the driver has reported a delay, the shipment list and detail show that ETA too (same value as tracking and the Driver / Transporter apps). */
async function reportedEta(s) {
  const te = await require('../../services/TripEta').forShipment(s);
  return te && te.basis === 'delay_update' && !te.delivered ? { eta: te.eta_at } : {};
}

async function timeline(s) {
  const out = await timelineBase(s);
  if (Array.isArray(out.events)) out.events.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));   /* oldest first, whatever order the rows were written in */
  try { const SK = require('../../support/ShipmentStages'); const have = new Set((out.events || []).map((e) => SK.key(e.to_status)));   // one entry per stage change: a checkpoint only fills a stage the history does not have
    out.events = (out.events || []).filter((e, i, a) => SK.key(e.to_status) !== 'delivered' || a.findIndex((x) => SK.key(x.to_status) === 'delivered') === i);
    const cps = (await checkpointEvents(s)).filter((c) => !(c.stages || []).some((k) => have.has(k))).map(({ stages, ...c }) => c); if (cps.length) out.events = [...(out.events || []), ...cps].sort((a, b) => new Date(a.created_at) - new Date(b.created_at)); } catch (e) { /* checkpoints are optional */ }
  try { const bt = await require('../../services/CrossBorderApp').borderTimeline(s.id); if (bt.length) out.events = [...(out.events || []), ...bt].sort((a, b) => new Date(a.created_at) - new Date(b.created_at)); } catch (e) { /* border milestones exist on cross-border shipments only */ }
  if (Array.isArray(out.events)) { const SK = require('../../support/ShipmentStages'); out.events = out.events.map((e) => ({ ...e, status_key: e.status_key || SK.key(e.to_status) })); }   // the app matches status_key (and code for border milestones), never label text
  let last = null; const FRESH_SECONDS = await require('../../services/ShipmentOps').liveSeconds().catch(() => FRESH_DEFAULT);
  try {
    const dsp = await one('SELECT id, driver_id, status FROM dispatches WHERE shipment_id=:i ORDER BY id DESC LIMIT 1', { i: s.id });   // pings tagged to this dispatch, else (while it is active) the assigned driver's latest ping: the same fix the transporter fleet map shows
    const live = dsp && !['Completed', 'Cancelled'].includes(dsp.status) && dsp.driver_id;
    const r = dsp && await one("SELECT data, created_at FROM driver_records WHERE kind='location' AND (dispatch_id=:d" + (live ? ' OR driver_id=:dr' : '') + ') ORDER BY id DESC LIMIT 1', { d: dsp.id, dr: dsp.driver_id || 0 });
    if (r) {
      let d = {}; try { d = typeof r.data === 'string' ? JSON.parse(r.data) : (r.data || {}); } catch (e) { d = {}; }
      const raw = d.recorded_at || d.timestamp || d.device_time || d.captured_at; const dev = raw ? new Date(raw) : null;
      const at = dev && !Number.isNaN(dev.getTime()) && dev.getTime() <= Date.now() + 60000 ? dev : new Date(r.created_at);
      last = { lat: Number(d.lat), lng: Number(d.lng), accuracy: d.accuracy != null ? Number(d.accuracy) : null, speed: d.speed != null ? Number(d.speed) : null, updated_at: at.toISOString(), age_seconds: Math.max(0, Math.round((Date.now() - at.getTime()) / 1000)), set_by_admin: !!d.admin_set, position_source: d.admin_set ? 'admin' : 'gps', ...(d.admin_set ? { label: d.label || null, note: 'Position set by Admin (not live GPS).' } : {}) };
    }
  } catch (e) { last = null; }
  if (last && last.position_source === 'gps' && Number.isFinite(last.lat) && Number.isFinite(last.lng)) { out.current_location = `${last.lat.toFixed(5)}, ${last.lng.toFixed(5)}`; out.last_position_source = 'gps'; }   /* live GPS is newer than any position Admin set by hand */
  const GP = require('../../services/GeoPoints');
  const pts = await GP.bookingPoints(s.booking_id).catch(() => ({ pickup_point: null, delivery_point: null }));
  // a booking without a stored point (older / international): estimate it from the city or port name and keep it, so the map and the distance always have an end point
  for (const [key, side, type, place] of [['delivery_point', 'delivery', 'Delivery', s.destination], ['pickup_point', 'pickup', 'Pickup', s.origin]]) {
    if (pts[key] || !s.booking_id) continue; const cp = GP.cityPoint(place) || GP.portPoint(place); if (!cp) continue;
    const pt = { lat: cp[0], lng: cp[1], source: 'city' }; pts[key] = GP.view(pt.lat, pt.lng, pt.source); await GP.saveBookingPoint(s.booking_id, type, pt).catch(() => {});
  }
  // computed from the LATEST driver position on every call, never stored: straight line x 1.3 (an estimate, not a routing-engine distance)
  const te = await require('../../services/TripEta').forShipment(s); const route_eta = te && te.live_eta_at ? { distance_km: te.distance_km, minutes: te.live_minutes, arrival_at: te.live_eta_at, basis: te.position_source } : null;   /* the one ETA every app shows */
  const TC = require('../../services/TripControl'); const stg = await TC.summary(s.booking_id); const steps = await TC.customerSteps(s);   // the trip's one stage + milestone steps (code, label, location, at, state)
  let delivery_otp = null; try { const dsp2 = await one('SELECT id FROM dispatches WHERE shipment_id=:i ORDER BY id DESC LIMIT 1', { i: s.id }); delivery_otp = dsp2 ? await require('../../services/DeliveryOtp').describe(dsp2.id) : null; if (delivery_otp) delete delivery_otp.test_hint; } catch (e) { /* optional */ }
  return { ...out, delivery_otp, ...(stg || {}), ...(steps ? { steps, milestones: steps } : {}), ...pts, route_eta, eta: te && te.eta_at ? te.eta_at : out.eta, scheduled_eta: te ? te.scheduled_eta : null, remaining_minutes: te ? te.remaining_minutes : null, eta_at: te && te.eta_at ? te.eta_at : (out.eta || null), eta_basis: te ? te.basis : 'schedule', distance_km: route_eta ? route_eta.distance_km : null, driver_location: last, tracking_freshness: last ? (last.age_seconds <= FRESH_SECONDS ? 'live' : 'stale') : null, location_updated_at: last ? last.updated_at : null, freshness_seconds: FRESH_SECONDS };
}

module.exports = {
  profile: wrap(async (req, res, c) => {
    const cp = await one('SELECT alt_phone, alt_phone_verified FROM customer_profiles WHERE customer_id=:c', { c: c.id }).catch(() => null);
    const ph = await one("SELECT data FROM customer_records WHERE customer_id=:c AND kind='profile_photo' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1", { c: c.id }).catch(() => null);
    const pr = await one("SELECT data FROM customer_records WHERE customer_id=:c AND kind='profile_personal' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1", { c: c.id }).catch(() => null);
    let pd = {}; try { pd = (pr && (typeof pr.data === 'string' ? JSON.parse(pr.data) : pr.data)) || {}; } catch (e) { /* ignore */ }
    let photo = null; try { const d = ph && (typeof ph.data === 'string' ? JSON.parse(ph.data) : ph.data); photo = (d && (d.photo_url || d.url)) || null; } catch (e) { /* ignore */ }
    ok(res, { id: c.id, code: c.code, name: c.name, phone: c.phone, city: c.city, country_code: require('../../support/CurrencyRule').userCountry(req.apiUser), kyc_status: c.kyc_status, status: c.status, email: /@phone\.ashia\.local$/.test(req.apiUser.email || '') ? null : req.apiUser.email, locale: req.apiUser.locale, photo_url: photo, id_number: pd.id_number || null, national_id: pd.id_number || null, alt_phone: (cp && cp.alt_phone) || null, alt_phone_verified: !!(cp && cp.alt_phone_verified) });
  }),

  updateProfile: wrap(async (req, res, c) => {
    const b = req.body || {}; const errs = {}; const set = {};
    if (b.name !== undefined) { const v = String(b.name).trim(); if (v.length < 2) errs.name = ['The name must be at least 2 characters.']; else set.name = v; }
    if (b.city !== undefined) set.city = String(b.city).trim().slice(0, 80) || null;
    if (b.phone !== undefined) { const v = String(b.phone).replace(/[^\d+]/g, ''); if (!/^\+?\d{8,15}$/.test(v)) errs.phone = ['A valid phone number is required.']; else set.phone = require('../../services/PhoneNumbers').store(v, c.country); }
    let nid; if (b.national_id !== undefined || b.id_number !== undefined) nid = String(b.national_id !== undefined ? b.national_id : b.id_number).trim().slice(0, 60) || null;
    const rawAlt = b.alt_phone !== undefined ? b.alt_phone : b.alternate_phone; let alt;
    if (rawAlt !== undefined) {
      const raw = rawAlt === null ? '' : String(rawAlt).trim(); const v = raw.replace(/[\s\-().]/g, '');
      if (v !== '' && !/^\+?\d{8,15}$/.test(v)) errs.alt_phone = ['A valid phone number is required.']; else alt = v || null;
    }
    if (Object.keys(errs).length) throw new ApiError(422, 'The given data was invalid.', errs);
    if (!Object.keys(set).length && alt === undefined && nid === undefined) throw new ApiError(422, 'The given data was invalid.', { profile: ['Nothing to update.'] });
    const t = new Date();
    if (Object.keys(set).length) await sequelize.query(`UPDATE customers SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:t WHERE id=:id`, { replacements: { ...set, t, id: c.id } });
    if (alt !== undefined) {
      let cp = await one('SELECT alt_phone, alt_phone_verified FROM customer_profiles WHERE customer_id=:c', { c: c.id });
      if (!cp) await sequelize.query('INSERT INTO customer_profiles (customer_id, created_at, updated_at) VALUES (:c,:t,:t)', { replacements: { c: c.id, t } });
      const same = cp && alt && alt === cp.alt_phone;
      await sequelize.query('UPDATE customer_profiles SET alt_phone=:a, alt_phone_verified=:v, updated_at=:t WHERE customer_id=:c', { replacements: { a: alt, v: same ? cp.alt_phone_verified : false, t, c: c.id } });
    }
    if (nid !== undefined) {
      const pr = await one("SELECT id, data FROM customer_records WHERE customer_id=:c AND kind='profile_personal' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1", { c: c.id });
      let d = {}; try { d = (pr && (typeof pr.data === 'string' ? JSON.parse(pr.data) : pr.data)) || {}; } catch (e) { /* ignore */ }
      d.id_number = nid;
      if (pr) await sequelize.query('UPDATE customer_records SET data=:d, updated_at=:t WHERE id=:i', { replacements: { d: JSON.stringify(d), t, i: pr.id } });
      else await sequelize.query("INSERT INTO customer_records (customer_id, kind, data, created_at, updated_at) VALUES (:c,'profile_personal',:d,:t,:t)", { replacements: { c: c.id, d: JSON.stringify(d), t } });
    }
    const cp2 = await one('SELECT alt_phone, alt_phone_verified FROM customer_profiles WHERE customer_id=:c', { c: c.id });
    ok(res, { ...(await one('SELECT id, code, name, phone, city, kyc_status, status FROM customers WHERE id=:id', { id: c.id })), alt_phone: (cp2 && cp2.alt_phone) || null, alt_phone_verified: !!(cp2 && cp2.alt_phone_verified), ...(nid !== undefined ? { id_number: nid, national_id: nid } : {}) }, 'Profile updated.');
  }),

  /** PUT/POST/PATCH /customer/verification/submit — each submit replaces the previous one (note is overwritten, empty clears it). */
  submitVerification: wrap(async (req, res, c) => {
    const b = req.body || {}; const note = b.note == null ? null : String(b.note).trim().slice(0, 1000) || null;
    const data = { note, ...(b.document_ids !== undefined ? { document_ids: b.document_ids } : {}) }; const t = new Date();
    const prev = await one("SELECT id FROM customer_records WHERE customer_id=:c AND kind='verification_submission' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1", { c: c.id });
    if (prev) await sequelize.query("UPDATE customer_records SET data=:d, status='Pending', created_at=:t, updated_at=:t WHERE id=:i", { replacements: { d: JSON.stringify(data), t, i: prev.id } });
    else await sequelize.query("INSERT INTO customer_records (customer_id, kind, status, data, created_at, updated_at) VALUES (:c,'verification_submission','Pending',:d,:t,:t)", { replacements: { c: c.id, d: JSON.stringify(data), t } });
    if (c.kyc_status === 'Rejected') await sequelize.query("UPDATE customers SET kyc_status='Pending', updated_at=:t WHERE id=:i", { replacements: { t, i: c.id } });
    const r = await one("SELECT id, ref, status, created_at FROM customer_records WHERE customer_id=:c AND kind='verification_submission' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1", { c: c.id });
    ok(res, { ...r, note, kyc_status: c.kyc_status === 'Rejected' ? 'Pending' : c.kyc_status }, 'Verification submitted.');
  }),

  getVerification: wrap(async (req, res, c) => {
    const r = await one("SELECT id, ref, status, data, created_at FROM customer_records WHERE customer_id=:c AND kind='verification_submission' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1", { c: c.id });
    if (!r) return ok(res, { id: null, status: null, note: null, kyc_status: c.kyc_status, submitted: false });
    let d = {}; try { d = typeof r.data === 'string' ? JSON.parse(r.data) : (r.data || {}); } catch (e) { /* ignore */ }
    ok(res, { id: r.id, ref: r.ref, status: r.status || c.kyc_status || 'Pending', note: d.note || null, kyc_status: c.kyc_status, submitted: true, created_at: r.created_at });
  }),

  contact: wrap(async (req, res, c) => {
    const cp = await one('SELECT alt_phone, alt_phone_verified FROM customer_profiles WHERE customer_id=:c', { c: c.id });
    ok(res, { email: req.apiUser.email, email_verified: !!req.apiUser.email_verified_at, phone: c.phone, alt_phone: (cp && cp.alt_phone) || null, alt_phone_verified: !!(cp && cp.alt_phone_verified) });
  }),

  dashboard: wrap(async (req, res, c) => {
    const r = { c: c.id };
    // active / in-transit use the same definitions as /customer/portal-dashboard (active = not Delivered/Cancelled)
    const [ship] = await q("SELECT COUNT(*) total, SUM(CASE WHEN status NOT IN ('Delivered','Cancelled') THEN 1 ELSE 0 END) active_shipments, SUM(CASE WHEN status IN (" + require('../../support/ShipmentStages').sqlList(require('../../support/ShipmentStages').IN_TRANSIT) + ") THEN 1 ELSE 0 END) in_transit, SUM(CASE WHEN status='Delivered' THEN 1 ELSE 0 END) delivered, SUM(CASE WHEN status='Delayed' THEN 1 ELSE 0 END) delayed FROM shipments WHERE customer_id=:c AND deleted_at IS NULL", r);
    const [bk] = await q("SELECT COUNT(*) total, SUM(CASE WHEN status='Pending' THEN 1 ELSE 0 END) pending FROM bookings WHERE customer_id=:c AND deleted_at IS NULL", r);
    const [inv] = await q('SELECT COALESCE(SUM(amount-paid),0) outstanding FROM invoices WHERE customer_id=:c AND deleted_at IS NULL', r);
    ok(res, { customer: { id: c.id, name: c.name }, shipments: { total: num(ship.total), active: num(ship.active_shipments), active_shipments: num(ship.active_shipments), in_transit: num(ship.in_transit), delivered: num(ship.delivered), delayed: num(ship.delayed) }, bookings: { total: num(bk.total), pending: num(bk.pending) }, outstanding_balance: num(inv.outstanding) });
  }),

  bookings: wrap(async (req, res, c) => {
    const p = page(req); const where = ['customer_id=:c', 'deleted_at IS NULL']; const r = { c: c.id };
    if (req.query.status) { where.push('status=:s'); r.s = String(req.query.status); }
    const [{ n }] = await q(`SELECT COUNT(*) n FROM bookings WHERE ${where.join(' AND ')}`, r);
    const rows = await q(`SELECT id, number, service, scope, mode, origin, destination, pickup_date, amount, status, payment_status, created_at, move_type FROM bookings WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${p.per} OFFSET ${p.off}`, r);
    const CAT = require('./ServiceCatalogueController').CATALOGUE;
    const FS = require('../../services/FreightAdminSync'); const qrows = rows.length ? await q(`SELECT booking_id, id, status FROM quotations WHERE deleted_at IS NULL AND booking_id IN (${rows.map((x) => Number(x.id)).join(',')}) ORDER BY id`, {}) : []; const lastQ = {}; for (const z of qrows) lastQ[z.booking_id] = z;
    const SAx = require('../../services/SmartAlert'); const offerMap = await SAx.offersByBooking(rows.map((x) => x.id));
    const flags = await FS.stageFlags(rows.map((x) => x.id));
    const items = rows.map((x) => {
      const s = CAT.find((y) => y.name === x.service); const id = s ? s.id : ''; const code = s ? s.id : null;
      const kind = id === 'warehousing' ? 'warehousing' : (id === 'parcel_express' || id === 'express_courier') ? 'parcel' : 'freight';
      const { scope, mode, move_type: moveType, ...rest } = x; const stage = FS.stageFields(flags(x), lastQ[x.id] || null); const sa = SAx.customerFields(x, offerMap[x.id]);
      // same rule as the booking detail: the freight stage wins over a stale smart-alert offer state
      { const MAP = { awaiting_payment: 'WAITING_FOR_PAYMENT', approved: 'WAITING_FOR_PAYMENT', quoted: 'WAITING_FOR_CUSTOMER_ACCEPTANCE', confirmed: 'CONFIRMED' }; const STALE = ['PENDING_ADMIN_APPROVAL', 'UNDER_REVIEW', 'APPROVED', 'WAITING_FOR_QUOTATIONS', 'WAITING_FOR_ADMIN_PRICING']; if (MAP[stage.customer_status_key] && STALE.includes(sa.booking_status)) { sa.booking_status = MAP[stage.customer_status_key]; sa.customer_status_text = stage.customer_status_text; } }
      if (['awaiting_transporter', 'awaiting_quotations'].includes(stage.customer_status_key)) sa.customer_status_text = stage.customer_status_text;
      return { ...money(rest), service_type: moveType || null, booking_date: x.created_at, preferred_pickup_date: x.pickup_date, ...stage, ...sa, service_name: serviceName(s, x.service), service_code: code, booking_kind: kind, icon: iconFor(kind, id, x), show_route: kind !== 'warehousing', route_label: kind === 'warehousing' ? [x.destination, x.origin].filter(Boolean).join(', ') : `${x.origin} → ${x.destination}` };
    });
    ok(res, { items, meta: meta(num(n), p) });
  }),

  createBooking: wrap(async (req, res, c) => {
    const b = req.body || {}; const s = (v) => (v == null ? '' : String(v).trim()); const errs = {};
    const { CATALOGUE } = require('./ServiceCatalogueController'); const BF = require('./BookingFlowController');
    const service = CATALOGUE.find((x) => x.id === b.service || x.code === b.service || x.name === b.service);
    if (!service) errs.service = ['Select a valid service.'];
    const pickup = b.pickup || {}; const delivery = b.delivery || {};
    const route = {
      service: service && service.id,
      origin: s(b.origin || b.pickup_city || pickup.city),
      destination: s(b.destination || b.delivery_city || delivery.city),
      pickup_address: s(b.pickup_address || pickup.address),
      pickup_contact_name: s(b.pickup_contact_name || pickup.contact_name || pickup.name),
      pickup_contact_phone: s(b.pickup_contact_phone || pickup.contact_phone || pickup.phone),
      pickup_country: s(b.pickup_country || pickup.country),
      delivery_address: s(b.delivery_address || delivery.address),
      delivery_contact_name: s(b.delivery_contact_name || delivery.contact_name || delivery.name),
      delivery_contact_phone: s(b.delivery_contact_phone || delivery.contact_phone || delivery.phone),
      delivery_country: s(b.delivery_country || delivery.country),
    };
    for (const [k, label] of [['origin', 'Pickup city'], ['pickup_address', 'Pickup address'], ['pickup_contact_name', 'Pickup contact name'], ['pickup_contact_phone', 'Pickup contact phone'], ['destination', 'Delivery city'], ['delivery_address', 'Delivery address'], ['delivery_contact_name', 'Delivery contact name'], ['delivery_contact_phone', 'Delivery contact phone']]) {
      if (!route[k]) errs[`route.${k}`] = [`${label} is required.`];
    }
    const pick = s(b.pickup_date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pick) || Number.isNaN(Date.parse(pick))) errs.pickup_date = ['A valid pickup_date (YYYY-MM-DD) is required.'];
    else if (pick < new Date().toISOString().slice(0, 10)) errs.pickup_date = ['The pickup date cannot be in the past.'];
    const weight = Number(b.weight_kg); if (!Number.isFinite(weight) || !(weight > 0)) errs.weight_kg = ['The weight must be a positive number.'];
    if (!s(b.cargo_description)) errs.cargo_description = ['Cargo description is required.'];
    const quantityValue = b.quantity === undefined ? b.packages : b.quantity; const quantity = Number(quantityValue);
    if (!Number.isInteger(quantity) || quantity < 1) errs.quantity = ['The package quantity must be a whole number greater than zero.'];
    if (!s(b.cargo_category) || !BF.META['cargo-categories'].some((x) => x.id === b.cargo_category)) errs.cargo_category = ['Select a valid cargo category.'];
    const vehicleClass = s(b.vehicle_class);
    const picked = await require('../../services/VehicleClasses').find(vehicleClass);
    if (!picked) errs.vehicle_class = ['Select a valid vehicle class.'];
    if (Object.keys(errs).length) throw new ApiError(422, 'The given data was invalid.', errs);
    Object.assign(route, await BF.pointsOf(c, b));   // the app's map pins, when sent
    route.service = service.id; await BF.assertSlotOpen({ route }, pick, s(b.slot) || null); delete route.service;
    if (b.addons !== undefined && !Array.isArray(b.addons)) throw new ApiError(422, 'The given data was invalid.', { addons: ['The addons field must be an array.'] });
    const addons = Array.isArray(b.addons) ? b.addons : [];
    const decided = require('../../support/CurrencyRule').decide({ scope: b.scope, currency: b.currency, origin: route.origin, destination: route.destination, originCountry: route.pickup_country, destinationCountry: route.delivery_country });
    const Bd = require('../../services/Bidding'); const direct = await Bd.usesCustomerSelection(service, false);
    const price = direct ? { manual: true, total: 0, freight: 0, addons: [], currency: decided.currency, tariff_id: null } : await BF.localize(await BF.price(route.origin, route.destination, picked.tariff_class, addons), decided.currency);
    if (!direct && !(Number.isFinite(price.total) && price.total > 0)) throw new ApiError(422, 'The configured tariff must produce a total greater than zero.', { route: ['No positive active tariff is configured for this route and vehicle class.'] });
    try { if (!direct) await require('../../services/CustomerMgmt').assertCanBook(c.id, price.total); }
    catch (e) { if (e.status) throw new ApiError(e.status, e.message, { customer: [e.message] }); throw e; }
    const x = {
      route, cargo: { description: s(b.cargo_description), category: s(b.cargo_category), weight_kg: weight, quantity, nature: null, special_handling: [], packages: [] },
      vehicle: require('../../services/VehicleClasses').draftVehicle(picked), schedule: { pickup_date: pick, slot: s(b.slot) || null },
      handling: { loading: s(b.loading), unloading: s(b.unloading), instructions: s(b.instructions) }, addons,
    };
    const submitted = await sequelize.transaction(async (tx) => {
      const created = await BF.persistBooking(tx, c.id, x, price, service);
      const invoice = direct ? null : await require('../../services/FreightAdminSync').raiseInvoiceForPriced(created.id, tx);
      return { created, invoice };
    });
    const { created, invoice } = submitted;
    if (invoice && invoice.created) await require('../../services/Notifier').notify(c.id, 'booking', 'Invoice ready', `Booking ${created.number}: invoice ${invoice.number} is ready for ${invoice.amount} ${invoice.currency}.`, { booking_id: created.id, invoice_id: invoice.id, invoice_number: invoice.number, screen: 'payment' });
    require('../../services/FreightAdminSync').logEvent(created.id, 'Booking submitted', `Booking ${created.number} submitted by the customer.`, { id: req.apiUser && req.apiUser.id, name: c.name || 'Customer', role: 'customer', kind: 'status' }).catch(() => {});
    require('../../services/Notifier').notify(c.id, 'booking', 'Booking submitted', direct ? `Booking ${created.number} was submitted. We are contacting nearby transporters.` : `Booking ${created.number} was submitted and is awaiting review.`, { booking_id: created.id }).catch(() => {});
    const published = direct ? await Bd.autoPublish(created.id) : null;
    const nobody = published && published.zero_matches ? { code: 'NO_ELIGIBLE_TRANSPORTERS' } : {};
    const row = await one('SELECT id, number, service, origin, destination, pickup_date, amount, currency, status FROM bookings WHERE id=:id AND customer_id=:c', { id: created.id, c: c.id });
    const { created: _invoiceCreated, ...invoiceResponse } = invoice || {};
    ok(res, { ...money(row), service_type: created.service_type, ...nobody, ...(invoice ? { payment_status: 'unpaid', invoice: invoiceResponse } : {}) }, direct ? 'Booking submitted. Searching for transporters.' : 'Booking submitted for approval.', 201);
  }),

  booking: wrap(async (req, res, c) => {
    const row = await one('SELECT * FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idParam(req), c: c.id });
    if (!row) throw new ApiError(404, 'Booking not found.');
    const shipment = await one('SELECT id, number, status, eta FROM shipments WHERE booking_id=:i AND deleted_at IS NULL', { i: row.id });
    const { customer_id, deleted_at, branch_id, offer_code, approved_at, approved_by, updated_at, household_details, load_kind, review_reasons, move_type, ...pub } = money(row);   // never expose internal fields
    Object.assign(pub, await require('../../services/VehicleClasses').bookingView(row.id));   // item 129
    if (move_type) pub.service_type = move_type;
    pub.household = load_kind === 'household' ? await require('../../services/Household').view(row.id) : null;
    const tl = await q("SELECT to_status status, created_at at FROM status_histories WHERE subject_type LIKE '%Booking' AND subject_id=:i ORDER BY id", { i: row.id });
    const FSY = require('../../services/FreightAdminSync'); const lastQuote = await one('SELECT id, number, status, amount FROM quotations WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: row.id });
    let timeline = await FSY.customerTimeline(row);
    if (tl.length) timeline = [...timeline.filter((x) => x.status === 'Submitted'), ...tl.map((x) => ({ status: x.status, at: require('../../utils/time').utcIso(x.at) })), ...timeline.filter((x) => x.status !== 'Submitted')].filter((x, i, a) => a.findIndex((y) => y.status === x.status && y.at === x.at) === i).sort(require('../../utils/time').byTime('at'));
    else if (row.status && row.status !== 'Pending' && !timeline.some((x) => x.status === row.status)) timeline.push({ status: row.status, at: require('../../utils/time').utcIso(new Date(row.updated_at) < new Date(row.created_at) ? row.created_at : row.updated_at) });
    const tr = await one('SELECT vehicle_type FROM booking_transport_requirements WHERE booking_id=:i', { i: row.id });
    const underReview = !!lastQuote && !(Number(lastQuote.amount) > 0) && !['Rejected', 'Cancelled'].includes(row.status);   // quotation not sent yet: no price, no breakdown
    if (underReview) { pub.pricing = null; pub.services = []; pub.price_status = 'under_review'; pub.pricing_under_review = true; pub.pricing_message = 'Your booking request was received. Pricing is under review; your quotation will appear here once it is ready.'; pub.amount = 0; }
    else try { const rp = await require('../../services/RoadPricing').bookingPricing(row.id); if (rp) { pub.pricing = rp; pub.is_estimate = rp.is_estimate; pub.price_status = rp.is_estimate ? 'estimate' : 'firm'; } pub.services = (await q('SELECT code, name, amount, currency FROM booking_services WHERE booking_id=:i ORDER BY id', { i: row.id })).map((x) => ({ code: x.code, name: x.name, price: Number(x.amount).toFixed(2), currency: x.currency })); } catch (e) { /* no road price snapshot */ }
    if (pub.approval_status === 'Not Submitted' && ((req.apiUser && req.apiUser.account_type) === 'individual')) pub.approval_status = 'not_required';   // no corporate approval applies to individuals
    const qt = await one('SELECT id, number, official_number, current_revision, status, amount, currency, valid_until FROM quotations WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: row.id });
    if (qt) qt.status = qt.status === 'Approved' ? 'Quoted' : qt.status === 'Pending' ? 'Under Review' : qt.status;
    if (qt && ['Confirmed', 'Shipment Created', 'Dispatched', 'In Transit', 'Delivered', 'Completed'].includes(row.status)) qt.status = row.status === 'In Transit' ? 'Dispatched' : row.status === 'Completed' ? 'Delivered' : row.status;   // quote follows the admin lifecycle   // the quote's own customer-facing status, same as GET /quotes/{id}
    // payment_status is derived from the booking's invoices (so it is right even before the next recalc); refund states are kept
    const [tot] = await q('SELECT COALESCE(SUM(i.amount),0) a, COALESCE(SUM(i.paid),0) p, COUNT(i.id) n FROM invoices i LEFT JOIN shipments s ON s.id = i.shipment_id WHERE (i.booking_id=:b OR s.booking_id=:b) AND i.deleted_at IS NULL', { b: row.id });
    // paid = the larger of invoices.paid and the Success payments, so a missed recalc can never show a paid booking as unpaid
    const [sp] = await q("SELECT COALESCE(SUM(p.amount),0) s FROM payments p JOIN invoices i ON i.id = p.invoice_id LEFT JOIN shipments s ON s.id = i.shipment_id WHERE (i.booking_id=:b OR s.booking_id=:b) AND p.status='Success' AND p.deleted_at IS NULL AND i.deleted_at IS NULL", { b: row.id });
    const paidSum = Math.max(Number(tot.p) || 0, Number(sp.s) || 0);
    let ps = String(row.payment_status || 'Unpaid');
    if (!/^refund/i.test(ps) && Number(tot.n) > 0) ps = Number(tot.a) > 0 && paidSum >= Number(tot.a) ? 'Paid' : paidSum > 0 ? 'Partially Paid' : 'Unpaid';
    pub.payment_status = ps.toLowerCase().replace(/\s+/g, '_');
    // payment amounts (whole units, same as `amount`): paid so far, what is still owed, and the individual payments
    const pays = await q("SELECT p.id, p.number, p.method, p.amount, p.status, p.paid_on, p.created_at, p.updated_at FROM payments p JOIN invoices i ON i.id = p.invoice_id LEFT JOIN shipments s ON s.id = i.shipment_id WHERE (i.booking_id=:b OR s.booking_id=:b) AND p.deleted_at IS NULL ORDER BY p.id", { b: row.id });
    const owed = Number(tot.n) > 0 ? Number(tot.a) : Number(row.amount || 0);
    pub.amount_paid = paidSum;
    pub.balance_due = Math.max(0, owed - pub.amount_paid);
    pub.is_paid = pub.balance_due <= 0 && (Number(tot.n) > 0 || Number(row.amount || 0) > 0) && ps === 'Paid';   // fully paid: hide the checkout form
    if (pub.is_paid) pub.payment_status_label = 'Fully paid';
    const pendingPay = pays.filter((p) => p.status === 'Pending');
    pub.payment_pending = pendingPay.length > 0 && !pub.is_paid;   // e.g. a bank transfer awaiting verification: do not offer a second payment
    pub.pending_payment = pub.payment_pending ? { id: pendingPay[0].id, number: pendingPay[0].number, method: pendingPay[0].method, amount: Number(pendingPay[0].amount) } : null;
    pub.can_pay = !pub.is_paid && !pub.payment_pending && pub.balance_due > 0;
    pub.last_paid_at = pays.filter((p) => p.status === 'Success').map((p) => p.paid_on || p.created_at).sort().pop() || null;
    pub.payments = pays.map((p) => ({ id: p.id, number: p.number, method: p.method, amount: Number(p.amount), currency: row.currency || 'XAF', status: p.status, paid_on: p.paid_on, paid_at: p.status === 'Success' && (p.updated_at || p.created_at) ? new Date(p.updated_at || p.created_at).toISOString() : null, receipt_url: p.status === 'Success' ? `/api/v1/customer/payments/${p.id}/receipt` : null }));
    // what kind of booking this is, so the app can pick the right icon and rows (a warehousing booking has no route / pickup / vehicle)
    const svc = require('./ServiceCatalogueController').CATALOGUE.find((x) => x.name === row.service);
    const kind = { warehousing: 'warehousing', parcel_express: 'parcel', express_courier: 'parcel' }[svc && svc.id] || 'freight';
    pub.service_code = svc ? svc.id : null; pub.booking_kind = kind; pub.service_name = serviceName(svc, row.service);
    Object.assign(pub, await require('../../services/GeoPoints').bookingPoints(row.id).catch(() => ({ pickup_point: null, delivery_point: null })));
    pub.shipment_id = shipment ? shipment.id : null; pub.can_track = kind !== 'warehousing' && !!shipment;   // warehousing never has a shipment
    pub.icon = iconFor(kind, svc && svc.id, row);
    if (kind === 'warehousing') {
      const cd = (await one('SELECT extra FROM booking_cargo_details WHERE booking_id=:i', { i: row.id })) || {}; let ex = {}; try { ex = typeof cd.extra === 'object' && cd.extra ? cd.extra : JSON.parse(cd.extra || '{}'); } catch (e) { ex = {}; }
      const w = ex.warehouse || {}; const st = ex.storage || {};
      pub.warehouse = { id: w.warehouse_id || null, name: w.name || row.destination, city: w.city || row.origin, address: w.address || row.pickup_address || null, storage_type: w.storage_type || null };
      pub.storage = { space: st.space || null, space_unit: st.space_unit || null, space_m2: st.space_m2 || null, duration: st.duration || null, duration_months: st.duration_months || null, conditions: st.conditions || [], handling_requests: st.handling_requests || [], start_date: st.start_date || row.pickup_date };
      pub.start_date = pub.storage.start_date; pub.route_label = [pub.warehouse.name, pub.warehouse.city].filter(Boolean).join(', ');
      pub.show_route = false; pub.show_vehicle = false; pub.show_cargo_weight = false;
    } else { pub.show_route = true; pub.show_vehicle = kind !== 'parcel' || !!(tr && tr.vehicle_type); pub.show_cargo_weight = true; pub.route_label = [row.origin, row.destination].filter(Boolean).join(' → '); }
    // quote-only services: the customer entered a description and service details, not a vehicle / kg / packages (those are server-derived)
    const QO = { project_heavy: 'heavy', specialized_hazardous: 'specialized', bulk: 'bulk' }[svc && svc.id];
    if (QO) {
      const cd = (await one('SELECT description, extra FROM booking_cargo_details WHERE booking_id=:i', { i: row.id })) || {}; let ex = {}; try { ex = typeof cd.extra === 'object' && cd.extra ? cd.extra : JSON.parse(cd.extra || '{}'); } catch (e) { ex = {}; }
      pub.show_vehicle = false; pub.show_cargo_weight = false; pub.cargo_description = cd.description || null; pub[QO] = ex.service_details || {};
    }
    const quoted = Number(pub.amount) > 0; if (qt && !quoted) pub.total = null; else pub.total = quoted ? Number(pub.amount) : (pub.amount === undefined ? null : Number(pub.amount));
    const qblock = qt ? { id: qt.id, number: Number(qt.amount) > 0 ? (qt.official_number || qt.number) : null, quotation_number: Number(qt.amount) > 0 ? (qt.official_number || null) : null, revision: Number(qt.amount) > 0 && Number(qt.current_revision) > 0 ? Number(qt.current_revision) : null, status: qt.status, amount: Number(qt.amount) || 0, currency: qt.currency || row.currency || 'XAF', valid_until: require('./QuotePaymentController').validAt(qt.valid_until, qt.currency) } : null;
    pub.quoted_amount = qblock && qblock.amount > 0 ? qblock.amount : null;
    Object.assign(pub, await FSY.infoRequestFields(row), FSY.stageFields((await FSY.stageFlags([row.id]))({ ...row, payment_status: ps }), lastQuote)); if (pub.is_paid || pub.payment_pending) pub.payment_required = false;
    Object.assign(pub, require('../../services/SmartAlert').customerFields(row, (await require('../../services/SmartAlert').offersByBooking([row.id]))[row.id]));
    {   // one consistent stage: the freight stage (Awaiting payment / Confirmed ...) wins over a stale smart-alert offer state such as WAITING_FOR_QUOTATIONS, and the quote follows the booking once it is confirmed
      const key = pub.customer_status_key; const STALE = ['PENDING_ADMIN_APPROVAL', 'UNDER_REVIEW', 'APPROVED', 'WAITING_FOR_QUOTATIONS', 'WAITING_FOR_ADMIN_PRICING'];
      const MAP = { awaiting_payment: 'WAITING_FOR_PAYMENT', approved: 'WAITING_FOR_PAYMENT', quoted: 'WAITING_FOR_CUSTOMER_ACCEPTANCE', confirmed: 'CONFIRMED' };
      if (key === 'awaiting_transporter') { pub.can_pay = false; pub.customer_status_text = FSY.STEPS[key][1]; }
      if (key === 'awaiting_quotations') pub.customer_status_text = FSY.STEPS[key][1];
      if (MAP[key] && STALE.includes(pub.booking_status)) { pub.booking_status = MAP[key]; pub.customer_status_text = FSY.STEPS ? FSY.STEPS[key][1] : pub.customer_status_text; }
      if (key === 'confirmed' || pub.is_paid || pub.payment_status === 'fully_paid') for (const o of [qt, qblock]) if (o && ['Quoted', 'Under Review', 'Pending', 'Approved'].includes(o.status)) o.status = 'Confirmed';
    }
    ok(res, { ...pub, vehicle: QO ? null : kind === 'warehousing' ? null : (tr && tr.vehicle_type) || row.load_type || null, timeline, requires_quote: !!qt && qt.status !== 'Accepted', quote_id: qt ? qt.id : null, quote: qblock, shipment: shipment || null, assignment: await require('../../services/SmartAlert').customerAssignment(row.id).catch(() => null) });
  }),

  /** Tracking for a booking: 200 with status "not_dispatched" until a shipment exists (booking id, so it cannot collide with shipment ids). */
  bookingShipment: wrap(async (req, res, c) => {
    const bk = await one('SELECT id, number, status FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idParam(req), c: c.id });
    if (!bk) throw new ApiError(404, 'Booking not found.');
    const sh = await one('SELECT id, number, status, eta FROM shipments WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: bk.id });
    ok(res, { booking_id: bk.id, booking_number: bk.number, status: sh ? sh.status : 'not_dispatched', shipment: sh || null });
  }),

  shipments: wrap(async (req, res, c) => {
    const p = page(req); const where = ['customer_id=:c', 'deleted_at IS NULL']; const r = { c: c.id };
    if (req.query.status) { const f = require('../../support/ShipmentStages').filter(req.query.status); where.push(f.sql); if (f.bind) r.s = f.bind; }
    const [{ n }] = await q(`SELECT COUNT(*) n FROM shipments WHERE ${where.join(' AND ')}`, r);
    const rows = await q(`SELECT id, number, service, origin, destination, eta, value, status, delivered_at, booking_id, (SELECT b.number FROM bookings b WHERE b.id = shipments.booking_id) booking_number FROM shipments WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${p.per} OFFSET ${p.off}`, r);
    const stg = await require('../../services/TripControl').summaries(rows.map((x) => x.booking_id));
    const items = await Promise.all(rows.map(async (x) => ({ ...money(x), ...(await reportedEta(x)), status_key: require('../../support/ShipmentStages').key(x.status), ...(stg[x.booking_id] || {}) })));
    ok(res, { items, meta: meta(num(n), p) });
  }),

  shipment: wrap(async (req, res, c) => {
    const row = await one('SELECT * FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idParam(req), c: c.id });
    if (!row) throw new ApiError(404, 'Shipment not found.');
    const bk = row.booking_id ? await one('SELECT number FROM bookings WHERE id=:i', { i: row.booking_id }) : null;
    const rc = await receiverOf(row);
    const stg = await require('../../services/TripControl').summary(row.booking_id);
    ok(res, { ...money(row), ...(await reportedEta(row)), status_key: require('../../support/ShipmentStages').key(row.status), ...(stg || {}), booking_number: bk ? bk.number : null, receiver_name: rc.name, receiver_phone: rc.phone, receiver: rc });
  }),

  pod: wrap(async (req, res, c) => {
    const row = await one('SELECT number, status, delivered_at, receiver_name, receiver_phone, pod_path, booking_id FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idParam(req), c: c.id });
    if (!row) throw new ApiError(404, 'Shipment not found.');
    const stg = await require('../../services/TripControl').summary(row.booking_id);
    if (row.status !== 'Delivered' && !(stg && ['delivered', 'completed'].includes(stg.stage))) throw new ApiError(409, 'Proof of delivery is available once the shipment is delivered.', {}, 'CONFLICT');
    const un = await one("SELECT r.data FROM driver_records r JOIN dispatches d ON d.id = r.dispatch_id WHERE d.shipment_id = (SELECT id FROM shipments WHERE number = :n LIMIT 1) AND r.kind = 'unloading' ORDER BY r.id DESC LIMIT 1", { n: row.number }).catch(() => null);
    let ud = {}; try { ud = un ? (typeof un.data === 'string' ? JSON.parse(un.data) : un.data) || {} : {}; } catch (e) { ud = {}; }
    const proof = await podProof(req, row.number);
    ok(res, { ...row, ...(stg || {}), pod_status: stg ? stg.pod_status : (row.pod_path ? 'uploaded' : 'pending'), completed: !!(stg && stg.stage === 'completed'), receiver_name: proof.receiver_name || row.receiver_name || null, receiver_phone: proof.receiver_phone || row.receiver_phone || null, receiver_company: proof.receiver_company || null, otp_verified: proof.otp_verified, signature_url: proof.signature_url, photos: proof.photos, delivered_at: proof.delivered_at || row.delivered_at || null, delivered_quantity: ud.delivered_quantity != null ? Number(ud.delivered_quantity) : null, delivery_condition: ud.condition || null });
  }),

  liveLocation: wrap(async (req, res, c) => { const s = await one('SELECT id, booking_id FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idParam(req), c: c.id }); if (!s) throw new ApiError(404, 'Shipment not found.'); return ok(res, { ...(await require('../../services/FleetGeo').liveForBooking(s.booking_id, { customer: true })), ...((await require('../../services/TripControl').summary(s.booking_id)) || {}) }); }),
  tracking: wrap(async (req, res, c) => ok(res, await timeline(await one('SELECT * FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idParam(req), c: c.id })))),

  invoices: wrap(async (req, res, c) => {
    const p = page(req); const [{ n }] = await q('SELECT COUNT(*) n FROM invoices WHERE customer_id=:c AND deleted_at IS NULL', { c: c.id });
    const sel = `SELECT i.id, i.number, i.shipment_id, i.booking_id, i.issued_on, i.due_on, i.amount, i.paid, i.currency, i.subtotal, (SELECT b.number FROM bookings b WHERE b.id=i.booking_id) booking_number FROM invoices i WHERE i.customer_id=:c AND i.deleted_at IS NULL ORDER BY i.id DESC LIMIT ${p.per} OFFSET ${p.off}`;
    let rows = await q(sel, { c: c.id });
    if (rows.some((r) => r.booking_id && !(Number(r.subtotal) > 0))) { for (const r of rows) if (r.booking_id && !(Number(r.subtotal) > 0)) await FSY.fillInvoice(r.id).catch(() => null); rows = await q(sel, { c: c.id }); }
    ok(res, { items: rows.map((r) => ({ ...money(r), currency: r.currency || null, balance: num(r.amount) - num(r.paid), status: num(r.paid) >= num(r.amount) ? 'Paid' : num(r.paid) > 0 ? 'Partially Paid' : 'Unpaid' })), meta: meta(num(n), p) });
  }),

  invoice: wrap(async (req, res, c) => {
    let row = await one('SELECT * FROM invoices WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idParam(req), c: c.id });
    if (!row) throw new ApiError(404, 'Invoice not found.');
    if (row.booking_id && !(Number(row.subtotal) > 0)) { await FSY.fillInvoice(row.id).catch(() => null); row = await one('SELECT * FROM invoices WHERE id=:i', { i: row.id }); }
    const bk = row.booking_id ? await one('SELECT number FROM bookings WHERE id=:i', { i: row.booking_id }) : null;
    const lines = await q('SELECT id, description, quantity, unit_price, tax_rate, discount, line_total FROM invoice_items WHERE invoice_id=:i ORDER BY id', { i: row.id });
    const payments = await q('SELECT id, number, method, amount, paid_on, status FROM payments WHERE invoice_id=:i AND deleted_at IS NULL ORDER BY id', { i: row.id });
    ok(res, { ...money(row), booking_number: bk ? bk.number : null, balance: num(row.amount) - num(row.paid), status: num(row.paid) >= num(row.amount) ? 'Paid' : num(row.paid) > 0 ? 'Partially Paid' : 'Unpaid', lines: lines.map((l) => ({ ...l, quantity: num(l.quantity), unit_price: num(l.unit_price), tax_rate: num(l.tax_rate), discount: num(l.discount), line_total: num(l.line_total) })), subtotal: num(row.subtotal), tax_total: num(row.tax_total), discount_total: num(row.discount_total), total: num(row.amount), payments: payments.map((x) => ({ ...money(x), status: x.status === 'Success' ? 'Paid' : x.status, currency: row.currency })) });
  }),

  payments: wrap(async (req, res, c) => {
    const p = page(req); const [{ n }] = await q('SELECT COUNT(*) n FROM payments WHERE customer_id=:c AND deleted_at IS NULL', { c: c.id });
    const rows = await q(`SELECT p.id, p.number, p.invoice_id, p.method, p.amount, p.fee, p.paid_on, p.status, COALESCE(i.currency, p.currency) currency, i.booking_id, (SELECT b.number FROM bookings b WHERE b.id=i.booking_id) booking_number, i.number invoice_number FROM payments p LEFT JOIN invoices i ON i.id=p.invoice_id WHERE p.customer_id=:c AND p.deleted_at IS NULL ORDER BY p.id DESC LIMIT ${p.per} OFFSET ${p.off}`, { c: c.id });
    ok(res, { items: rows.map((r) => ({ ...money(r), status: r.status === 'Success' ? 'Paid' : r.status, fee: num(r.fee) })), meta: meta(num(n), p) });
  }),

  /** Totals are kept per currency (never summed across currencies): totals_by_currency { USD: {...}, XAF: {...} }; the flat fields describe the primary (largest-billed) currency. */
  statement: wrap(async (req, res, c) => {
    const rows = await q("SELECT i.id, i.number, i.due_on, i.amount, i.paid, i.booking_id, UPPER(COALESCE(NULLIF(i.currency,''),'XAF')) currency, (SELECT b.number FROM bookings b WHERE b.id=i.booking_id) booking_number FROM invoices i WHERE i.customer_id=:c AND i.deleted_at IS NULL ORDER BY i.due_on", { c: c.id });
    const by = {}; for (const r of rows) { const t = by[r.currency] || (by[r.currency] = { currency: r.currency, total_billed: 0, total_paid: 0, outstanding_balance: 0, open_invoices: [] }); t.total_billed += num(r.amount); t.total_paid += num(r.paid); if (num(r.amount) > num(r.paid)) t.open_invoices.push({ ...money(r), balance: num(r.amount) - num(r.paid) }); }
    for (const t of Object.values(by)) t.outstanding_balance = t.total_billed - t.total_paid;
    const list = Object.values(by).sort((a, b) => b.total_billed - a.total_billed); const main = list[0] || { currency: 'XAF', total_billed: 0, total_paid: 0, outstanding_balance: 0, open_invoices: [] };
    ok(res, { currency: main.currency, total_billed: main.total_billed, total_paid: main.total_paid, outstanding_balance: main.outstanding_balance, open_invoices: main.open_invoices, totals_by_currency: Object.fromEntries(list.map((t) => [t.currency, t])), currencies: list.map((t) => t.currency), multi_currency: list.length > 1 });
  }),


  /** Public lookup by shipment number: status timeline only, no customer or money details. */
  async trackByNumber(req, res) {
    const ref = String(req.params.trackingNo).trim();
    let s = await one('SELECT * FROM shipments WHERE number=:n AND deleted_at IS NULL', { n: ref });
    if (!s) {   // booking reference: resolve to its shipment, or report the booking status when none exists yet
      const b = await one('SELECT * FROM bookings WHERE number=:n AND deleted_at IS NULL', { n: ref });
      if (b) s = await one('SELECT * FROM shipments WHERE booking_id=:i AND deleted_at IS NULL', { i: b.id });
      if (b && !s) return ok(res, { number: null, booking_number: b.number, service: b.service, origin: b.origin, destination: b.destination, status: b.status, eta: null, current_location: null, customs_status: null, delivery_status: 'Not scheduled', delivered_at: null, events: [] });
    }
    if (!s) throw new ApiError(404, 'No shipment or booking found for this reference.');
    ok(res, await timeline(s));
  },
};
module.exports.customerOf = customerOf;
module.exports.timeline = timeline;
