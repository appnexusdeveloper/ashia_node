'use strict';
/** Cross-border road freight (SRS v2.0): corridor/border master data, suspend/reopen with reason, booking compliance validation, provider eligibility. All rules come from xb_* tables, never code. */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const parse = (v) => { try { return v ? JSON.parse(v) : []; } catch (e) { return []; } };
const OPEN_BOOKING = "('Closed','Cancelled','Rejected','Draft','Completed','COMPLETED','CANCELLED','DELIVERED')";

async function corridors({ status, origin, destination } = {}) {
  const rows = await q(`SELECT * FROM xb_corridors WHERE (:s IS NULL OR status = :s) AND (:o IS NULL OR origin_country = :o) AND (:d IS NULL OR destination_country = :d) ORDER BY code`,
    { s: status || null, o: origin ? String(origin).toUpperCase() : null, d: destination ? String(destination).toUpperCase() : null });
  for (const c of rows) {
    c.allowed_cargo = parse(c.allowed_cargo);
    c.border_posts = await q(`SELECT p.id, p.code, p.name, p.status, p.typical_dwell_hours, l.seq FROM xb_corridor_border_posts l JOIN xb_border_posts p ON p.id = l.border_post_id WHERE l.corridor_id = :id ORDER BY l.seq`, { id: c.id });
  }
  return rows;
}
const borderPosts = async ({ country } = {}) => (await q(`SELECT * FROM xb_border_posts WHERE (:c IS NULL OR country_a = :c OR country_b = :c) ORDER BY code`, { c: country ? String(country).toUpperCase() : null }))
  .map((p) => ({ ...p, allowed_commodities: parse(p.allowed_commodities), allowed_vehicle_types: parse(p.allowed_vehicle_types) }));
const permitTypes = () => q('SELECT * FROM xb_permit_types ORDER BY name');
const countries = () => q('SELECT * FROM xb_countries ORDER BY name');
const incoterms = () => q('SELECT * FROM xb_incoterms ORDER BY code');
const chargeTypes = () => q('SELECT * FROM xb_charge_types ORDER BY name');
const transferYards = () => q('SELECT * FROM xb_transfer_yards ORDER BY name');

/** A rule applies on a date when that date is inside its effective window (open ends allowed). */
const IN_FORCE = '(effective_from IS NULL OR effective_from <= :d) AND (effective_to IS NULL OR effective_to >= :d)';
const onDate = (v) => { const d = v ? new Date(v) : new Date(); return (Number.isNaN(d.getTime()) ? new Date() : d).toISOString().slice(0, 10); };

/** Checklist per corridor + cargo category (corridor-specific rows override the global '*' rows with the same doc_code). */
async function documentRequirements({ corridor, cargo, on } = {}) {
  const rows = await q(`SELECT * FROM xb_document_requirements WHERE (corridor_id IS NULL OR corridor_id = :c) AND (cargo_category = '*' OR cargo_category = :g) AND ${IN_FORCE}`, { c: corridor || 0, g: cargo || '*', d: onDate(on) });
  const by = new Map(); for (const r of rows.sort((a, b) => (a.corridor_id ? 1 : 0) - (b.corridor_id ? 1 : 0))) by.set(r.doc_code, r);
  return [...by.values()];
}

/** Suspend / reopen a corridor or border post. Reason is mandatory; open bookings on it are flagged for Admin review. */
async function setStatus(entity, id, to, reason, user) {
  reason = String(reason || '').trim();
  if (reason.length < 3) throw new HttpError(422, 'A reason is required.');
  const table = entity === 'corridor' ? 'xb_corridors' : entity === 'border_post' ? 'xb_border_posts' : null;
  if (!table) throw new HttpError(404, 'Unknown entity.');
  const allowed = entity === 'corridor' ? ['active', 'conditional', 'review', 'suspended', 'blocked'] : ['open', 'restricted', 'closed'];
  if (!allowed.includes(to)) throw new HttpError(422, `Status must be one of: ${allowed.join(', ')}.`);
  const [row] = await q(`SELECT * FROM ${table} WHERE id = :id`, { id });
  if (!row) throw new HttpError(404, 'Record not found.');
  await run(`UPDATE ${table} SET status = :to, status_reason = :r, updated_at = CURRENT_TIMESTAMP WHERE id = :id`, { to, r: reason.slice(0, 255), id });
  const bad = ['suspended', 'blocked', 'conditional', 'review', 'closed', 'restricted'].includes(to);
  const ids = entity === 'corridor' ? [Number(id)] : (await q('SELECT corridor_id FROM xb_corridor_border_posts WHERE border_post_id = :id', { id })).map((x) => x.corridor_id);
  let flagged = 0;
  for (const cid of ids) {
    const flag = bad ? `${entity === 'corridor' ? 'Corridor ' + (to === 'review' ? 'under manual review' : to) : 'Border post ' + to}: ${reason}`.slice(0, 255) : null;
    const where = `corridor_id = :c AND status NOT IN ${OPEN_BOOKING}${bad ? '' : ' AND xb_review_flag IS NOT NULL'}`;
    const [{ n }] = await q(`SELECT COUNT(*) AS n FROM bookings WHERE ${where}`, { c: cid });
    await run(`UPDATE bookings SET xb_review_flag = :f WHERE ${where}`, { f: flag, c: cid });
    flagged += Number(n);
  }
  if (bad) {   // tell affected customers, providers and admins (SRS 14)
    const F = require('./CrossBorderFlow'); const seen = new Set();
    for (const cid of ids) {
      for (const b of await q(`SELECT id, customer_id FROM bookings WHERE corridor_id = :c AND status NOT IN ${OPEN_BOOKING}`, { c: cid })) { if (!seen.has('c' + b.customer_id)) { seen.add('c' + b.customer_id); F.toCustomer(b.customer_id, 'Route affected', 'The route is affected. A revised plan is being prepared.', { code: 'route_affected', booking_id: b.id, type: 'booking' }); } }
      for (const l of await q("SELECT DISTINCT l.transporter_id, s.booking_id FROM xb_shipment_legs l JOIN shipments s ON s.id = l.shipment_id JOIN bookings b ON b.id = s.booking_id WHERE b.corridor_id = :c AND l.transporter_id IS NOT NULL AND l.status <> 'done'", { c: cid })) { if (!seen.has('p' + l.transporter_id)) { seen.add('p' + l.transporter_id); F.toPartner(l.transporter_id, 'Route affected', 'A corridor or border post on your active leg changed status. Wait for Admin instructions.', { booking_id: l.booking_id, type: 'route_affected' }); } }
    }
    F.toAdmins(`${entity === 'corridor' ? 'Corridor' : 'Border post'} ${to}`, `${row.name}: ${reason}. ${flagged} open booking(s) flagged.`, null);
  }
  await run('INSERT INTO xb_status_log (entity, entity_id, from_status, to_status, reason, user_id, flagged_bookings, created_at, updated_at) VALUES (:e, :id, :f, :t, :r, :u, :n, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
    { e: entity, id, f: row.status, t: to, r: reason.slice(0, 255), u: user ? user.id : null, n: bad ? flagged : 0 });
  return { id: Number(id), status: to, flagged_bookings: bad ? flagged : 0 };
}
const statusLog = () => q('SELECT * FROM xb_status_log ORDER BY id DESC LIMIT 100');

/** Server-side booking validation (SRS section 11): suspended corridor / closed post, prohibited cargo, restricted licence, missing mandatory documents. */
async function validateBooking(b = {}) {
  const errors = []; const warnings = [];
  const [c] = await q('SELECT * FROM xb_corridors WHERE id = :id', { id: b.corridor_id || 0 });
  if (!c) throw new HttpError(422, 'Unknown corridor.');
  const why = c.status_reason ? ': ' + c.status_reason : '';
  if (['suspended', 'blocked'].includes(c.status)) errors.push({ field: 'corridor_id', code: 'CORRIDOR_' + c.status.toUpperCase(), message: `Corridor is ${c.status}${why}.` });
  else if (c.status !== 'active') warnings.push({ field: 'corridor_id', code: 'CORRIDOR_' + c.status.toUpperCase(), message: `Corridor is ${c.status === 'review' ? 'under manual review' : 'conditional'}${why}.` });
  const posts = await q('SELECT p.* FROM xb_corridor_border_posts l JOIN xb_border_posts p ON p.id = l.border_post_id WHERE l.corridor_id = :id', { id: c.id });
  for (const p of posts) if (p.status !== 'open') (p.status === 'closed' ? errors : warnings).push({ field: 'corridor_id', code: 'BORDER_' + p.status.toUpperCase(), message: `${p.name} is ${p.status}.` });
  if (b.border_post_id && !posts.some((p) => String(p.id) === String(b.border_post_id))) errors.push({ field: 'border_post_id', code: 'BORDER_POST', message: 'The preferred border post is not on this corridor.' });
  if (b.incoterm && !(await q('SELECT 1 FROM xb_incoterms WHERE code = :c', { c: String(b.incoterm).toUpperCase() })).length) errors.push({ field: 'incoterm', code: 'INCOTERM', message: 'Incoterm is not allowed.' });
  const text = `${b.commodity || ''} ${b.description || ''}`.toLowerCase();
  const legs = [[c.origin_country, 'export'], ...String(c.transit_countries || '').split(',').map((t) => [t.trim().toUpperCase(), 'transit']), [c.destination_country, 'import']].filter(([country]) => country);
  for (const [country, direction] of legs) {
    for (const r of await q(`SELECT * FROM xb_cargo_rules WHERE country = :c AND direction IN (:dir, 'any') AND ${IN_FORCE}`, { c: country, dir: direction, d: onDate(b.pickup_date) })) {
      if (!text.includes(String(r.keyword).toLowerCase())) continue;
      if (r.rule === 'prohibited') errors.push({ field: 'commodity', code: 'PROHIBITED_CARGO', message: `"${r.keyword}" is prohibited for ${direction} in ${country}.` });
      else if (direction !== 'import') warnings.push({ field: 'commodity', code: 'LICENCE_CHECK', message: `"${r.keyword}" needs for ${direction} in ${country}: ${r.licence_required || 'a licence'}.` });
      else if (!b.import_permit_ref) errors.push({ field: 'import_permit_ref', code: 'LICENCE_REQUIRED', message: `"${r.keyword}" needs: ${r.licence_required || 'an import licence'}.` });
    }
  }
  const have = new Set((b.documents || []).map((d) => String(d.doc_code || d).toUpperCase()));
  const missing = (await documentRequirements({ corridor: c.id, cargo: b.cargo_category, on: b.pickup_date })).filter((d) => d.mandatory && d.needed_before === 'Quote acceptance' && !have.has(d.doc_code));
  for (const d of missing) errors.push({ field: 'documents', code: 'DOCUMENT_MISSING', message: `Missing mandatory document: ${d.name}.` });
  return { ok: !errors.length, corridor: { id: c.id, code: c.code, status: c.status }, errors, warnings };
}

/** A provider may be invited only if approved for the corridor and holding unexpired permits of every type. */
async function eligibleProviders(corridorId) {
  const types = await q("SELECT id FROM xb_permit_types WHERE code IN ('CB_VEHICLE','CB_INSURANCE')");
  const rows = await q("SELECT transporter_id FROM xb_provider_corridors WHERE corridor_id = :c AND status = 'approved'", { c: corridorId });
  const out = [];
  for (const r of rows) {
    const ok = (await Promise.all(types.map((t) => q('SELECT 1 FROM xb_provider_permits WHERE transporter_id = :t AND permit_type_id = :p AND expires_on >= :d', { t: r.transporter_id, p: t.id, d: new Date().toISOString().slice(0, 10) })))).every((x) => x.length);
    if (ok) out.push(r.transporter_id);
  }
  return out;
}

module.exports = { corridors, borderPosts, permitTypes, countries, incoterms, chargeTypes, transferYards, documentRequirements, setStatus, statusLog, validateBooking, eligibleProviders };
