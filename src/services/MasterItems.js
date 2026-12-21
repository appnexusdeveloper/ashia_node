'use strict';
/** Typed master data: service categories, cargo types, vehicle types. Active rows are pushed into the shared BookingConfig lists so booking/pricing validation follows the DB. */
const { sequelize } = require('../models');
const BC = require('../support/BookingConfig');
const { HttpError } = require('../utils/HttpError');

const MODES = ['Road', 'Rail', 'Sea', 'Air'];
const f = (key, label, type, o = {}) => ({ key, label, type, ...o });
const TYPES = {
  'service-categories': { type: 'service_category', title: 'Service Category', fields: [
    f('service_type', 'Service type', 'select', { options: ['Domestic Logistics', 'International Logistics', 'Freight Forwarding', 'Air Freight', 'Sea Freight', 'Road Freight', 'Warehousing'], required: true }),
    f('applicability', 'Applicability', 'select', { options: ['Domestic', 'International', 'Both'], required: true }),
    f('transport_modes', 'Transport modes', 'multi', { options: MODES }), f('cargo_types', 'Cargo types', 'multi', { optionsFrom: 'cargo_type' }),
    f('parent', 'Parent category (optional, makes this a sub-category)', 'select', { optionsFrom: 'service_category' }),
    f('description', 'Description', 'textarea'),
  ] },
  'cargo-types': { type: 'cargo_type', title: 'Cargo Type', fields: [
    f('classification', 'Classification', 'select', { options: ['general', 'special'], required: true }),
    f('hazardous', 'Hazardous', 'bool'), f('temperature_controlled', 'Temperature-controlled', 'bool'), f('fragile', 'Fragile', 'bool'), f('perishable', 'Perishable', 'bool'),
    f('restricted', 'Restricted (not bookable)', 'bool'), f('transport_modes', 'Transport modes', 'multi', { options: MODES }),
    f('handling', 'Special handling instructions', 'textarea'), f('description', 'Description', 'textarea'),
  ] },
  'vehicle-types': { type: 'vehicle_type', title: 'Vehicle Type', fields: [
    f('category', 'Vehicle category', 'select', { options: ['Truck', 'Trailer', 'Van', 'Tanker', 'Container Carrier', 'Other'], required: true }),
    f('transport_mode', 'Transport mode', 'select', { options: MODES, required: true }),
    f('max_weight', 'Max weight capacity', 'number', { min: 0.001, required: true }), f('weight_unit', 'Weight unit', 'select', { options: ['kg', 't', 'lb'], required: true }),
    f('volume', 'Volume capacity', 'number', { min: 0 }), f('volume_unit', 'Volume unit', 'select', { options: ['m3', 'ft3', 'L'] }),
    f('max_length', 'Max length (m)', 'number', { min: 0 }), f('max_width', 'Max width (m)', 'number', { min: 0 }), f('max_height', 'Max height (m)', 'number', { min: 0 }),
    f('axles', 'Axles', 'number', { min: 1, int: true }), f('fuel_type', 'Fuel type', 'select', { options: ['Diesel', 'Petrol', 'Electric', 'CNG', 'Hybrid', 'N/A'] }),
    f('temperature_controlled', 'Temperature-controlled', 'bool'), f('equipment', 'Special equipment', 'text'), f('description', 'Description', 'textarea'),
  ] },
};
const COUNTRY = f('country', 'Country (ISO-2)', 'country', { required: true });
TYPES['tax-vat'] = { type: 'tax_rule', title: 'Tax Rule', fields: [
  COUNTRY, f('state', 'State / Region code (optional)', 'text'),
  f('tax_type', 'Tax type', 'select', { options: ['VAT', 'GST', 'Sales Tax', 'Withholding', 'Customs Duty', 'Other'], required: true }),
  f('amount_type', 'Tax basis', 'select', { options: ['Percentage', 'Fixed amount'], required: true }),
  f('rate', 'Rate (%) — for Percentage', 'number', { min: 0, max: 100 }), f('fixed_amount', 'Fixed amount (in the document currency) — for Fixed amount', 'number', { min: 0 }),
  f('calc_method', 'Calculation method', 'select', { options: ['On subtotal', 'On subtotal after discount'], required: true }),
  f('inclusive', 'Tax inclusive in price', 'bool'), f('registration_ref', 'Tax registration reference', 'text'),
  f('service_categories', 'Applicable service categories (none = all)', 'multi', { optionsFrom: 'service_category' }), f('transport_modes', 'Applicable transport modes (none = all)', 'multi', { options: MODES }),
  f('effective_from', 'Effective from', 'date', { required: true }), f('effective_until', 'Effective until (optional)', 'date'),
], check: 'tax' };
TYPES['document-rules'] = { type: 'document_type', title: 'Document Type', fields: [
  f('category', 'Document category', 'select', { options: ['Commercial', 'Customs', 'Transport', 'Identity / KYC', 'Insurance', 'Safety / Dangerous goods', 'Other'], required: true }),
  f('country', 'Applicable country (ISO-2, blank = all)', 'country'), f('service_categories', 'Applicable service categories (none = all)', 'multi', { optionsFrom: 'service_category' }),
  f('cargo_classification', 'Applicable cargo classification', 'select', { options: ['any', 'general', 'special'] }), f('transport_modes', 'Applicable transport modes (none = all)', 'multi', { options: MODES }),
  f('mandatory', 'Mandatory', 'bool'), f('expiry_tracking', 'Track expiry', 'bool'), f('validity_days', 'Validity (days)', 'number', { min: 1, int: true }),
  f('formats', 'Accepted formats (comma separated)', 'text'), f('max_size_mb', 'Max file size (MB)', 'number', { min: 0.1 }), f('verification', 'Requires verification', 'bool'), f('description', 'Description', 'textarea'),
  f('effective_from', 'Rule effective from', 'date'), f('effective_until', 'Rule effective until', 'date'),
] };
TYPES['country-partners'] = { type: 'partner_option', title: 'Country Partner Option', autoName: true, fields: [
  COUNTRY, f('partner_id', 'Partner (existing transporter ID)', 'partner', { required: true }),
  f('partner_type', 'Partner type', 'select', { options: ['Transporter', 'Freight Forwarder', 'Customs Broker', 'Warehouse Partner', 'Delivery Partner', 'International Agent'], required: true }),
  f('service_categories', 'Supported service categories (none = all)', 'multi', { optionsFrom: 'service_category' }), f('transport_modes', 'Supported transport modes (none = all)', 'multi', { options: MODES }),
  f('regions', 'Supported regions (comma separated)', 'text'), f('priority', 'Priority (1 = first)', 'number', { min: 1, int: true }),
  f('effective_from', 'Effective from', 'date', { required: true }), f('effective_until', 'Effective until', 'date'), f('notes', 'Additional configuration', 'textarea'),
] };
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const parse = (r) => { let a = {}; try { a = JSON.parse(r.attrs || '{}'); } catch (e) { /* keep empty */ } return { ...r, is_system: !!r.is_system, attrs: a }; };
const spec = (slug) => { const s = TYPES[slug]; if (!s) throw new HttpError(404, 'Unknown master data type.'); return s; };
const toBool = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';

function validate(s, b) {
  const errors = {}; const attrs = {};
  if (!String(b.name || '').trim()) errors.name = 'Name is required.';
  for (const fd of s.fields) {
    let v = b[fd.key];
    if (fd.type === 'bool') { attrs[fd.key] = toBool(v); continue; }
    if (fd.type === 'multi') { v = Array.isArray(v) ? v : (v ? [v] : []); if (fd.options) v = v.filter((x) => fd.options.includes(x)); attrs[fd.key] = v.map(String); continue; }
    v = v == null ? '' : String(v).trim();
    if (!v) { if (fd.required) errors[fd.key] = `${fd.label} is required.`; attrs[fd.key] = ''; continue; }
    if (fd.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) errors[fd.key] = fd.label + ' must be a date (YYYY-MM-DD).';
    if (fd.type === 'country') { const c = require('./Locations').resolveCountry(v); if (!c) errors[fd.key] = 'Unknown country.'; else v = c.code; }
    if (fd.type === 'partner' && !/^\d+$/.test(v)) errors[fd.key] = 'Select an existing partner.';
    if (fd.type === 'select' && fd.options && !fd.options.includes(v)) errors[fd.key] = `Invalid ${fd.label.toLowerCase()}.`;
    if (fd.type === 'number') { const n = Number(v); if (!Number.isFinite(n) || n < (fd.min || 0) || (fd.max != null && n > fd.max) || (fd.int && !Number.isInteger(n))) errors[fd.key] = `${fd.label} must be a valid ${fd.int ? 'whole ' : ''}number${fd.min ? ' ≥ ' + fd.min : ''}.`; else v = n; }
    attrs[fd.key] = v;
  }
  return { errors, attrs };
}
const fail = (errors) => { const e = new HttpError(422, Object.values(errors)[0]); e.errors = errors; return e; };

async function list(slug, { search, status, page = 1, per = 20, sort = '', dir = 'desc' } = {}) {
  const s = spec(slug); const w = ['type = :t']; const r = { t: s.type };
  if (status === 'Active' || status === 'Disabled') { w.push('status = :st'); r.st = status; }
  if (search) { w.push('(LOWER(name) LIKE :s OR LOWER(code) LIKE :s)'); r.s = `%${String(search).toLowerCase()}%`; }
  const col = ['name', 'code', 'status', 'sort', 'created_at', 'updated_at'].includes(sort) ? sort : null; const p = Math.max(1, Number(page) || 1); const pp = Math.min(100, Math.max(1, Number(per) || 20));
  const [{ n }] = await q(`SELECT COUNT(*) n FROM master_items WHERE ${w.join(' AND ')}`, r);
  const rows = (await q(`SELECT * FROM master_items WHERE ${w.join(' AND ')} ORDER BY ${col ? col + ' ' + (dir === 'asc' ? 'ASC' : 'DESC') + ', id DESC' : 'id DESC'} LIMIT ${pp} OFFSET ${(p - 1) * pp}`, r)).map(parse);
  const [k] = await q("SELECT COUNT(*) total, SUM(CASE WHEN status='Active' THEN 1 ELSE 0 END) active FROM master_items WHERE type = :t", { t: s.type });
  return { rows, total: Number(n), page: p, per: pp, kpi: { total: Number(k.total), active: Number(k.active || 0) } };
}
async function get(slug, id) { const s = spec(slug); const [r] = await q('SELECT * FROM master_items WHERE id = :id AND type = :t', { id: Number(id) || 0, t: s.type }); if (!r) throw new HttpError(404, 'Record not found.'); return parse(r); }
async function history(id) { return q('SELECT action, old_value, new_value, user_id, created_at FROM master_item_audit WHERE item_id = :id ORDER BY id DESC LIMIT 50', { id: Number(id) }); }
const audit = (id, type, action, o, n, user) => run('INSERT INTO master_item_audit (item_id, type, action, old_value, new_value, user_id, created_at, updated_at) VALUES (:id,:type,:action,:o,:n,:u,:now,:now)', { id, type, action, o: o ? JSON.stringify(o) : null, n: n ? JSON.stringify(n) : null, u: user || null, now: new Date() });
const codeOf = (n) => String(n).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);

async function save(slug, b, user) {
  const s = spec(slug);
  if (s.autoName) { const pid = Number(b.partner_id) || 0; const [p] = pid ? await q('SELECT id, name FROM transporters WHERE id = :id AND deleted_at IS NULL', { id: pid }) : []; if (!p) throw fail({ partner_id: 'Select an existing partner.' }); const cc = require('./Locations').resolveCountry(b.country); b = { ...b, name: (cc ? cc.code : '') + ' · ' + p.name }; }
  const { errors, attrs } = validate(s, b); if (Object.keys(errors).length) throw fail(errors);
  const name = String(b.name).trim().slice(0, 120); const id = Number(b.id) || 0; const now = new Date();
  const status = b.status === 'Disabled' ? 'Disabled' : 'Active'; const sort = Number.isFinite(Number(b.sort)) && b.sort !== '' && b.sort != null ? Math.trunc(Number(b.sort)) : 0;
  return sequelize.transaction(async (transaction) => {
    const old = id ? (await sequelize.query('SELECT * FROM master_items WHERE id = :id AND type = :t', { replacements: { id, t: s.type }, type: 'SELECT', transaction }))[0] : null;
    if (id && !old) throw new HttpError(404, 'Record not found.');
    const code = id ? old.code : (String(b.code || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 40) || codeOf(name));
    if (!code) throw fail({ code: 'Code is required.' });
    const dup = await sequelize.query('SELECT id FROM master_items WHERE type = :t AND id <> :id AND (code = :code OR LOWER(name) = :nm)', { replacements: { t: s.type, id, code, nm: name.toLowerCase() }, type: 'SELECT', transaction });
    if (dup.length) throw new HttpError(409, `A ${s.title.toLowerCase()} with this name or code already exists.`);
    if (old && old.is_system && old.name !== name) throw fail({ name: 'Built-in items cannot be renamed (booking rules depend on the name).' });
    if (old && old.is_system && status === 'Disabled') throw fail({ status: 'Built-in items cannot be deactivated.' });
    if (s.type === 'vehicle_type' && attrs.max_weight && attrs.volume !== '' && attrs.volume !== undefined && Number(attrs.volume) < 0) throw fail({ volume: 'Volume must be positive.' });
    if (attrs.effective_from && attrs.effective_until && attrs.effective_until < attrs.effective_from) throw fail({ effective_until: 'Effective until must not be before effective from.' });
    if (s.type === 'service_category' && attrs.parent) {
      const all = (await sequelize.query("SELECT id, name, attrs FROM master_items WHERE type = 'service_category'", { type: 'SELECT', transaction })).map(parse);
      const byName = new Map(all.map((x) => [x.name.toLowerCase(), x]));
      if (!byName.has(String(attrs.parent).toLowerCase())) throw fail({ parent: 'Parent category does not exist.' });
      if (String(attrs.parent).toLowerCase() === name.toLowerCase()) throw fail({ parent: 'A category cannot be its own parent.' });
      let cur = byName.get(String(attrs.parent).toLowerCase()); let hops = 0;
      while (cur && cur.attrs.parent && hops++ < 20) { if (String(cur.attrs.parent).toLowerCase() === name.toLowerCase()) throw fail({ parent: 'This parent would create a loop.' }); cur = byName.get(String(cur.attrs.parent).toLowerCase()); }
    }
    if (s.check === 'tax') {
      const fixed = attrs.amount_type === 'Fixed amount';
      if (fixed && !(Number(attrs.fixed_amount) > 0)) throw fail({ fixed_amount: 'Enter a fixed amount greater than 0.' });
      if (!fixed && (attrs.rate === '' || attrs.rate == null || isNaN(Number(attrs.rate)))) throw fail({ rate: 'Enter a rate between 0 and 100.' });
    }
    if (s.check === 'tax' && status === 'Active') {
      const others = (await sequelize.query("SELECT * FROM master_items WHERE type = 'tax_rule' AND status = 'Active' AND id <> :id", { replacements: { id }, type: 'SELECT', transaction })).map(parse);
      const ov = (a, b) => (a || []).length === 0 || (b || []).length === 0 || a.some((x) => b.includes(x));
      const clash = others.find((o) => o.attrs.country === attrs.country && (o.attrs.state || '') === (attrs.state || '') && o.attrs.tax_type === attrs.tax_type && ov(o.attrs.service_categories, attrs.service_categories) && ov(o.attrs.transport_modes, attrs.transport_modes)
        && (o.attrs.effective_until || '9999-12-31') >= attrs.effective_from && (attrs.effective_until || '9999-12-31') >= o.attrs.effective_from);
      if (clash) throw new HttpError(409, 'Overlaps with active tax rule "' + clash.name + '" (same country/type/scope and dates). Set an effective-until date on it first.');
    }
    let outId = id;
    if (id) await sequelize.query('UPDATE master_items SET name=:name, attrs=:attrs, status=:status, sort=:sort, updated_at=:now WHERE id=:id', { replacements: { name, attrs: JSON.stringify(attrs), status, sort, now, id }, transaction });
    else { await sequelize.query('INSERT INTO master_items (type, code, name, attrs, status, sort, is_system, created_at, updated_at) VALUES (:t,:code,:name,:attrs,:status,:sort,:sys,:now,:now)', { replacements: { t: s.type, code, name, attrs: JSON.stringify(attrs), status, sort, sys: false, now }, transaction }); outId = (await sequelize.query('SELECT id FROM master_items WHERE type=:t AND code=:code', { replacements: { t: s.type, code }, type: 'SELECT', transaction }))[0].id; }
    await sequelize.query('INSERT INTO master_item_audit (item_id, type, action, old_value, new_value, user_id, created_at, updated_at) VALUES (:id,:type,:action,:o,:n,:u,:now,:now)', { replacements: { id: outId, type: s.type, action: id ? 'update' : 'create', o: old ? old.attrs : null, n: JSON.stringify({ name, status, ...attrs }), u: user || null, now }, transaction });
    return { id: outId };
  }).then(async (r) => { await sync(); return r; });
}
async function toggle(slug, id, user) {
  const r = await get(slug, id); if (r.is_system) throw new HttpError(422, 'Built-in items cannot be deactivated.');
  const next = r.status === 'Active' ? 'Disabled' : 'Active'; await run('UPDATE master_items SET status=:n, updated_at=:now WHERE id=:id', { n: next, now: new Date(), id: r.id });
  await audit(r.id, r.type, next === 'Active' ? 'activate' : 'deactivate', { status: r.status }, { status: next }, user); await sync(); return { status: next };
}
/** Hard delete only for non-system items. Booking rows store names as text, so history is unaffected; we still soft-block removal of built-ins. */
async function remove(slug, id, user) {
  const r = await get(slug, id); if (r.is_system) throw new HttpError(422, 'Built-in items cannot be deleted; deactivate custom items instead.');
  await run('UPDATE master_items SET status = :s, updated_at = :now WHERE id = :id', { s: 'Disabled', now: new Date(), id: r.id }); await audit(r.id, r.type, 'deactivate', r.attrs, null, user); await sync(); return { status: 'Disabled' };
}

/** Tax rule effective on a date for a country/service/mode. Returns { rate, rule_id, name, inclusive } or null (caller falls back to its default). */
async function taxFor({ country = 'CM', state, service, mode, date, taxType } = {}) {
  const d = String(date || new Date().toISOString()).slice(0, 10); const c = require('./Locations').resolveCountry(country); if (!c) return null;
  const sv = String(service || '').toLowerCase();
  const rules = (await q("SELECT * FROM master_items WHERE type = 'tax_rule' AND status = 'Active'")).map(parse).filter((r) => { const a = r.attrs;
    return a.country === c.code && (!a.state || String(a.state).toLowerCase() === String(state || '').toLowerCase()) && (!taxType || a.tax_type === taxType) && a.effective_from <= d && (!a.effective_until || a.effective_until >= d)
      && (!(a.service_categories || []).length || (a.service_categories || []).some((n) => sv && (sv.includes(n.toLowerCase()) || n.toLowerCase().includes(sv)))) && (!(a.transport_modes || []).length || !mode || a.transport_modes.includes(mode)); });
  rules.sort((a, b) => (b.attrs.state ? 1 : 0) - (a.attrs.state ? 1 : 0) || ((b.attrs.service_categories || []).length ? 1 : 0) - ((a.attrs.service_categories || []).length ? 1 : 0));
  const r = rules[0]; return r ? { rate: r.attrs.amount_type === 'Fixed amount' ? 0 : Number(r.attrs.rate || 0), fixed: r.attrs.amount_type === 'Fixed amount' ? Number(r.attrs.fixed_amount || 0) : 0, rule_id: r.id, name: r.name, inclusive: !!r.attrs.inclusive } : null;
}
/** Documents required for a booking/shipment, from active document types whose scope matches. */
async function requiredDocuments({ country, service, mode, cargo, date } = {}) {
  const d = String(date || new Date().toISOString()).slice(0, 10); const c = country ? require('./Locations').resolveCountry(country) : null; const sv = String(service || '').toLowerCase();
  const rule = cargo ? await cargoRule(cargo) : null; const cls = rule ? rule.attrs.classification : null;
  return (await q("SELECT * FROM master_items WHERE type = 'document_type' AND status = 'Active' ORDER BY sort, name")).map(parse).filter((r) => { const a = r.attrs;
    return (!a.country || (c && a.country === c.code)) && (!(a.service_categories || []).length || (sv && a.service_categories.some((n) => sv.includes(n.toLowerCase()) || n.toLowerCase().includes(sv)))) && (!(a.transport_modes || []).length || !mode || a.transport_modes.includes(mode))
      && (!a.cargo_classification || a.cargo_classification === 'any' || a.cargo_classification === cls) && (!a.effective_from || a.effective_from <= d) && (!a.effective_until || a.effective_until >= d); })
    .map((r) => ({ id: r.id, code: r.code, name: r.name, mandatory: !!r.attrs.mandatory, expiry_tracking: !!r.attrs.expiry_tracking, validity_days: r.attrs.validity_days || null, formats: r.attrs.formats || '', max_size_mb: r.attrs.max_size_mb || null, verification: !!r.attrs.verification }));
}
/** Missing mandatory docs given the names already uploaded. */
async function missingDocuments(scope, uploadedNames = []) { const have = new Set(uploadedNames.map((n) => String(n).toLowerCase())); return (await requiredDocuments(scope)).filter((d) => d.mandatory && !have.has(d.name.toLowerCase())); }
/** Active partners eligible in a country for a service/mode on a date, ordered by priority. */
async function eligiblePartners({ country, service, mode, date } = {}) {
  const d = String(date || new Date().toISOString()).slice(0, 10); const c = require('./Locations').resolveCountry(country); if (!c) return []; const sv = String(service || '').toLowerCase();
  const rows = (await q("SELECT * FROM master_items WHERE type = 'partner_option' AND status = 'Active'")).map(parse).filter((r) => { const a = r.attrs; return a.country === c.code && a.effective_from <= d && (!a.effective_until || a.effective_until >= d)
    && (!(a.service_categories || []).length || !sv || a.service_categories.some((n) => sv.includes(n.toLowerCase()) || n.toLowerCase().includes(sv))) && (!(a.transport_modes || []).length || !mode || a.transport_modes.includes(mode)); });
  const out = []; for (const r of rows) { const [p] = await q("SELECT id, name, code, status FROM transporters WHERE id = :id AND deleted_at IS NULL AND status = 'Active'", { id: Number(r.attrs.partner_id) }); if (p) out.push({ partner_id: p.id, name: p.name, code: p.code, partner_type: r.attrs.partner_type, priority: Number(r.attrs.priority) || 999, regions: r.attrs.regions || '' }); }
  return out.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
}
/** True when any active partner rule exists for the country (otherwise no restriction applies). */
async function hasPartnerRules(country) { const c = require('./Locations').resolveCountry(country); if (!c) return false; return (await q("SELECT * FROM master_items WHERE type = 'partner_option' AND status = 'Active'")).map(parse).some((r) => r.attrs.country === c.code); }
/** Active names of a type for dropdowns. */
async function options(type, filter = () => true) { return (await q("SELECT * FROM master_items WHERE type = :t AND status = 'Active' ORDER BY sort, name", { t: type })).map(parse).filter((r) => filter(r.attrs)).map((r) => r.name); }
/** Full cargo rule lookup by name (for compliance/booking checks). */
async function cargoRule(name) { const [r] = await q("SELECT * FROM master_items WHERE type='cargo_type' AND LOWER(name)=:n", { n: String(name || '').toLowerCase() }); return r ? parse(r) : null; }
/** Vehicle capacity in kg by type name (null if unknown). */
async function vehicleCapacityKg(name) { const [r] = await q("SELECT * FROM master_items WHERE type='vehicle_type' AND status='Active' AND LOWER(name)=:n", { n: String(name || '').toLowerCase() }); if (!r) return null; const a = parse(r).attrs; const k = { kg: 1, t: 1000, lb: 0.45359237 }[a.weight_unit] || 1; return a.max_weight ? Number(a.max_weight) * k : null; }

function replace(arr, names) { arr.splice(0, arr.length, ...names); }
/** Push active master data into the shared BookingConfig lists (in place, so every consumer sees it). */
async function sync() {
  try {
    const sc = await options('service_category'); const cargo = (await q("SELECT * FROM master_items WHERE type='cargo_type' AND status='Active' ORDER BY sort, name")).map(parse).filter((r) => !r.attrs.restricted);
    const vt = await options('vehicle_type');
    if (sc.length) replace(BC.BOOKING_TYPES, sc);
    if (cargo.length) { replace(BC.CARGO_CATEGORIES, cargo.filter((r) => r.attrs.classification !== 'special').map((r) => r.name)); replace(BC.SPECIAL_CATEGORIES, cargo.filter((r) => r.attrs.classification === 'special').map((r) => r.name)); }
    if (vt.length) replace(BC.VEHICLE_TYPES, vt);
    // Fleet registration offers the master vehicle types too (built-in fleet types are kept; existing vehicles are never changed)
    try { const VF = require('./VehicleFleet'); VF.__baseTypes = VF.__baseTypes || VF.TYPES.slice(); const base = VF.__baseTypes.filter((x) => x !== 'Other'); const extra = vt.filter((n) => !base.some((b) => b.toLowerCase() === n.toLowerCase())); VF.TYPES.splice(0, VF.TYPES.length, ...base, ...extra, 'Other'); } catch (e) { /* fleet service unavailable */ }
    const cur = (await q("SELECT code FROM currencies WHERE status = 'Active' ORDER BY code")).map((r) => r.code); if (cur.length) replace(BC.CURRENCIES, cur);
  } catch (e) { /* tables not migrated yet: keep code defaults */ }
}
module.exports = { TYPES, spec, list, get, save, toggle, remove, history, options, cargoRule, taxFor, eligiblePartners, hasPartnerRules, requiredDocuments, missingDocuments, vehicleCapacityKg, sync };
