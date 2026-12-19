'use strict';
/**
 * Admin "Road Pricing Setup" (items 151-159): generic, audited CRUD over the rp_* tables the road-pricing engine reads
 * (vehicle classes, rate cards, fuel, toll, levies, insurance, facilities, surcharges, lanes, settings).
 * Every change needs a reason and is written to rp_audit with before / after. Rows are never hard-deleted where the
 * table has a status or active flag (they are deactivated), so past price snapshots stay explainable.
 */
const { sequelize } = require('../models');

const TABLES = {
  'vehicle-classes': { table: 'rp_vehicle_classes', title: 'Vehicle classes', order: 'sort_order, id' },
  rates: { table: 'rp_rates', title: 'Rate cards', order: 'country, basis, vehicle_class, band_from_km, id' },
  fuel: { table: 'rp_fuel_prices', title: 'Fuel prices', order: 'country, state, effective_from DESC, id' },
  tolls: { table: 'rp_tolls', title: 'Toll', order: 'country, toll_class, id' },
  levies: { table: 'rp_levies', title: 'State tax, road tax & ARTO', order: 'country, state, charge_type, id' },
  insurance: { table: 'rp_insurance', title: 'Insurance rules', order: 'country, cargo_category, id' },
  facilities: { table: 'rp_facilities', title: 'Facilities', order: 'country, code, id' },
  surcharges: { table: 'rp_surcharges', title: 'Surcharges & detention', order: 'country, code, id' },
  lanes: { table: 'rp_lanes', title: 'Lanes', order: 'country, from_city, to_city, id' },
  settings: { table: 'rp_settings', title: 'Settings (GST, rounding, density, validity)', order: 'country, key, id' },
};
const SKIP = new Set(['id', 'created_at', 'updated_at', 'version']);
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const q = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t });
const run = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, transaction: t });
const spec = (key) => { const s = TABLES[key]; if (!s) throw err(404, 'Unknown pricing table.'); return s; };
const colsOf = async (table) => { const d = await sequelize.getQueryInterface().describeTable(table); return d; };
const kindOf = (c) => { const t = String(c.type || '').toUpperCase(); if (/INT|DECIMAL|NUMERIC|FLOAT|DOUBLE|REAL/.test(t)) return 'number'; if (/BOOL|TINYINT\(1\)/.test(t)) return 'boolean'; if (/JSON/.test(t)) return 'json'; if (/DATE|TIME/.test(t)) return 'date'; return 'text'; };

async function meta() {
  const out = {};
  for (const [key, s] of Object.entries(TABLES)) {
    const d = await colsOf(s.table);
    out[key] = { title: s.title, deactivates: !!(d.status || d.active), columns: Object.entries(d).filter(([n]) => !SKIP.has(n)).map(([n, c]) => ({ name: n, kind: kindOf(c), required: c.allowNull === false && (c.defaultValue === null || c.defaultValue === undefined) && !c.primaryKey })) };
  }
  return out;
}
async function list(key, query) {
  const s = spec(key); const d = await colsOf(s.table); const where = []; const rep = {};
  if (query && query.country && d.country) { where.push('country = :c'); rep.c = String(query.country); }
  if (query && query.active === '1') { if (d.status) where.push("status = 'Active'"); else if (d.active) where.push('active = :t'); rep.t = true; }
  return q(`SELECT * FROM ${s.table}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY ${s.order}`, rep);
}
/** Keep only real columns, coerce by type, and check required / sane values. */
async function clean(s, body, existing) {
  const d = await colsOf(s.table); const out = {}; const e = {};
  for (const [n, c] of Object.entries(d)) {
    if (SKIP.has(n) || !(n in body)) continue; const k = kindOf(c); let v = body[n];
    if (v === '' || v === undefined) v = null;
    if (v === null) { if (c.allowNull === false && (c.defaultValue === null || c.defaultValue === undefined) && !existing) e[n] = ['This field is required.']; if (c.allowNull !== false) out[n] = null; continue; }
    if (k === 'number') { v = Number(v); if (!Number.isFinite(v)) { e[n] = ['Must be a number.']; continue; } if (v < 0) { e[n] = ['Must not be negative.']; continue; } }
    else if (k === 'boolean') v = v === true || v === 'true' || v === 1 || v === '1';
    else if (k === 'json') { try { v = typeof v === 'string' ? JSON.stringify(JSON.parse(v)) : JSON.stringify(v); } catch (x) { e[n] = ['Must be valid JSON.']; continue; } }
    else if (k === 'date') { if (Number.isNaN(Date.parse(v))) { e[n] = ['Must be a date (YYYY-MM-DD).']; continue; } v = String(v).slice(0, 10); }
    else v = String(v).trim();
    out[n] = v;
  }
  if (!existing) for (const [n, c] of Object.entries(d)) if (!SKIP.has(n) && c.allowNull === false && (c.defaultValue === null || c.defaultValue === undefined) && !c.primaryKey && out[n] === undefined && !e[n]) e[n] = ['This field is required.'];
  const m = { ...(existing || {}), ...out };
  if (s.table === 'rp_rates') { if (m.band_to_km !== null && m.band_to_km !== undefined && Number(m.band_to_km) <= Number(m.band_from_km || 0)) e.band_to_km = ['Must be greater than the band start.']; if (!(Number(m.rate) > 0)) e.rate = ['Rate must be above zero.']; }
  if (s.table === 'rp_vehicle_classes') { if (out.capacity_kg !== undefined && !(Number(out.capacity_kg) > 0)) e.capacity_kg = ['Capacity must be above zero.']; if (out.mileage_kmpl !== undefined && !(Number(out.mileage_kmpl) > 0)) e.mileage_kmpl = ['Mileage must be above zero.']; }
  if (s.table === 'rp_settings' && m.key === 'rounding' && Number(m.value) < 0) e.value = ['Rounding must not be negative.'];
  if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  return out;
}
const audit = (t, table, rowId, action, user, reason, before, after) => run('INSERT INTO rp_audit (table_name, row_id, action, user_id, reason, "before", "after", created_at) VALUES (:t,:r,:a,:u,:why,:b,:af,:n)', { t: table, r: rowId, a: action, u: user && user.id || null, why: reason ? String(reason).slice(0, 200) : null, b: before ? JSON.stringify(before) : null, af: after ? JSON.stringify(after) : null, n: new Date() }, t);
const needReason = (b) => { const r = String((b && b.reason) || '').trim(); if (r.length < 3) throw err(422, 'A reason (at least 3 characters) is required for every pricing change.', { reason: ['Enter a reason.'] }); return r; };

async function create(key, body, user) {
  const s = spec(key); const reason = needReason(body); const row = await clean(s, body || {}, null); const d = await colsOf(s.table); const now = new Date();
  if (d.version) row.version = 1; row.created_at = now; row.updated_at = now;
  const pendingNew = s.table === 'rp_rates' && !canApprove(user); if (pendingNew) row.status = 'Pending Approval';   // rate-card changes need an approver (item 152)
  const cols = Object.keys(row);
  return sequelize.transaction(async (t) => {
    try { await run(`INSERT INTO ${s.table} (${cols.join(',')}) VALUES (${cols.map((c) => ':' + c).join(',')})`, row, t); } catch (e) { if (/unique|duplicate/i.test(String(e.message))) throw err(409, 'A row with this code already exists.'); throw e; }
    const [r] = await q(`SELECT * FROM ${s.table} ORDER BY id DESC LIMIT 1`, {}, t);
    await audit(t, s.table, r.id, pendingNew ? 'proposed_new' : 'created', user, reason, null, r); return pendingNew ? { ...r, pending_approval: true } : r;
  });
}
async function update(key, id, body, user) {
  const s = spec(key); const reason = needReason(body);
  return sequelize.transaction(async (t) => {
    const [cur] = await q(`SELECT * FROM ${s.table} WHERE id = :i`, { i: id }, t); if (!cur) throw err(404, 'Row not found.');
    const row = await clean(s, body || {}, cur); const d = await colsOf(s.table); if (!Object.keys(row).length) throw err(422, 'Nothing to change.');
    if (s.table === 'rp_rates' && !canApprove(user)) { await audit(t, s.table, id, 'proposed', user, reason, cur, row); return { ...cur, pending_approval: true, proposed: row }; }   // held until an approver accepts it
    row.updated_at = new Date(); if (d.version) row.version = Number(cur.version || 1) + 1;
    try { await run(`UPDATE ${s.table} SET ${Object.keys(row).map((c) => `${c} = :${c}`).join(', ')} WHERE id = :__id`, { ...row, __id: id }, t); } catch (e) { if (/unique|duplicate/i.test(String(e.message))) throw err(409, 'A row with this code already exists.'); throw e; }
    const [after] = await q(`SELECT * FROM ${s.table} WHERE id = :i`, { i: id }, t); await audit(t, s.table, id, 'updated', user, reason, cur, after); return after;
  });
}
/** Deactivate (status / active flag) rather than delete, so old snapshots stay explainable. Settings and lanes without a flag are deleted. */
async function remove(key, id, body, user) {
  const s = spec(key); const reason = needReason(body);
  return sequelize.transaction(async (t) => {
    const [cur] = await q(`SELECT * FROM ${s.table} WHERE id = :i`, { i: id }, t); if (!cur) throw err(404, 'Row not found.');
    if (s.table === 'rp_settings') throw err(409, 'A setting cannot be removed; edit its value instead.');
    if (cur.status !== undefined) await run(`UPDATE ${s.table} SET status = 'Inactive', updated_at = :n WHERE id = :i`, { n: new Date(), i: id }, t);
    else if (cur.active !== undefined) await run(`UPDATE ${s.table} SET active = :f, updated_at = :n WHERE id = :i`, { f: false, n: new Date(), i: id }, t);
    else await run(`DELETE FROM ${s.table} WHERE id = :i`, { i: id }, t);
    await audit(t, s.table, id, 'deactivated', user, reason, cur, null); return { id, deactivated: true };
  });
}
const canApprove = (user) => { try { return require('./Pricing').can(user, 'approve'); } catch (e) { return false; } };
/** Rate-card changes waiting for an approver: proposed edits and new rows (item 152). */
async function pending() {
  const props = await q("SELECT a.id, a.table_name, a.row_id, a.action, a.reason, a.\"before\", a.\"after\", a.created_at, u.name user_name FROM rp_audit a LEFT JOIN users u ON u.id = a.user_id WHERE a.action IN ('proposed','proposed_new') ORDER BY a.id DESC LIMIT 200");
  const done = new Set((await q("SELECT \"before\" b FROM rp_audit WHERE action IN ('approved','rejected')")).map((r) => { try { return String((typeof r.b === 'string' ? JSON.parse(r.b) : r.b).proposal_id); } catch (e) { return null; } }));
  return props.filter((p) => !done.has(String(p.id)));
}
async function decide(proposalId, decision, body, user) {
  if (!canApprove(user)) throw err(403, 'You need the "approve" pricing permission to decide rate-card changes.');
  const reason = needReason(body); const ok = decision === 'approve';
  return sequelize.transaction(async (t) => {
    const [p] = await q("SELECT * FROM rp_audit WHERE id = :i AND action IN ('proposed','proposed_new')", { i: proposalId }, t); if (!p) throw err(404, 'Proposal not found.');
    if ((await pending()).every((x) => String(x.id) !== String(p.id))) throw err(409, 'This proposal was already decided.');
    const parse = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch (e) { return {}; } };
    const [cur] = await q('SELECT * FROM rp_rates WHERE id = :i', { i: p.row_id }, t); if (!cur) throw err(404, 'Row not found.');
    if (ok) {
      if (p.action === 'proposed_new') await run("UPDATE rp_rates SET status = 'Active', updated_at = :n WHERE id = :i", { n: new Date(), i: cur.id }, t);
      else { const patch = parse(p.after) || {}; delete patch.updated_at; patch.version = Number(cur.version || 1) + 1; patch.updated_at = new Date(); await run(`UPDATE rp_rates SET ${Object.keys(patch).map((c) => `${c} = :${c}`).join(', ')} WHERE id = :__id`, { ...patch, __id: cur.id }, t); }
    } else if (p.action === 'proposed_new') await run("UPDATE rp_rates SET status = 'Inactive', updated_at = :n WHERE id = :i", { n: new Date(), i: cur.id }, t);
    await run('INSERT INTO rp_audit (table_name, row_id, action, user_id, reason, "before", "after", created_at) VALUES (:t,:r,:a,:u,:why,:b,:af,:n)', { t: 'rp_rates', r: cur.id, a: ok ? 'approved' : 'rejected', u: user.id || null, why: reason.slice(0, 200), b: JSON.stringify({ proposal_id: p.id }), af: null, n: new Date() }, t);
    return { proposal_id: p.id, decision: ok ? 'approved' : 'rejected' };
  });
}
async function auditLog(key, rowId) {
  const s = key ? spec(key) : null; const w = []; const rep = {}; if (s) { w.push('table_name = :t'); rep.t = s.table; } if (rowId) { w.push('row_id = :r'); rep.r = rowId; }
  return q(`SELECT a.id, a.table_name, a.row_id, a.action, a.reason, a."before", a."after", a.created_at, u.name user_name FROM rp_audit a LEFT JOIN users u ON u.id = a.user_id${w.length ? ' WHERE ' + w.join(' AND ') : ''} ORDER BY a.id DESC LIMIT 200`, rep);
}
/** Margin report (item 167): priced smart-alert offers grouped by lane or transporter, per currency (never mixed). Admin only. */
async function marginReport(by, query) {
  const lane = by !== 'transporter'; const rep = {}; const w = ["o.customer_price IS NOT NULL", "o.customer_status <> 'DECLINED'"];
  if (query && /^\d{4}-\d{2}-\d{2}$/.test(String(query.from || ''))) { w.push('o.created_at >= :f'); rep.f = query.from; }
  if (query && /^\d{4}-\d{2}-\d{2}$/.test(String(query.to || ''))) { w.push('o.created_at < :t'); rep.t = new Date(Date.parse(query.to) + 86400000).toISOString().slice(0, 10); }
  const key = lane ? "COALESCE(b.origin,'?') || ' → ' || COALESCE(b.destination,'?')" : "COALESCE(t.name,'Unassigned')";
  const rows = await q(`SELECT ${key} AS grp, o.currency AS currency, COUNT(*) AS offers, SUM(o.customer_price) AS revenue, SUM(o.transporter_payout) AS payout, SUM(o.margin_amount) AS margin FROM booking_offers o JOIN bookings b ON b.id = o.booking_id LEFT JOIN transporters t ON t.id = o.transporter_id WHERE ${w.join(' AND ')} GROUP BY ${key}, o.currency ORDER BY SUM(o.margin_amount) DESC`, rep);
  return rows.map((r) => { const rev = Number(r.revenue) || 0; const m = Number(r.margin) || 0; return { group: r.grp, currency: r.currency, offers: Number(r.offers), revenue: +rev.toFixed(2), payout: +(Number(r.payout) || 0).toFixed(2), margin: +m.toFixed(2), margin_pct: rev ? +(m / rev * 100).toFixed(2) : null }; });
}
module.exports = { pending, decide, marginReport, TABLES, meta, list, create, update, remove, auditLog };
