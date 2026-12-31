'use strict';
/** Admin CRUD for cross-border master data (SRS 3): countries, border posts, corridors (ordered posts + free days / waiting rate), transfer yards, brokers, permit types, cargo rules, document requirements, Incoterms, charge types. Configuration, not code. */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
// field: [name, type, required]; types: s string, i int, d decimal, b bool, j json-array(comma list), e:a|b enum
const ENT = {
  countries: { table: 'xb_countries', label: 'Countries', key: 'code', fields: [['code', 's', 1], ['name', 's', 1], ['currency', 's', 1], ['customs_authority', 's'], ['working_week', 's'], ['public_holidays', 's'], ['languages', 's'], ['retention_days', 'i'], ['timezone', 's'], ['status', 'e:Active|Disabled']] },
  'border-posts': { table: 'xb_border_posts', label: 'Border posts', key: 'code', fields: [['code', 's', 1], ['name', 's', 1], ['country_a', 's', 1], ['country_b', 's', 1], ['opening_hours', 's'], ['typical_dwell_hours', 'i'], ['allowed_commodities', 'j'], ['allowed_vehicle_types', 'j'], ['geofence', 's'], ['contacts', 's']] },
  corridors: { table: 'xb_corridors', label: 'Corridors', key: 'code', fields: [['code', 's', 1], ['name', 's', 1], ['origin_country', 's', 1], ['destination_country', 's', 1], ['transit_countries', 's'], ['allowed_cargo', 'j'], ['typical_transit_days', 'i'], ['free_days', 'i'], ['waiting_rate', 'd'], ['waiting_currency', 's'], ['languages', 's'], ['border_post_ids', 'ids']] },
  'transfer-yards': { table: 'xb_transfer_yards', label: 'Transfer yards', fields: [['name', 's', 1], ['border_post_id', 'i'], ['city', 's'], ['operator', 's'], ['security_rating', 's'], ['relay_use', 'b']] },
  brokers: { table: 'xb_brokers', label: 'Customs offices & brokers', fields: [['name', 's', 1], ['country', 's', 1], ['border_posts', 's'], ['services', 's'], ['fee', 'd'], ['currency', 's'], ['contact', 's'], ['status', 'e:Active|Disabled']] },
  'permit-types': { table: 'xb_permit_types', label: 'Permit types', key: 'code', fields: [['code', 's', 1], ['name', 's', 1], ['issuing_country', 's'], ['applies_to', 'e:vehicle|driver|provider'], ['validity_rule', 's']] },
  'cargo-rules': { table: 'xb_cargo_rules', label: 'Cargo rules', fields: [['country', 's', 1], ['keyword', 's', 1], ['rule', 'e:prohibited|restricted'], ['direction', 'e:import|export|transit|any'], ['licence_required', 's'], ['handling', 's'], ['source', 's'], ['authority', 's'], ['effective_from', 'date'], ['effective_to', 'date'], ['last_verified_on', 'date'], ['verified_by', 's']] },
  'document-requirements': { table: 'xb_document_requirements', label: 'Document checklist', fields: [['corridor_id', 'i'], ['cargo_category', 's'], ['doc_code', 's', 1], ['name', 's', 1], ['provided_by', 's', 1], ['needed_before', 's', 1], ['reviewed_by', 's', 1], ['customer_visible', 'b'], ['mandatory', 'b'], ['source', 's'], ['authority', 's'], ['effective_from', 'date'], ['effective_to', 'date'], ['last_verified_on', 'date'], ['verified_by', 's']] },
  'vehicle-types': { table: 'xb_vehicle_types', label: 'Vehicle types', fields: [['name', 's', 1], ['truck_class', 's'], ['trailer_type', 's'], ['axles', 'i'], ['max_weight_kg', 'i'], ['cross_border_eligible', 'b'], ['active', 'b']] },
  'fx-settings': { table: 'xb_fx_settings', label: 'FX settings (per currency)', key: 'currency', fields: [['currency', 's', 1], ['rate_source', 's'], ['validity_days', 'i'], ['rounding', 'e:half_up|down|up']] },
  incoterms: { table: 'xb_incoterms', label: 'Incoterms', key: 'code', fields: [['code', 's', 1], ['name', 's', 1], ['duties_payer', 'e:shipper|consignee|customer']] },
  'charge-types': { table: 'xb_charge_types', label: 'Charge types', key: 'code', fields: [['code', 's', 1], ['name', 's', 1], ['pass_through', 'b'], ['customer_billable', 'b']] },
};
const ent = (k) => { const e = ENT[k]; if (!e) throw new HttpError(404, 'Unknown master data.'); return e; };
const meta = () => Object.entries(ENT).map(([k, e]) => ({ entity: k, label: e.label, fields: e.fields.map(([name, type, required]) => ({ name, type, required: !!required })) }));
const parse = (v) => { try { return JSON.parse(v); } catch (e) { return v; } };

async function list(k) {
  const e = ent(k); const rows = await q(`SELECT * FROM ${e.table} ORDER BY id`);
  if (k === 'corridors') for (const r of rows) r.border_post_ids = (await q('SELECT border_post_id FROM xb_corridor_border_posts WHERE corridor_id = :c ORDER BY seq', { c: r.id })).map((x) => x.border_post_id);
  return rows.map((r) => { for (const [n, t] of e.fields) if (t === 'j' && r[n]) { const p = parse(r[n]); r[n] = Array.isArray(p) ? p.join(', ') : p; } return r; });
}
function clean(e, b, partial) {
  const out = {};
  for (const [n, t, req] of e.fields) {
    if (t === 'ids') continue; let v = b[n];
    if (v === undefined) { if (req && !partial) throw new HttpError(422, `${n} is required.`); continue; }
    if (v === null || v === '') { if (req) throw new HttpError(422, `${n} is required.`); out[n] = null; continue; }
    if (t === 's') { v = String(v).trim().slice(0, 255); if (['country', 'country_a', 'country_b', 'origin_country', 'destination_country', 'issuing_country'].includes(n)) v = v.toUpperCase().slice(0, 2); if (['currency', 'waiting_currency'].includes(n)) v = v.toUpperCase().slice(0, 3); if (['code'].includes(n)) v = v.toUpperCase().replace(/\s+/g, '_').slice(0, 40); }
    else if (t === 'date') { v = String(v).slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw new HttpError(422, `${n} must be a date (YYYY-MM-DD).`); }
    else if (t === 'i') { v = Number(v); if (!Number.isInteger(v) || v < 0) throw new HttpError(422, `${n} must be a whole number.`); }
    else if (t === 'd') { v = String(v); if (!/^\d+(\.\d{1,2})?$/.test(v)) throw new HttpError(422, `${n} must be a non-negative amount.`); }
    else if (t === 'b') v = v === true || v === 'true' || v === 1 || v === '1';
    else if (t === 'j') v = JSON.stringify(Array.isArray(v) ? v : String(v).split(',').map((x) => x.trim()).filter(Boolean));
    else if (t.startsWith('e:')) { if (!t.slice(2).split('|').includes(v)) throw new HttpError(422, `${n} must be one of: ${t.slice(2).split('|').join(', ')}.`); }
    out[n] = v;
  }
  return out;
}
async function setPosts(corridorId, ids) {
  ids = [].concat(ids || []).map(Number).filter(Boolean); await run('DELETE FROM xb_corridor_border_posts WHERE corridor_id = :c', { c: corridorId });
  for (let i = 0; i < ids.length; i++) { if (!(await q('SELECT 1 FROM xb_border_posts WHERE id = :i', { i: ids[i] })).length) throw new HttpError(422, `Unknown border post ${ids[i]}.`); await run('INSERT INTO xb_corridor_border_posts (corridor_id, border_post_id, seq, created_at, updated_at) VALUES (:c,:p,:s,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { c: corridorId, p: ids[i], s: i + 1 }); }
}
async function save(k, id, b) {
  const e = ent(k); const d = clean(e, b || {}, !!id); const cols = Object.keys(d);
  if (k === 'corridors' && d.origin_country && d.origin_country === d.destination_country) throw new HttpError(422, 'A cross-border corridor needs two different countries.');
  try {
    if (id) { if (!(await q(`SELECT 1 FROM ${e.table} WHERE id = :i`, { i: id })).length) throw new HttpError(404, 'Record not found.'); if (cols.length) await run(`UPDATE ${e.table} SET ${cols.map((c) => `${c} = :${c}`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = :id`, { ...d, id }); }
    else { await run(`INSERT INTO ${e.table} (${cols.join(', ')}, created_at, updated_at) VALUES (${cols.map((c) => ':' + c).join(', ')}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`, d); id = (await q(`SELECT MAX(id) AS id FROM ${e.table}`))[0].id; }
  } catch (x) { if (x instanceof HttpError) throw x; if (/unique/i.test(x.message)) throw new HttpError(409, 'That code already exists.'); throw x; }
  if (k === 'corridors' && (b || {}).border_post_ids !== undefined) await setPosts(id, b.border_post_ids);
  return (await list(k)).find((r) => String(r.id) === String(id));
}
async function remove(k, id) {
  const e = ent(k);
  const used = { 'border-posts': ['xb_corridor_border_posts', 'border_post_id'], corridors: ['xb_provider_corridors', 'corridor_id'], 'permit-types': ['xb_provider_permits', 'permit_type_id'] }[k];
  if (used && (await q(`SELECT 1 FROM ${used[0]} WHERE ${used[1]} = :i LIMIT 1`, { i: id })).length) throw new HttpError(409, 'In use; suspend or disable it instead of deleting.');
  if (k === 'corridors' && (await q('SELECT 1 FROM bookings WHERE corridor_id = :i LIMIT 1', { i: id })).length) throw new HttpError(409, 'Bookings exist on this corridor; suspend it instead of deleting.');
  if (k === 'corridors') await run('DELETE FROM xb_corridor_border_posts WHERE corridor_id = :i', { i: id });
  await run(`DELETE FROM ${e.table} WHERE id = :i`, { i: id }); return { deleted: Number(id) };
}
module.exports = { meta, list, save, remove };
