'use strict';
/**
 * Fleet & Vehicles. One master record (`vehicles`); ownership, assignments, documents, maintenance (maintenance_orders), fuel (fuel_logs),
 * expenses, status history and audit are historical child rows keyed by the same vehicle id. Eligibility is computed here and enforced
 * by Dispatch (vehicleCheck) and by the assignment endpoints. Nothing is invented: metrics are null when no source records exist.
 */
const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
const { sequelize } = require('../models');
const FP = require('./FleetPartners');
const { HttpError } = require('../utils/HttpError');

const { q, one, run, audit } = FP;
const ts = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const today = () => new Date().toISOString().slice(0, 10);
const inDays = (n, from) => new Date((from ? Date.parse(from) : Date.now()) + n * 864e5).toISOString().slice(0, 10);
const ymd = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const nz = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());
const dateOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !Number.isNaN(Date.parse(v));
const r2 = (n) => Math.round(n * 100) / 100;
const invalid = (errors, msg) => { const e = new HttpError(422, msg || 'Please correct the highlighted fields.'); e.errors = errors; return e; };
const bad = (m, s = 422) => { throw new HttpError(s, m); };
const like = (s) => `%${String(s).toLowerCase().replace(/[%_\\]/g, '')}%`;
const cntOf = async (sql, r, t) => num((await one(sql, r, t) || {}).n);
const uid = (p) => p + '-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
const insert = async (table, row, t) => {
  const k = Object.keys(row); await run(`INSERT INTO ${table} (${k.join(',')}) VALUES (${k.map((x) => ':' + x).join(',')})`, row, t);
  return num((await one('SELECT MAX(id) AS n FROM ' + table, {}, t)).n);
};
const update = (table, id, row, t) => { const k = Object.keys(row); return run(`UPDATE ${table} SET ${k.map((x) => `${x}=:${x}`).join(',')} WHERE id=:__id`, { ...row, __id: id }, t); };
const tx = (fn) => sequelize.transaction(fn);
const lock = async (t, id) => { if (sequelize.getDialect() === 'postgres') await run('SELECT id FROM vehicles WHERE id=:id FOR UPDATE', { id }, t); };
const pg = (qs, d = 20) => ({ page: Math.max(1, num(qs.page, 1)), size: Math.min(200, Math.max(1, num(qs.size, d))) });
const truthy = (x) => x === true || x === 'true' || x === '1' || x === 1 || x === 'on';
const UP = path.join(__dirname, '../../storage/uploads/vehicles');
const MIME = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

const V = {
  CATEGORIES: ['Truck', 'Heavy Truck', 'Light Commercial Vehicle', 'Trailer', 'Container Truck', 'Refrigerated Truck', 'Tanker', 'Pickup', 'Van', 'Bus', 'Specialized Transport Vehicle'],
  TYPES: ['Flatbed 40T', 'Reefer 20T', 'Tanker', 'Box Truck', 'Container Carrier', 'Tipper', 'Lowbed', 'Pickup', 'Van', 'Bus', 'Other'],
  FUEL: ['Diesel', 'Petrol', 'CNG', 'LNG', 'Electric Charging', 'Other'],
  TRANSMISSION: ['Manual', 'Automatic', 'Semi-automatic'],
  STATUSES: ['Pending Registration', 'Under Verification', 'Active', 'Available', 'Assigned', 'On Trip', 'Under Maintenance', 'Compliance Hold', 'Suspended', 'Inactive', 'Retired'],
  OWNERSHIP: ['Company Owned', 'Transporter Owned', 'Leased', 'Rented', 'Third-Party Owned'],
  ASSIGN_TYPES: ['Permanent Assignment', 'Temporary Assignment', 'Trip-Based Assignment', 'Branch Assignment', 'Transporter Assignment'],
  DOC_TYPES: {
    Registration: ['Vehicle Registration Certificate', 'Registration Renewal', 'Ownership Transfer Documents'],
    Insurance: ['Vehicle Insurance Policy', 'Third-Party Insurance', 'Comprehensive Insurance', 'Insurance Renewal'],
    Compliance: ['Fitness Certificate', 'Pollution Under Control Certificate', 'National Permit', 'State Permit', 'Road Tax', 'Other Applicable Permits'],
  },
  MAINT_CATEGORIES: ['Preventive Maintenance', 'Corrective Maintenance', 'Emergency Repairs', 'Scheduled Servicing', 'Vehicle Inspection', 'Tyre Replacement', 'Engine Repair', 'Brake Maintenance', 'Battery Replacement'],
  MAINT_STATUSES: ['Scheduled', 'Pending', 'In Progress', 'Waiting for Parts', 'Completed', 'Cancelled'],
  EXPENSE_CATEGORIES: ['Fuel', 'Charging', 'Maintenance', 'Repairs', 'Tolls', 'Parking', 'Permits', 'Insurance', 'Vehicle Tax', 'Other Operating Expenses'],
  PAYMENT: ['Cash', 'Card', 'Fuel Card', 'Bank Transfer', 'Mobile Money', 'Credit Account'],
  CRITICAL: ['Emergency Repairs', 'Engine Repair', 'Brake Maintenance', 'Corrective Maintenance'],
  APPROVERS: ['super_admin', 'operations_manager'], FINANCE: ['super_admin', 'operations_manager', 'finance_manager'],
  INSURANCE_TYPES: ['Vehicle Insurance Policy', 'Third-Party Insurance', 'Comprehensive Insurance', 'Insurance Renewal'],
  BLOCKED: ['pending registration', 'under verification', 'under maintenance', 'maintenance', 'compliance hold', 'suspended', 'inactive', 'retired', 'blocked'],
  MANUFACTURERS: { 'Mercedes-Benz': ['Actros', 'Arocs', 'Atego', 'Sprinter'], Volvo: ['FH', 'FM', 'FMX'], Scania: ['R-series', 'G-series', 'P-series'], MAN: ['TGS', 'TGX', 'TGL'], Isuzu: ['NPR', 'FVR', 'D-Max'], Toyota: ['Hilux', 'Hiace', 'Land Cruiser'], Hyundai: ['HD78', 'Mighty', 'H100'], Iveco: ['Stralis', 'Daily', 'Eurocargo'], Renault: ['Premium', 'Kerax', 'Master'], Tata: ['Prima', 'LPT', 'Ace'], Other: ['Other'] },
  COUNTRIES: ['Cameroon', 'Gabon', 'Central African Republic', 'Chad', 'Congo', 'Equatorial Guinea', 'Nigeria', 'Other'],
  // Base compliance per category; override via portal_settings 'fleet.compliance_rules' = {"<category>":["Fitness Certificate",...],"default":[...]}
  RULES: { default: ['Insurance', 'Fitness Certificate'], 'Heavy Truck': ['Insurance', 'Fitness Certificate', 'National Permit'], 'Container Truck': ['Insurance', 'Fitness Certificate', 'National Permit'], Tanker: ['Insurance', 'Fitness Certificate', 'National Permit'], 'Specialized Transport Vehicle': ['Insurance', 'Fitness Certificate', 'National Permit'] },
};

V.rulesFor = async (category) => {
  let rules = V.RULES;
  try { const s = await one("SELECT value FROM portal_settings WHERE key='fleet.compliance_rules'"); if (s && s.value) rules = { ...rules, ...(typeof s.value === 'string' ? JSON.parse(s.value) : s.value) }; } catch (e) { /* default rules */ }
  return rules[category] || rules.default;
};

const scope = (user, w, r, a = 'v') => { if (user && user.transporter_id) { w.push(`${a}.transporter_id = :scopeTr`); r.scopeTr = user.transporter_id; } if (user && user.branch_id) { w.push(`${a}.branch_id = :scopeBr`); r.scopeBr = user.branch_id; } };
const EVENTS = { registered: ['Vehicle Registration', 'info'], approved: ['Vehicle Approval', 'info'], assigned_driver: ['Vehicle Assignment', 'info'], assigned_branch: ['Vehicle Assignment', 'info'], assigned_transporter: ['Vehicle Assignment', 'info'], assignment_reassigned: ['Vehicle Reassignment', 'warning'], suspend: ['Vehicle Suspension', 'critical'], compliance_hold: ['Compliance Hold', 'critical'], maintenance_completed: ['Maintenance Completion', 'info'] };
const notify = async (type, title, body, vehicleId, severity, dedupe, t) => {
  if (dedupe && await one('SELECT id FROM fleet_notifications WHERE dedupe_key=:k', { k: dedupe }, t)) return;
  await insert('fleet_notifications', { type, severity: severity || 'info', title: String(title).slice(0, 160), body: body ? String(body).slice(0, 500) : null, vehicle_id: vehicleId || null, dedupe_key: dedupe || null, created_at: ts(), updated_at: ts() }, t);
};
const vlog = async (user, id, action, detail, t) => {
  await audit(user, 'vehicle', id, action, detail, t);
  const ev = EVENTS[action]; if (!ev) return;
  const v = await one('SELECT plate, code FROM vehicles WHERE id=:i', { i: id }, t);
  await notify(ev[0], `${ev[0]}: ${v ? v.plate : id}`, detail, id, ev[1], null, t);
};
const mustVehicle = async (id, t, user) => {
  const v = await one('SELECT * FROM vehicles WHERE id=:id AND deleted_at IS NULL', { id: num(id) }, t);
  if (!v || (user && user.transporter_id && String(v.transporter_id) !== String(user.transporter_id)) || (user && user.branch_id && String(v.branch_id) !== String(user.branch_id))) bad('Vehicle not found.', 404);
  return v;
};
const setStatus = async (v, to, reason, user, t) => {
  if (v.status === to) return;
  await update('vehicles', v.id, { status: to, updated_at: ts() }, t);
  await insert('vehicle_status_history', { vehicle_id: v.id, from_status: v.status, to_status: to, reason: reason ? String(reason).slice(0, 255) : null, user_id: user ? user.id : null, created_at: ts(), updated_at: ts() }, t);
  v.status = to;
};
const saveFile = (file, prefix) => {
  if (!file) return null;
  const ext = MIME[file.mimetype]; if (!ext) bad('Only PDF, JPG, PNG or WEBP files are accepted.');
  if (file.size > 10 * 1024 * 1024) bad('File exceeds the 10 MB limit.');
  fs.mkdirSync(UP, { recursive: true }); const name = `${prefix}-${crypto.randomBytes(8).toString('hex')}${ext}`; fs.writeFileSync(path.join(UP, name), file.buffer);
  return { name, hash: crypto.createHash('sha256').update(file.buffer).digest('hex'), original: String(file.originalname || 'file').replace(/[^\w.\- ]/g, '_').slice(0, 200), mime: file.mimetype };
};
const sendable = (name) => { const f = path.join(UP, path.basename(name || '')); if (!name || !fs.existsSync(f)) bad('File is missing from storage.', 404); return f; };

// ───────────── documents / compliance

const docStatus = (d) => {
  if (!d) return 'Not Submitted';
  if (d.status === 'Verified') { if (d.expiry_date && ymd(d.expiry_date) < today()) return 'Expired'; if (d.expiry_date && ymd(d.expiry_date) <= inDays(30)) return 'Expiring Soon'; return 'Verified'; }
  return d.status;
};
const reqMatches = (req, type) => (req === 'Insurance' ? V.INSURANCE_TYPES.includes(type) : req === type);

/** Effective compliance per requirement: verified, current document wins; legacy vehicle columns are a fallback only when no document exists. */
V.compliance = async (v, t) => {
  const docs = await q('SELECT * FROM vehicle_documents WHERE vehicle_id=:id AND is_current = :c ORDER BY id DESC', { id: v.id, c: true }, t);
  const req = await V.rulesFor(v.category);
  const items = req.map((r) => {
    const mine = docs.filter((d) => reqMatches(r, d.doc_type));
    const good = mine.filter((d) => d.status === 'Verified').sort((a, b) => String(ymd(b.expiry_date) || '9999').localeCompare(String(ymd(a.expiry_date) || '9999')))[0];
    const pick = good || mine[0] || null; let status = docStatus(pick); let expiry = pick ? ymd(pick.expiry_date) : null; let legacy = false;
    if (!pick) {
      const col = r === 'Insurance' ? v.insurance_expiry : r === 'Fitness Certificate' ? v.fitness_expiry : null;
      if (col) { legacy = true; expiry = ymd(col); status = expiry < today() ? 'Expired' : expiry <= inDays(30) ? 'Expiring Soon' : 'Verified'; }
      else if (/Permit/.test(r) && String(v.permit_details || '').trim()) { legacy = true; status = 'Verified'; }
    }
    return { requirement: r, status, expiry, document_id: pick ? pick.id : null, legacy, ok: ['Verified', 'Expiring Soon'].includes(status) };
  });
  const regExpired = !!(v.reg_expiry && ymd(v.reg_expiry) < today());
  const compliant = items.every((i) => i.ok) && !regExpired;
  const expired = items.some((i) => i.status === 'Expired') || regExpired;
  return { required: items, registration_expiry: ymd(v.reg_expiry), registration_expired: regExpired, compliant, has_expired: expired, status: compliant ? (items.some((i) => i.status === 'Expiring Soon') ? 'Expiring Soon' : 'Compliant') : (expired ? 'Expired' : items.some((i) => i.status === 'Not Submitted') ? 'Not Submitted' : 'Pending') };
};

/** Keep the vehicle's legacy expiry columns (read by Dispatch) in step with verified documents. */
const syncDocs = async (id, t) => {
  const docs = await q("SELECT * FROM vehicle_documents WHERE vehicle_id=:id AND is_current=:c AND status='Verified'", { id, c: true }, t);
  const max = (f) => docs.filter(f).map((d) => ymd(d.expiry_date)).filter(Boolean).sort().pop() || null;
  const row = { updated_at: ts() };
  const ins = docs.filter((d) => V.INSURANCE_TYPES.includes(d.doc_type)); if (ins.length) { row.insurance_expiry = max((d) => V.INSURANCE_TYPES.includes(d.doc_type)); row.insurance_no = ins[0].policy_no || ins[0].doc_number || null; }
  const fit = docs.filter((d) => d.doc_type === 'Fitness Certificate'); if (fit.length) { row.fitness_expiry = max((d) => d.doc_type === 'Fitness Certificate'); row.fitness_cert = fit[0].doc_number || 'Fitness Certificate'; }
  const pol = docs.filter((d) => d.doc_type === 'Pollution Under Control Certificate'); if (pol.length) { row.pollution_expiry = max((d) => d.doc_type === 'Pollution Under Control Certificate'); row.pollution_cert = pol[0].doc_number || 'Pollution Certificate'; }
  const perm = docs.filter((d) => /Permit/.test(d.doc_type) && (!d.expiry_date || ymd(d.expiry_date) >= today())); if (perm.length) row.permit_details = perm.map((d) => `${d.doc_type}${d.doc_number ? ' ' + d.doc_number : ''}`).join('; ').slice(0, 255);
  await update('vehicles', id, row, t);
};

const effectiveCapKg = (v) => {
  if (v.payload_kg) return num(v.payload_kg);
  const m = /([\d.,]+)\s*(kgs?|tonnes?|tons?|mt|t)?/i.exec(String(v.capacity || '')); if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, '')); const u = (m[2] || '').toLowerCase(); return !u ? (n < 100 ? n * 1000 : n) : (u.startsWith('k') ? n : n * 1000);
};
const openCritical = (id, t) => cntOf("SELECT COUNT(*) n FROM maintenance_orders WHERE vehicle_id=:id AND deleted_at IS NULL AND critical=:c AND (status IN ('In Progress','Waiting for Parts') OR (status='Completed' AND cleared_at IS NULL))", { id, c: true }, t);

/** Centralised eligibility. opts: { cargoKg, endDate, vehicleType, driverId, checkJobs, t } -> { eligible, reasons[], keys[] } */
V.eligibility = async (v, opts = {}) => {
  const items = []; const add = (key, msg) => items.push({ key, msg }); const t = opts.t; const end = opts.endDate || today();
  if (v.verification_status !== 'Verified') add('verification', `Vehicle is ${v.verification_status || 'not verified'}, not verified.`);
  if (V.BLOCKED.includes(String(v.status).toLowerCase())) add('status', `Vehicle status is ${v.status}.`);
  if (v.reg_expiry && ymd(v.reg_expiry) < end) add('registration', `Registration expired on ${ymd(v.reg_expiry)}.`);
  if (!v.transporter_id && v.ownership_type !== 'Company Owned') add('ownership', 'Vehicle has no valid owner or transporter relationship.');
  const c = await V.compliance(v, t);
  for (const i of c.required) {
    const key = i.requirement === 'Insurance' ? 'insurance' : /Permit/.test(i.requirement) ? 'permit' : 'fitness';
    if (i.status === 'Not Submitted') add(key, `${i.requirement} is not recorded.`);
    else if (i.status === 'Expired' || (i.expiry && i.expiry < end)) add(key, `${i.requirement} expired or expires (${i.expiry}) before the operation ends.`);
    else if (!i.ok) add(key, `${i.requirement} is ${i.status}, not verified.`);
  }
  if (await openCritical(v.id, t)) add('maintenance', 'Vehicle has critical maintenance open or awaiting inspection clearance.');
  if (opts.cargoKg != null) { const cap = effectiveCapKg(v); if (cap == null) add('capacity', 'Vehicle payload capacity is not recorded.'); else if (cap < num(opts.cargoKg)) add('capacity', `Payload capacity ${cap} kg is below the cargo weight ${opts.cargoKg} kg.`); }
  if (opts.vehicleType && v.type && String(v.type).toLowerCase() !== String(opts.vehicleType).toLowerCase()) add('type', `Vehicle type ${v.type} does not match the required ${opts.vehicleType}.`);
  if (opts.checkJobs) { const j = await one("SELECT number FROM dispatch_jobs WHERE vehicle_id=:id AND status NOT IN ('Completed','Cancelled') LIMIT 1", { id: v.id }, t); if (j) add('conflict', `Vehicle is already allocated to dispatch job ${j.number}.`); }
  if (opts.driverId) for (const m of await V.driverReasons(opts.driverId, v, t)) add('driver', m);
  return { eligible: !items.length, reasons: items.map((x) => x.msg), keys: items.map((x) => x.key), compliance: c.status };
};
/** Reasons Dispatch does not already check itself (registration, other permits, critical maintenance, ownership). */
V.blockers = async (v, t, endDate) => { const e = await V.eligibility(v, { t, endDate }); return e.reasons.filter((m, i) => ['registration', 'maintenance', 'ownership', 'permit'].includes(e.keys[i])); };

V.driverReasons = async (driverId, v, t) => {
  const d = await one('SELECT * FROM drivers WHERE id=:id AND deleted_at IS NULL', { id: num(driverId) }, t);
  if (!d) return ['Driver not found.'];
  const why = [];
  if (['Suspended', 'Inactive'].includes(d.status)) why.push(`Driver is ${d.status}.`);
  if (d.verification_status && d.verification_status !== 'Verified') why.push(`Driver is ${d.verification_status}, not verified.`);
  if (d.licence_expiry && ymd(d.licence_expiry) < today()) why.push('Driver licence has expired.');
  if (!d.licence_type) why.push('Driver licence category is not recorded.');
  else if ((num(v.gvw) > 7500 || num(effectiveCapKg(v)) > 3500) && !/^(C|CE|C1E|D|E|HGV|HMV|HEAVY)/i.test(String(d.licence_type).trim())) why.push(`Licence category ${d.licence_type} cannot drive this vehicle.`);
  if (d.transporter_id && v.transporter_id && String(d.transporter_id) !== String(v.transporter_id)) why.push('Driver belongs to a different transporter.');
  return why;
};

// ───────────── periodic sweep: expired mandatory documents -> Compliance Hold (and back)
let lastSweep = 0;
V.sweep = async (force) => {
  if (!force && Date.now() - lastSweep < 60000) return; lastSweep = Date.now();
  const list = await q("SELECT * FROM vehicles WHERE deleted_at IS NULL AND status IN ('Available','Active','Compliance Hold') AND verification_status='Verified'");
  for (const v of list) {
    const c = await V.compliance(v);
    if (c.has_expired && v.status !== 'Compliance Hold') { await setStatus(v, 'Compliance Hold', 'Mandatory document or registration expired', null); await vlog(null, v.id, 'compliance_hold', c.status); }
    else if (c.compliant && v.status === 'Compliance Hold') { await setStatus(v, (await openCritical(v.id)) ? 'Under Maintenance' : 'Available', 'Compliance restored', null); await vlog(null, v.id, 'compliance_restored', ''); }
  }
};

const refreshMaint = async (id, user, t) => {
  const v = await one('SELECT * FROM vehicles WHERE id=:id', { id }, t); const open = await openCritical(id, t);
  if (open && ['Available', 'Active', 'Assigned', 'Compliance Hold'].includes(v.status)) await setStatus(v, 'Under Maintenance', 'Critical maintenance open', user, t);
  else if (!open && v.status === 'Under Maintenance') { const c = await V.compliance(v, t); await setStatus(v, c.compliant ? 'Available' : 'Compliance Hold', 'Maintenance cleared', user, t); }
};

// ───────────── reference
V.reference = async (user) => ({
  categories: V.CATEGORIES, types: V.TYPES, fuel: V.FUEL, transmissions: V.TRANSMISSION, statuses: V.STATUSES, ownership: V.OWNERSHIP, assignment_types: V.ASSIGN_TYPES, doc_types: V.DOC_TYPES,
  maintenance_categories: V.MAINT_CATEGORIES, maintenance_statuses: V.MAINT_STATUSES, expense_categories: V.EXPENSE_CATEGORIES, vendors: await q("SELECT id, name FROM vendors WHERE deleted_at IS NULL AND status='Active' ORDER BY name LIMIT 300"), payment_methods: V.PAYMENT, manufacturers: V.MANUFACTURERS, countries: V.COUNTRIES,
  transporters: await q(`SELECT id, code, name FROM transporters WHERE deleted_at IS NULL${user && user.transporter_id ? ' AND id=' + num(user.transporter_id) : ''} ORDER BY name`),
  branches: await q('SELECT id, name FROM branches WHERE deleted_at IS NULL ORDER BY name'),
  drivers: await q(`SELECT id, code, name, status, licence_type, transporter_id FROM drivers WHERE deleted_at IS NULL${user && user.transporter_id ? ' AND transporter_id=' + num(user.transporter_id) : ''} ORDER BY name LIMIT 1500`),
  can: { approve: V.APPROVERS.includes(user.role), finance: V.FINANCE.includes(user.role), audit: V.APPROVERS.includes(user.role), write: !['viewer', 'auditor'].includes(user.role) },
});

// ───────────── directory
const INS_SQL = `CASE WHEN v.insurance_expiry IS NULL THEN 'Not Submitted' WHEN v.insurance_expiry < :today THEN 'Expired' WHEN v.insurance_expiry <= :soon THEN 'Expiring Soon' ELSE 'Valid' END`;
const MNT_SQL = `CASE WHEN EXISTS (SELECT 1 FROM maintenance_orders m WHERE m.vehicle_id=v.id AND m.deleted_at IS NULL AND m.status IN ('In Progress','Waiting for Parts')) THEN 'Under Maintenance'
  WHEN EXISTS (SELECT 1 FROM maintenance_orders m WHERE m.vehicle_id=v.id AND m.deleted_at IS NULL AND m.status IN ('Scheduled','Pending') AND m.due_on < :today) THEN 'Overdue'
  WHEN EXISTS (SELECT 1 FROM maintenance_orders m WHERE m.vehicle_id=v.id AND m.deleted_at IS NULL AND m.status IN ('Scheduled','Pending')) THEN 'Scheduled' ELSE 'Up to Date' END`;
const SORTS = { code: 'v.code', plate: 'v.plate', type: 'v.type', year: 'v.year', status: 'v.status', manufacturer: 'v.manufacturer', id: 'v.id' };

V.where = (qs, user) => {
  const w = ['v.deleted_at IS NULL']; const r = { today: today(), soon: inDays(30) }; scope(user, w, r);
  if (qs.q) { w.push("(LOWER(v.plate) LIKE :s OR LOWER(v.code) LIKE :s OR LOWER(COALESCE(v.vehicle_name,'')) LIKE :s OR LOWER(COALESCE(v.manufacturer,'')) LIKE :s OR LOWER(COALESCE(v.model,'')) LIKE :s OR LOWER(COALESCE(v.chassis_no,'')) LIKE :s)"); r.s = like(qs.q); }
  for (const [k, c] of [['type', 'v.type'], ['category', 'v.category'], ['status', 'v.status'], ['ownership', 'v.ownership_type'], ['country', 'v.country'], ['fuel_type', 'v.fuel_type'], ['transporter_id', 'v.transporter_id'], ['branch_id', 'v.branch_id']]) if (nz(qs[k])) { w.push(`${c} = :${k}`); r[k] = qs[k]; }
  if (nz(qs.vehicle_id)) { w.push('v.id = :vid'); r.vid = num(qs.vehicle_id); }
  if (nz(qs.insurance_status)) { w.push(`${INS_SQL} = :ins`); r.ins = qs.insurance_status; }
  if (nz(qs.maintenance_status)) { w.push(`${MNT_SQL} = :mnt`); r.mnt = qs.maintenance_status; }
  if (nz(qs.from)) { w.push('v.created_at >= :from'); r.from = qs.from; } if (nz(qs.to)) { w.push('v.created_at < :to'); r.to = inDays(1, qs.to); }
  if (qs.reg_expired === '1') w.push('v.reg_expiry < :today');
  if (qs.pending_compliance === '1') w.push("v.status IN ('Compliance Hold','Pending Registration','Under Verification')");
  if (qs.group === 'active') w.push("v.status IN ('Active','Available','Assigned','On Trip')");
  return { w, r };
};

V.list = async (qs, user) => {
  await V.sweep(); await require('./PartnerAppAdmin').healVehicles(); const { page, size } = pg(qs); const { w, r } = V.where(qs, user);
  const order = (SORTS[qs.sort] || 'v.id') + (String(qs.dir).toLowerCase() === 'asc' ? ' ASC' : ' DESC');
  const total = await cntOf(`SELECT COUNT(*) n FROM vehicles v WHERE ${w.join(' AND ')}`, r);
  const rows = await q(`SELECT v.id, v.code, v.plate, v.vehicle_name, v.type, v.category, v.manufacturer, v.model, v.year, v.status, v.verification_status, v.ownership_type, v.owner_name, v.transporter_id, t.name transporter_name,
    v.branch_id, v.country, v.fuel_type, v.current_odometer, v.insurance_expiry, v.reg_expiry, ${INS_SQL} insurance_status, ${MNT_SQL} maintenance_status,
    (SELECT d.name FROM drivers d WHERE d.id = v.driver_pick) driver_name
    FROM (SELECT x.*, (SELECT a.driver_id FROM vehicle_assignments a WHERE a.vehicle_id=x.id AND a.kind='driver' AND a.status='Active' ORDER BY a.id DESC LIMIT 1) driver_pick FROM vehicles x) v
    LEFT JOIN transporters t ON t.id = v.transporter_id WHERE ${w.join(' AND ')} ORDER BY ${order} LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  const gps = await q("SELECT vehicle_id, last_seen_at, last_latitude, last_longitude FROM driver_gps_devices WHERE deleted_at IS NULL AND vehicle_id IS NOT NULL AND status='Active' AND last_latitude IS NOT NULL");
  for (const x of rows) { x.insurance_expiry = ymd(x.insurance_expiry); x.reg_expiry = ymd(x.reg_expiry); const g = gps.find((l) => String(l.vehicle_id) === String(x.id)); x.gps_location = g ? `${g.last_latitude}, ${g.last_longitude}` : null; x.gps_last_seen = g ? g.last_seen_at : null; }
  return { rows, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};

// ───────────── create / update
const clean = (b) => {
  const f = {};
  for (const k of ['plate', 'vehicle_name', 'type', 'category', 'manufacturer', 'model', 'color', 'country', 'reg_authority', 'chassis_no', 'engine_no', 'fuel_type', 'engine_capacity', 'transmission', 'dimensions', 'reg_date', 'reg_expiry', 'remarks']) if (b[k] !== undefined) f[k] = nz(b[k]);
  for (const k of ['year', 'axles', 'wheels', 'initial_odometer']) if (b[k] !== undefined) f[k] = nz(b[k]) === null ? null : Math.trunc(num(b[k], NaN));
  for (const k of ['gvw', 'nvw', 'payload_kg', 'max_load_kg']) if (b[k] !== undefined) f[k] = nz(b[k]) === null ? null : num(b[k], NaN);
  if (f.fuel_type) f.fuel_type = V.FUEL.find((o) => o.toLowerCase() === String(f.fuel_type).trim().toLowerCase()) || f.fuel_type;
  if (f.plate) f.plate = f.plate.toUpperCase().replace(/\s+/g, ' ');
  return f;
};
const validate = (f, isNew) => {
  const e = {}; const must = isNew ? ['plate', 'type', 'category', 'manufacturer', 'model', 'year', 'country', 'fuel_type', 'chassis_no', 'reg_date', 'reg_expiry'] : [];
  for (const k of must) if (f[k] === undefined || f[k] === null || f[k] === '') e[k] = 'This field is required.';
  if (f.plate && !/^[A-Z0-9][A-Z0-9 \-]{2,18}[A-Z0-9]$/.test(f.plate)) e.plate = 'Use 4-20 letters, digits, spaces or hyphens (e.g. LT-482-KD).';
  if (f.category && !V.CATEGORIES.includes(f.category)) e.category = 'Select a valid vehicle category.';
  if (f.fuel_type && !V.FUEL.includes(f.fuel_type)) e.fuel_type = 'Select a valid fuel type.';
  if (f.transmission && !V.TRANSMISSION.includes(f.transmission)) e.transmission = 'Select a valid transmission.';
  if (f.year !== undefined && f.year !== null && !(f.year >= 1980 && f.year <= new Date().getFullYear() + 1)) e.year = 'Enter a valid manufacturing year.';
  for (const k of ['reg_date', 'reg_expiry']) if (f[k] && !dateOk(f[k])) e[k] = 'Use YYYY-MM-DD.';
  if (f.reg_date && f.reg_expiry && !e.reg_date && !e.reg_expiry && f.reg_expiry < f.reg_date) e.reg_expiry = 'Expiry cannot be before the registration date.';
  for (const k of ['axles', 'wheels', 'initial_odometer', 'gvw', 'nvw', 'payload_kg', 'max_load_kg']) if (f[k] !== undefined && f[k] !== null && (Number.isNaN(f[k]) || f[k] < 0)) e[k] = 'Enter a non-negative number.';
  if (f.gvw != null && f.nvw != null && f.nvw > f.gvw) e.nvw = 'Net weight cannot exceed gross weight.';
  if (Object.keys(e).length) throw invalid(e);
};

V.save = async (b, user, id, files) => tx(async (t) => {
  const f = clean(b); validate(f, !id); let cur = null;
  if (id) { cur = await mustVehicle(id, t, user); await lock(t, cur.id); }
  const plate = f.plate || (cur && cur.plate); const country = f.country !== undefined ? f.country : (cur && cur.country);
  if (f.plate !== undefined || f.country !== undefined) {
    const dup = await one("SELECT id, code FROM vehicles WHERE UPPER(plate)=:p AND COALESCE(country,'')=:c AND id<>:id", { p: plate, c: country || '', id: cur ? cur.id : 0 }, t);
    if (dup) throw invalid({ plate: `Registration number already registered (${dup.code || 'ID ' + dup.id}).` }, 'Duplicate registration number.');
  }
  if (f.chassis_no) { const dc = await one('SELECT id FROM vehicles WHERE UPPER(chassis_no)=:c AND id<>:id AND deleted_at IS NULL', { c: f.chassis_no.toUpperCase(), id: cur ? cur.id : 0 }, t); if (dc) throw invalid({ chassis_no: 'Chassis number already belongs to another vehicle.' }, 'Duplicate chassis number.'); }
  let trId = cur ? cur.transporter_id : null;
  if (!id) {
    if (nz(b.transporter_id)) { trId = num(b.transporter_id); if (!(await one('SELECT id FROM transporters WHERE id=:i AND deleted_at IS NULL', { i: trId }, t))) throw invalid({ transporter_id: 'Select an existing transporter.' }); }
    if (user.transporter_id) trId = num(user.transporter_id);
  }
  if (f.payload_kg != null) f.capacity = `${f.payload_kg} kg`;
  const photo = files && files.photo ? files.photo : null; const cert = files && files.reg_cert ? files.reg_cert : null;
  if (photo && !/^image\//.test(photo.mimetype)) throw invalid({ photo: 'The vehicle photograph must be an image.' });
  const ph = saveFile(photo, 'photo'); const ce = saveFile(cert, 'reg_cert');
  if (id) {
    delete f.initial_odometer; // history: the initial reading is never rewritten
    if (ph) f.photo_path = ph.name; if (ce) f.reg_cert_path = ce.name;
    if (Object.keys(f).length) await update('vehicles', cur.id, { ...f, updated_at: ts() }, t);
    await vlog(user, cur.id, 'updated', Object.keys(f).join(',').slice(0, 200), t); return V.get(cur.id, user, t);
  }
  const ownType = V.OWNERSHIP.includes(b.ownership_type) ? b.ownership_type : (trId ? 'Transporter Owned' : 'Company Owned');
  const owner = trId ? (await one('SELECT name FROM transporters WHERE id=:i', { i: trId }, t)).name : (nz(b.owner_name) || 'ASHIA Logistics');
  const row = { ...f, capacity: f.capacity || null, transporter_id: trId, ownership_type: ownType, owner_name: owner, branch_id: user.branch_id ? num(user.branch_id) : nz(b.branch_id) ? num(b.branch_id) : null, status: 'Pending Registration', verification_status: 'Pending', current_odometer: f.initial_odometer || 0, initial_odometer: f.initial_odometer || 0, photo_path: ph ? ph.name : null, reg_cert_path: ce ? ce.name : null, created_by: user.id, created_at: ts(), updated_at: ts() };
  if (row.branch_id && !(await one('SELECT id FROM branches WHERE id=:i', { i: row.branch_id }, t))) throw invalid({ branch_id: 'Select an existing branch.' });
  const nid = await insert('vehicles', row, t); await update('vehicles', nid, { code: 'VEH-' + (30000 + nid) }, t);
  await insert('vehicle_ownership_records', { vehicle_id: nid, ownership_type: ownType, owner_type: trId ? 'Transporter' : 'Company', owner_name: owner, transporter_id: trId, company_name: owner, start_date: f.reg_date || today(), status: 'Active', created_by: user.id, created_at: ts(), updated_at: ts() }, t);
  await insert('vehicle_status_history', { vehicle_id: nid, from_status: null, to_status: 'Pending Registration', reason: 'Vehicle registered', user_id: user.id, created_at: ts(), updated_at: ts() }, t);
  await vlog(user, nid, 'registered', plate, t); return V.get(nid, user, t);
});

V.fileOf = async (id, kind, user) => { const v = await mustVehicle(id, null, user); return sendable(kind === 'photo' ? v.photo_path : v.reg_cert_path); };

/** Registration approval: the vehicle becomes operational only when registration and required documents are verified. */
V.activate = async (id, user) => tx(async (t) => {
  const v = await mustVehicle(id, t, user); await lock(t, v.id);
  if (!['Pending Registration', 'Under Verification'].includes(v.status)) bad(`A vehicle in status ${v.status} cannot be activated.`, 409);
  const why = []; if (v.reg_expiry && ymd(v.reg_expiry) < today()) why.push('Registration has expired.');
  if (!v.reg_cert_path && !(await cntOf("SELECT COUNT(*) n FROM vehicle_documents WHERE vehicle_id=:i AND doc_type='Vehicle Registration Certificate' AND status='Verified'", { i: v.id }, t))) why.push('Upload the registration certificate.');
  const c = await V.compliance(v, t); for (const i of c.required) if (!i.ok) why.push(`${i.requirement}: ${i.status}.`);
  if (why.length) throw invalid({ activation: why.join(' ') }, 'Checks incomplete: ' + why.join(' '));
  await update('vehicles', v.id, { verification_status: 'Verified', updated_at: ts() }, t); await setStatus(v, 'Available', 'Registration approved', user, t); await vlog(user, v.id, 'approved', v.plate, t);
  setTimeout(() => { try { require('./PartnerAppAdmin').vehicleVerifiedPush(v.id); } catch (_) { /* best effort */ } }, 1500);   // after the transaction commits
  return V.get(v.id, user, t);
});
V.submitVerification = async (id, user) => tx(async (t) => {
  const v = await mustVehicle(id, t, user); if (v.status !== 'Pending Registration') bad('Only pending registrations can be submitted.', 409);
  await update('vehicles', v.id, { verification_status: 'Under Review', updated_at: ts() }, t); await setStatus(v, 'Under Verification', 'Submitted for verification', user, t); await vlog(user, v.id, 'submitted', '', t); return V.get(v.id, user, t);
});

V.changeStatus = async (id, action, reason, user) => tx(async (t) => {
  const v = await mustVehicle(id, t, user); await lock(t, v.id);
  if (!['suspend', 'reactivate', 'deactivate', 'retire'].includes(action)) bad('Unknown action.');
  if (['suspend', 'deactivate', 'retire'].includes(action) && !nz(reason)) throw invalid({ reason: 'A reason is required.' });
  if (v.status === 'Retired') bad('A retired vehicle cannot be changed.', 409);
  if (action !== 'reactivate' && v.status === 'On Trip') bad('The vehicle is on a trip; complete or cancel the trip first.', 409);
  if (action === 'reactivate') {
    if (!['Suspended', 'Inactive'].includes(v.status)) bad('Only suspended or inactive vehicles can be reactivated.', 409);
    const c = await V.compliance(v, t); const open = await openCritical(v.id, t);
    await setStatus(v, v.verification_status !== 'Verified' ? 'Pending Registration' : open ? 'Under Maintenance' : c.compliant ? 'Available' : 'Compliance Hold', nz(reason) || 'Reactivated', user, t);
  } else {
    if (action === 'retire') await closeAssignments(v.id, 'Vehicle retired', t);
    await setStatus(v, { suspend: 'Suspended', deactivate: 'Inactive', retire: 'Retired' }[action], reason, user, t);
  }
  await vlog(user, v.id, action, reason, t); return V.get(v.id, user, t);
});

V.get = async (id, user, t) => {
  const v = await mustVehicle(id, t, user); const tr = v.transporter_id ? await one('SELECT id, code, name FROM transporters WHERE id=:i', { i: v.transporter_id }, t) : null;
  const [drv] = await q("SELECT a.id assignment_id, a.assignment_type, a.start_date, d.id, d.code, d.name, d.phone, d.licence_type, d.licence_expiry, d.status FROM vehicle_assignments a JOIN drivers d ON d.id=a.driver_id WHERE a.vehicle_id=:i AND a.kind='driver' AND a.status='Active' ORDER BY a.id DESC LIMIT 1", { i: v.id }, t);
  const [br] = await q("SELECT a.id assignment_id, b.id, b.name FROM vehicle_assignments a JOIN branches b ON b.id=a.branch_id WHERE a.vehicle_id=:i AND a.kind='branch' AND a.status='Active' ORDER BY a.id DESC LIMIT 1", { i: v.id }, t);
  const elig = await V.eligibility(v, { t }); const comp = await V.compliance(v, t);
  for (const k of ['insurance_expiry', 'fitness_expiry', 'pollution_expiry', 'reg_date', 'reg_expiry']) v[k] = ymd(v[k]);
  v.photo_url = v.photo_path ? `/admin/vehicles-api/${v.id}/file/photo` : null; v.reg_cert_url = v.reg_cert_path ? `/admin/vehicles-api/${v.id}/file/reg_cert` : null; delete v.photo_path; delete v.reg_cert_path;
  return { ...v, transporter: tr, current_driver: drv || null, current_branch: br || null, eligibility: elig, compliance: comp, maintenance_status: (await one(`SELECT ${MNT_SQL} s FROM vehicles v WHERE v.id=:id`, { id: v.id, today: today() }, t)).s };
};

// ───────────── ownership & assignments
V.ownership = async (id, user) => { await mustVehicle(id, null, user); return q('SELECT o.*, t.name transporter_name FROM vehicle_ownership_records o LEFT JOIN transporters t ON t.id=o.transporter_id WHERE o.vehicle_id=:i ORDER BY o.id DESC', { i: num(id) }); };
V.changeOwnership = async (id, b, user, file) => tx(async (t) => {
  const v = await mustVehicle(id, t, user); await lock(t, v.id); const e = {};
  if (!V.OWNERSHIP.includes(b.ownership_type)) e.ownership_type = 'Select an ownership type.';
  const start = nz(b.start_date) || today(); if (!dateOk(start)) e.start_date = 'Use YYYY-MM-DD.';
  let tr = null; if (nz(b.transporter_id)) { tr = await one('SELECT id, name FROM transporters WHERE id=:i AND deleted_at IS NULL', { i: num(b.transporter_id) }, t); if (!tr) e.transporter_id = 'Select an existing transporter.'; }
  if (['Transporter Owned', 'Leased', 'Rented', 'Third-Party Owned'].includes(b.ownership_type) && !tr && !nz(b.owner_name)) e.owner_name = 'Enter the owner or select a transporter.';
  if (b.ownership_type === 'Transporter Owned' && !tr) e.transporter_id = 'Select the owning transporter.';
  if (nz(b.end_date) && (!dateOk(b.end_date) || b.end_date < start)) e.end_date = 'End date must be on or after the start date.';
  if (['Leased', 'Rented'].includes(b.ownership_type) && !nz(b.end_date)) e.end_date = 'Lease/rental period end date is required.';
  if (Object.keys(e).length) throw invalid(e);
  if (user.transporter_id && tr && String(tr.id) !== String(user.transporter_id)) bad('You can only transfer within your own transporter.', 403);
  if (v.status === 'On Trip') bad('The vehicle is on a trip; ownership cannot change until the trip ends.', 409);
  const cur = await one("SELECT * FROM vehicle_ownership_records WHERE vehicle_id=:i AND status='Active' ORDER BY id DESC LIMIT 1", { i: v.id }, t);
  if (cur && start < ymd(cur.start_date)) throw invalid({ start_date: 'Start date precedes the current ownership start date.' });
  if (cur) await update('vehicle_ownership_records', cur.id, { status: 'Ended', end_date: start, updated_at: ts() }, t);
  const owner = tr ? tr.name : String(b.owner_name).trim(); const f = file ? saveFile(file, 'own') : null;
  const rid = await insert('vehicle_ownership_records', { vehicle_id: v.id, ownership_type: b.ownership_type, owner_type: b.ownership_type === 'Company Owned' ? 'Company' : tr ? 'Transporter' : 'Third Party', owner_name: owner, owner_ref: nz(b.owner_ref), transporter_id: tr ? tr.id : null, company_name: nz(b.company_name) || owner, start_date: start, end_date: nz(b.end_date), document_path: f ? f.name : null, status: 'Active', change_reason: nz(b.reason), created_by: user.id, created_at: ts(), updated_at: ts() }, t);
  const transporterChanged = String(v.transporter_id || '') !== String(tr ? tr.id : '');
  await update('vehicles', v.id, { ownership_type: b.ownership_type, owner_name: owner, transporter_id: tr ? tr.id : null, updated_at: ts() }, t);
  if (transporterChanged) { await closeAssignments(v.id, 'Ownership changed', t, 'driver'); await closeAssignments(v.id, 'Ownership changed', t, 'transporter'); const nv = await one('SELECT * FROM vehicles WHERE id=:i', { i: v.id }, t); if (nv.status === 'Assigned') await setStatus(nv, 'Available', 'Ownership changed', user, t); }
  await vlog(user, v.id, cur ? 'ownership_transferred' : 'ownership_set', `${b.ownership_type}: ${owner}`, t); return { id: rid, vehicle: await V.get(v.id, user, t) };
});

const closeAssignments = async (vid, reason, t, kind) => {
  const rows = await q(`SELECT * FROM vehicle_assignments WHERE vehicle_id=:i AND status='Active'${kind ? ' AND kind=:k' : ''}`, { i: vid, k: kind }, t);
  for (const a of rows) { await update('vehicle_assignments', a.id, { status: 'Ended', end_date: today(), end_reason: String(reason).slice(0, 255), updated_at: ts() }, t); if (a.kind === 'driver') await releaseDriver(a, t); }
};
const releaseDriver = async (a, t) => {
  await run('UPDATE drivers SET vehicle_id=NULL WHERE id=:d AND vehicle_id=:v', { d: a.driver_id, v: a.vehicle_id }, t);
  await run('UPDATE driver_vehicle_assignments SET released_at=:n, updated_at=:n WHERE driver_id=:d AND vehicle_id=:v AND released_at IS NULL', { d: a.driver_id, v: a.vehicle_id, n: ts() }, t);
};
V.assignments = async (id, user) => { await mustVehicle(id, null, user); return q('SELECT a.*, t.name transporter_name, b.name branch_name, d.name driver_name, d.code driver_code, u.name assigned_by_name FROM vehicle_assignments a LEFT JOIN transporters t ON t.id=a.transporter_id LEFT JOIN branches b ON b.id=a.branch_id LEFT JOIN drivers d ON d.id=a.driver_id LEFT JOIN users u ON u.id=a.assigned_by WHERE a.vehicle_id=:i ORDER BY a.id DESC', { i: num(id) }); };

V.assign = async (id, b, user) => tx(async (t) => {
  const v = await mustVehicle(id, t, user); await lock(t, v.id); const e = {};
  if (!V.ASSIGN_TYPES.includes(b.assignment_type)) e.assignment_type = 'Select an assignment type.';
  const kind = nz(b.driver_id) ? 'driver' : nz(b.branch_id) ? 'branch' : nz(b.transporter_id) ? 'transporter' : null; if (!kind) e.target = 'Select a transporter, branch or driver.';
  const start = nz(b.start_date) || today(); if (!dateOk(start)) e.start_date = 'Use YYYY-MM-DD.'; if (nz(b.end_date) && (!dateOk(b.end_date) || b.end_date < start)) e.end_date = 'End date must be on or after the start date.';
  if (['Temporary Assignment', 'Trip-Based Assignment'].includes(b.assignment_type) && !nz(b.end_date)) e.end_date = 'An end date is required for this assignment type.';
  if (Object.keys(e).length) throw invalid(e);
  if (['Suspended', 'Retired', 'Inactive', 'Pending Registration', 'Under Verification', 'Under Maintenance', 'Compliance Hold'].includes(v.status)) bad(`A vehicle in status ${v.status} cannot be assigned.`, 409);
  const row = { vehicle_id: v.id, kind, assignment_type: b.assignment_type, start_date: start, end_date: nz(b.end_date), status: 'Active', assigned_by: user.id, remarks: nz(b.remarks), created_at: ts(), updated_at: ts() };
  if (kind === 'driver') {
    const d = await one('SELECT * FROM drivers WHERE id=:i AND deleted_at IS NULL', { i: num(b.driver_id) }, t); if (!d) throw invalid({ driver_id: 'Select an existing driver.' });
    const why = await V.driverReasons(d.id, v, t); if (why.length) throw invalid({ driver_id: why.join(' ') }, 'Driver not eligible: ' + why.join(' '));
    const other = await one("SELECT a.id, v2.plate FROM vehicle_assignments a JOIN vehicles v2 ON v2.id=a.vehicle_id WHERE a.driver_id=:d AND a.kind='driver' AND a.status='Active' AND a.vehicle_id<>:v AND (a.end_date IS NULL OR a.end_date >= :s) AND (:e IS NULL OR a.start_date <= :e)", { d: d.id, v: v.id, s: start, e: row.end_date }, t);
    if (other) bad(`Driver is already actively assigned to vehicle ${other.plate}.`, 409);
    const cur = await one("SELECT a.id, d.name FROM vehicle_assignments a JOIN drivers d ON d.id=a.driver_id WHERE a.vehicle_id=:v AND a.kind='driver' AND a.status='Active' AND (a.end_date IS NULL OR a.end_date >= :s) AND (:e IS NULL OR a.start_date <= :e)", { v: v.id, s: start, e: row.end_date }, t);
    if (cur) bad(`Vehicle already has an active driver assignment (${cur.name}). Use reassign to replace it.`, 409);
    row.driver_id = d.id; row.transporter_id = v.transporter_id;
  } else if (kind === 'branch') {
    if (!(await one('SELECT id FROM branches WHERE id=:i AND deleted_at IS NULL', { i: num(b.branch_id) }, t))) throw invalid({ branch_id: 'Select an existing branch.' });
    if (await one("SELECT id FROM vehicle_assignments WHERE vehicle_id=:v AND kind='branch' AND status='Active'", { v: v.id }, t)) bad('Vehicle already has an active branch assignment. Use reassign.', 409);
    row.branch_id = num(b.branch_id);
  } else {
    const tr = await one('SELECT id FROM transporters WHERE id=:i AND deleted_at IS NULL', { i: num(b.transporter_id) }, t); if (!tr) throw invalid({ transporter_id: 'Select an existing transporter.' });
    if (user.transporter_id && String(tr.id) !== String(user.transporter_id)) bad('You can only assign within your own transporter.', 403);
    if (await one("SELECT id FROM vehicle_assignments WHERE vehicle_id=:v AND kind='transporter' AND status='Active'", { v: v.id }, t)) bad('Vehicle already has an active transporter assignment. Use reassign.', 409);
    row.transporter_id = tr.id;
  }
  row.number = uid('ASG'); const aid = await insert('vehicle_assignments', row, t);
  if (kind === 'driver') {
    await run('UPDATE drivers SET vehicle_id=:v WHERE id=:d', { v: v.id, d: row.driver_id }, t);
    await insert('driver_vehicle_assignments', { driver_id: row.driver_id, vehicle_id: v.id, assigned_at: ts(), assigned_by: user.id, created_at: ts(), updated_at: ts() }, t);
    if (v.status === 'Available' || v.status === 'Active') await setStatus(v, 'Assigned', 'Driver assigned', user, t);
  } else if (kind === 'transporter') await update('vehicles', v.id, { transporter_id: row.transporter_id, updated_at: ts() }, t);
  else await update('vehicles', v.id, { branch_id: row.branch_id, updated_at: ts() }, t);
  await vlog(user, v.id, 'assigned_' + kind, `${row.number} ${b.assignment_type}`, t); return one('SELECT * FROM vehicle_assignments WHERE id=:i', { i: aid }, t);
});

V.endAssignment = async (aid, reason, user, replaced) => tx(async (t) => {
  const a = await one('SELECT * FROM vehicle_assignments WHERE id=:i', { i: num(aid) }, t); if (!a) bad('Assignment not found.', 404);
  const v = await mustVehicle(a.vehicle_id, t, user); await lock(t, v.id);
  if (a.status !== 'Active') bad('Assignment is not active.', 409);
  if (!nz(reason)) throw invalid({ reason: 'A reason is required.' });
  if (a.kind === 'driver' && v.status === 'On Trip') bad('Vehicle is on a trip; the driver cannot be removed now.', 409);
  await update('vehicle_assignments', a.id, { status: replaced ? 'Reassigned' : 'Cancelled', end_date: today(), end_reason: String(reason).slice(0, 255), updated_at: ts() }, t);
  if (a.kind === 'driver') { await releaseDriver(a, t); if (v.status === 'Assigned') await setStatus(v, 'Available', 'Driver removed', user, t); }
  await vlog(user, v.id, replaced ? 'assignment_reassigned' : 'assignment_cancelled', `${a.number}: ${reason}`, t); return { id: a.id, status: replaced ? 'Reassigned' : 'Cancelled' };
});
V.reassign = async (aid, b, user) => {
  const a = await one('SELECT * FROM vehicle_assignments WHERE id=:i', { i: num(aid) }); if (!a) bad('Assignment not found.', 404);
  if (a.status !== 'Active') bad('Only active assignments can be reassigned.', 409);
  await V.endAssignment(aid, b.reason || 'Reassigned', user, true);
  try { return await V.assign(a.vehicle_id, { ...b, assignment_type: b.assignment_type || a.assignment_type }, user); } catch (e) {
    // the replacement was rejected: restore the original assignment so the vehicle is not left unassigned
    await tx(async (t) => { await update('vehicle_assignments', a.id, { status: 'Active', end_date: ymd(a.end_date), end_reason: null, updated_at: ts() }, t); if (a.kind === 'driver') { await run('UPDATE drivers SET vehicle_id=:v WHERE id=:d', { v: a.vehicle_id, d: a.driver_id }, t); await insert('driver_vehicle_assignments', { driver_id: a.driver_id, vehicle_id: a.vehicle_id, assigned_at: ts(), created_at: ts(), updated_at: ts() }, t); const v = await one('SELECT * FROM vehicles WHERE id=:i', { i: a.vehicle_id }, t); if (v.status === 'Available') await setStatus(v, 'Assigned', 'Reassignment rejected', user, t); } });
    throw e;
  }
};
V.updateAssignment = async (aid, b, user) => tx(async (t) => {
  const a = await one('SELECT * FROM vehicle_assignments WHERE id=:i', { i: num(aid) }, t); if (!a) bad('Assignment not found.', 404); await mustVehicle(a.vehicle_id, t, user);
  if (a.status !== 'Active') bad('Historical assignments cannot be edited.', 409);
  const f = { updated_at: ts() }; if (b.end_date !== undefined) { if (nz(b.end_date) && (!dateOk(b.end_date) || b.end_date < ymd(a.start_date))) throw invalid({ end_date: 'End date must be on or after the start date.' }); f.end_date = nz(b.end_date); }
  if (b.remarks !== undefined) f.remarks = nz(b.remarks); await update('vehicle_assignments', a.id, f, t); await vlog(user, a.vehicle_id, 'assignment_updated', a.number, t); return one('SELECT * FROM vehicle_assignments WHERE id=:i', { i: a.id }, t);
});
V.assignmentList = async (qs, user) => {
  const { page, size } = pg(qs); const w = ['1=1']; const r = {}; scope(user, w, r);
  if (nz(qs.status)) { w.push('a.status=:st'); r.st = qs.status; } if (nz(qs.kind)) { w.push('a.kind=:k'); r.k = qs.kind; }
  if (nz(qs.q)) { w.push('(LOWER(v.plate) LIKE :s OR LOWER(a.number) LIKE :s)'); r.s = like(qs.q); }
  const from = 'FROM vehicle_assignments a JOIN vehicles v ON v.id=a.vehicle_id LEFT JOIN drivers d ON d.id=a.driver_id LEFT JOIN transporters t ON t.id=a.transporter_id LEFT JOIN branches b ON b.id=a.branch_id WHERE ' + w.join(' AND ');
  const total = await cntOf('SELECT COUNT(*) n ' + from, r);
  const rows = await q(`SELECT a.*, v.plate, v.code vehicle_code, d.name driver_name, t.name transporter_name, b.name branch_name ${from} ORDER BY a.id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  for (const x of rows) { x.start_date = ymd(x.start_date); x.end_date = ymd(x.end_date); }
  return { rows, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};
V.ownershipList = async (qs, user) => {
  const { page, size } = pg(qs); const w = ["o.status='Active'"]; const r = {}; scope(user, w, r);
  if (nz(qs.ownership_type)) { w.push('o.ownership_type=:ot'); r.ot = qs.ownership_type; } if (nz(qs.q)) { w.push('(LOWER(v.plate) LIKE :s OR LOWER(o.owner_name) LIKE :s)'); r.s = like(qs.q); }
  const from = 'FROM vehicle_ownership_records o JOIN vehicles v ON v.id=o.vehicle_id LEFT JOIN transporters t ON t.id=o.transporter_id WHERE v.deleted_at IS NULL AND ' + w.join(' AND ');
  const total = await cntOf('SELECT COUNT(*) n ' + from, r);
  const rows = await q(`SELECT o.*, v.plate, v.code vehicle_code, v.status vehicle_status, t.name transporter_name ${from} ORDER BY o.id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  for (const x of rows) { x.start_date = ymd(x.start_date); x.end_date = ymd(x.end_date); }
  return { rows, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};

// ───────────── documents
V.documents = async (id, user, all = true) => {
  await mustVehicle(id, null, user);
  const rows = await q(`SELECT d.id, d.number, d.vehicle_id, d.category, d.doc_type, d.doc_number, d.authority, d.issue_date, d.expiry_date, d.provider, d.policy_no, d.coverage_amount, d.premium_amount, d.file_name, d.status, d.verified_at, d.reject_reason, d.remarks, d.supersedes_id, d.is_current, d.created_at, u.name verified_by_name FROM vehicle_documents d LEFT JOIN users u ON u.id=d.verified_by WHERE d.vehicle_id=:i ${all ? '' : 'AND d.is_current=:c'} ORDER BY d.id DESC`, { i: num(id), c: true });
  for (const d of rows) { d.issue_date = ymd(d.issue_date); d.expiry_date = ymd(d.expiry_date); d.display_status = docStatus(d); }
  return rows;
};
V.documentList = async (qs, user) => {
  const { page, size } = pg(qs); const w = ['v.deleted_at IS NULL', 'd.is_current = :cur']; const r = { cur: true }; scope(user, w, r);
  if (nz(qs.category)) { w.push('d.category=:c'); r.c = qs.category; } if (nz(qs.doc_type)) { w.push('d.doc_type=:dt'); r.dt = qs.doc_type; } if (nz(qs.vehicle_id)) { w.push('d.vehicle_id=:vid'); r.vid = num(qs.vehicle_id); }
  if (nz(qs.q)) { w.push("(LOWER(v.plate) LIKE :s OR LOWER(COALESCE(d.doc_number,'')) LIKE :s OR LOWER(COALESCE(d.policy_no,'')) LIKE :s)"); r.s = like(qs.q); }
  const st = qs.status;
  if (['Pending', 'Under Review', 'Rejected'].includes(st)) { w.push('d.status=:st'); r.st = st; }
  else if (st === 'Verified') { w.push("d.status='Verified' AND (d.expiry_date IS NULL OR d.expiry_date > :soon)"); r.soon = inDays(30); }
  else if (st === 'Expiring Soon') { w.push("d.status='Verified' AND d.expiry_date >= :today AND d.expiry_date <= :soon"); r.today = today(); r.soon = inDays(30); }
  else if (st === 'Expired' || st === 'Renewal Required') { w.push("d.status='Verified' AND d.expiry_date < :today"); r.today = today(); }
  const from = 'FROM vehicle_documents d JOIN vehicles v ON v.id=d.vehicle_id WHERE ' + w.join(' AND ');
  const rows = await q(`SELECT d.id, d.number, d.vehicle_id, v.plate, v.code vehicle_code, d.category, d.doc_type, d.doc_number, d.policy_no, d.provider, d.expiry_date, d.coverage_amount, d.premium_amount, d.status, d.file_name ${from} ORDER BY d.id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  for (const d of rows) { d.expiry_date = ymd(d.expiry_date); d.display_status = docStatus(d); }
  const total = await cntOf('SELECT COUNT(*) n ' + from, r); return { rows, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};
V.addDocument = async (id, b, file, user) => tx(async (t) => {
  const v = await mustVehicle(id, t, user); const e = {}; const cat = (Object.entries(V.DOC_TYPES).find(([, l]) => l.includes(b.doc_type)) || [])[0];
  if (!cat) e.doc_type = 'Select a valid document type.';
  for (const k of ['issue_date', 'expiry_date']) if (nz(b[k]) && !dateOk(b[k])) e[k] = 'Use YYYY-MM-DD.';
  if (nz(b.issue_date) && nz(b.expiry_date) && b.expiry_date < b.issue_date) e.expiry_date = 'Expiry cannot be before the issue date.';
  if (cat && (cat !== 'Registration' || b.doc_type === 'Registration Renewal') && !nz(b.expiry_date) && b.doc_type !== 'Road Tax') e.expiry_date = 'Expiry date is required.';
  if (cat === 'Insurance') { if (!nz(b.provider)) e.provider = 'Insurance provider is required.'; if (!nz(b.policy_no)) e.policy_no = 'Policy number is required.'; for (const k of ['coverage_amount', 'premium_amount']) if (nz(b[k]) && !(num(b[k], -1) >= 0)) e[k] = 'Enter a valid amount.'; }
  if (!file) e.file = 'Upload the document file.'; if (Object.keys(e).length) throw invalid(e);
  if (nz(b.policy_no) && nz(b.expiry_date) && await one('SELECT id FROM vehicle_documents WHERE vehicle_id=:v AND policy_no=:p AND doc_type=:d AND expiry_date=:x', { v: v.id, p: b.policy_no, d: b.doc_type, x: b.expiry_date }, t)) bad('This policy is already recorded for the vehicle.', 409);
  const f = saveFile(file, 'doc');
  // renewal / replacement: the previous current record is kept as history
  let sup = await one('SELECT id FROM vehicle_documents WHERE vehicle_id=:v AND is_current=:c AND doc_type=:d ORDER BY id DESC LIMIT 1', { v: v.id, c: true, d: b.doc_type }, t);
  if (!sup && cat === 'Insurance') sup = await one('SELECT id FROM vehicle_documents WHERE vehicle_id=:v AND is_current=:c AND category=:k ORDER BY id DESC LIMIT 1', { v: v.id, c: true, k: 'Insurance' }, t);
  if (sup) await update('vehicle_documents', sup.id, { is_current: false, updated_at: ts() }, t);
  const nid = await insert('vehicle_documents', { number: uid('DOC'), vehicle_id: v.id, category: cat, doc_type: b.doc_type, doc_number: nz(b.doc_number), authority: nz(b.authority), issue_date: nz(b.issue_date), expiry_date: nz(b.expiry_date), provider: nz(b.provider), policy_no: nz(b.policy_no), coverage_amount: nz(b.coverage_amount) === null ? null : num(b.coverage_amount), premium_amount: nz(b.premium_amount) === null ? null : num(b.premium_amount), file_path: f.name, file_name: f.original, mime: f.mime, status: 'Pending', remarks: nz(b.remarks), supersedes_id: sup ? sup.id : null, is_current: true, uploaded_by: user.id, created_at: ts(), updated_at: ts() }, t);
  await vlog(user, v.id, sup ? 'document_renewed' : 'document_uploaded', `${b.doc_type} ${b.policy_no || b.doc_number || ''}`, t);
  return one('SELECT id, number, doc_type, status FROM vehicle_documents WHERE id=:i', { i: nid }, t);
});
const mustDoc = async (id, user, t) => { const d = await one('SELECT * FROM vehicle_documents WHERE id=:i', { i: num(id) }, t); if (!d) bad('Document not found.', 404); await mustVehicle(d.vehicle_id, t, user); return d; };
V.documentGet = async (id, user, t) => {
  const d = await mustDoc(id, user, t); delete d.file_path; d.display_status = docStatus(d); d.expiry_date = ymd(d.expiry_date); d.issue_date = ymd(d.issue_date);
  return { ...d, history: await q('SELECT id, number, doc_type, doc_number, policy_no, expiry_date, status, created_at, is_current FROM vehicle_documents WHERE vehicle_id=:v AND category=:c ORDER BY id DESC', { v: d.vehicle_id, c: d.category }, t) };
};
V.documentFile = async (id, user) => { const d = await mustDoc(id, user); return { file: sendable(d.file_path), name: d.file_name, mime: d.mime }; };
V.reviewDocument = async (id, decision, reason, user) => tx(async (t) => {
  const d = await mustDoc(id, user, t); if (!['Pending', 'Under Review'].includes(d.status)) bad(`A ${d.status} document cannot be reviewed again; upload a replacement.`, 409);
  if (decision === 'reject' && !nz(reason)) throw invalid({ reason: 'A rejection reason is required.' });
  if (decision === 'verify' && d.expiry_date && ymd(d.expiry_date) < today()) bad('This document has already expired; it cannot be verified.', 409);
  await update('vehicle_documents', d.id, { status: decision === 'verify' ? 'Verified' : 'Rejected', verified_by: user.id, verified_at: ts(), reject_reason: decision === 'reject' ? String(reason).slice(0, 255) : null, updated_at: ts() }, t);
  await syncDocs(d.vehicle_id, t); await vlog(user, d.vehicle_id, 'document_' + (decision === 'verify' ? 'verified' : 'rejected'), `${d.doc_type}${reason ? ': ' + reason : ''}`, t);
  const v = await one('SELECT * FROM vehicles WHERE id=:i', { i: d.vehicle_id }, t);
  if (v.status === 'Compliance Hold' && decision === 'verify' && (await V.compliance(v, t)).compliant) { await setStatus(v, 'Available', 'Compliance restored', user, t); await refreshMaint(v.id, user, t); }
  return V.documentGet(d.id, user, t);
});
V.compliancePanel = async (id, user) => { const v = await mustVehicle(id, null, user); return { ...(await V.compliance(v)), documents: await V.documents(id, user, false), eligibility: await V.eligibility(v) }; };
V.complianceReport = async (qs, user) => {
  const { w, r } = V.where(qs, user); const vs = await q(`SELECT v.* FROM vehicles v WHERE ${w.join(' AND ')} ORDER BY v.plate LIMIT 500`, r); const rows = [];
  for (const v of vs) { const c = await V.compliance(v); rows.push({ code: v.code, plate: v.plate, category: v.category, status: v.status, compliance: c.status, registration_expiry: c.registration_expiry, issues: c.required.filter((x) => !x.ok).map((x) => `${x.requirement}: ${x.status}`).join('; ') || (c.registration_expired ? 'Registration expired' : '') }); }
  return { rows, total: rows.length };
};

// ───────────── maintenance
const mCost = (o) => r2(num(o.labour_cost) + num(o.parts_cost));
const mRow = (m) => { for (const k of ['due_on', 'service_date', 'next_service_date']) m[k] = ymd(m[k]); m.total_cost = mCost(m); m.has_invoice = !!m.invoice_path; delete m.invoice_path; return m; };
const MT = { Scheduled: ['Pending', 'In Progress', 'Cancelled', 'Waiting for Parts'], Pending: ['Scheduled', 'In Progress', 'Waiting for Parts', 'Cancelled'], 'In Progress': ['Waiting for Parts', 'Cancelled'], 'Waiting for Parts': ['In Progress', 'Cancelled'], Completed: [], Cancelled: [] };
V.maintenanceList = async (qs, user, vehicleId) => {
  if (vehicleId) await mustVehicle(vehicleId, null, user);
  const { page, size } = pg(qs); const w = ['m.deleted_at IS NULL', 'v.deleted_at IS NULL']; const r = {}; scope(user, w, r);
  if (vehicleId || nz(qs.vehicle_id)) { w.push('m.vehicle_id=:vid'); r.vid = num(vehicleId || qs.vehicle_id); }
  if (nz(qs.status)) { w.push('m.status=:st'); r.st = qs.status; } if (nz(qs.category)) { w.push('m.category=:c'); r.c = qs.category; }
  if (nz(qs.q)) { w.push("(LOWER(v.plate) LIKE :s OR LOWER(m.number) LIKE :s OR LOWER(COALESCE(m.provider,m.workshop,'')) LIKE :s)"); r.s = like(qs.q); }
  if (nz(qs.from)) { w.push('COALESCE(m.service_date,m.due_on) >= :f'); r.f = qs.from; } if (nz(qs.to)) { w.push('COALESCE(m.service_date,m.due_on) <= :to'); r.to = qs.to; }
  const from = 'FROM maintenance_orders m JOIN vehicles v ON v.id=m.vehicle_id WHERE ' + w.join(' AND '); const total = await cntOf('SELECT COUNT(*) n ' + from, r);
  const rows = (await q(`SELECT m.*, v.plate, v.code vehicle_code ${from} ORDER BY m.id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`, r)).map(mRow);
  return { rows, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};
const mClean = (b, v, isNew) => {
  const e = {}; const f = {};
  if (b.category !== undefined || isNew) { if (!V.MAINT_CATEGORIES.includes(b.category)) e.category = 'Select a maintenance category.'; else f.category = b.category; }
  if (b.maintenance_type !== undefined || isNew) { if (!['Preventive', 'Corrective', 'Emergency', 'Inspection'].includes(b.maintenance_type || 'Preventive')) e.maintenance_type = 'Invalid type.'; else f.maintenance_type = b.maintenance_type || 'Preventive'; }
  for (const k of ['provider', 'workshop', 'issue', 'work_performed', 'parts_replaced', 'remarks', 'invoice_no']) if (b[k] !== undefined) f[k] = nz(b[k]);
  if (f.provider && !f.workshop) f.workshop = f.provider; if (f.workshop && !f.provider) f.provider = f.workshop;
  for (const k of ['service_date', 'next_service_date', 'due_on']) if (b[k] !== undefined) { if (nz(b[k]) && !dateOk(b[k])) e[k] = 'Use YYYY-MM-DD.'; else f[k] = nz(b[k]); }
  for (const k of ['odometer', 'next_service_odometer']) if (b[k] !== undefined) { const n = nz(b[k]) === null ? null : Math.trunc(num(b[k], NaN)); if (n !== null && (Number.isNaN(n) || n < 0)) e[k] = 'Enter a non-negative number.'; else f[k] = n; }
  for (const k of ['labour_cost', 'parts_cost']) if (b[k] !== undefined) { const n = nz(b[k]) === null ? 0 : num(b[k], NaN); if (Number.isNaN(n) || n < 0) e[k] = 'Enter a non-negative amount.'; else f[k] = n; }
  if (f.odometer != null && f.odometer < num(v.initial_odometer)) e.odometer = `Odometer cannot be below the initial reading (${v.initial_odometer}).`;
  if (f.next_service_odometer != null && f.odometer != null && f.next_service_odometer <= f.odometer) e.next_service_odometer = 'Next service odometer must exceed the current odometer.';
  if (b.critical !== undefined) f.critical = truthy(b.critical);
  if (f.category && V.CRITICAL.includes(f.category) && f.critical === undefined) f.critical = true;
  if (Object.keys(e).length) throw invalid(e); return f;
};
V.createMaintenance = async (id, b, user, file) => tx(async (t) => {
  const v = await mustVehicle(id, t, user); await lock(t, v.id); const f = mClean(b, v, true); const status = nz(b.status) || 'Scheduled';
  if (!V.MAINT_STATUSES.includes(status) || ['Completed', 'Cancelled'].includes(status)) throw invalid({ status: 'New work orders start as Scheduled, Pending, In Progress or Waiting for Parts.' });
  if (!nz(b.issue) && !nz(b.work_performed) && !nz(b.service)) throw invalid({ issue: 'Describe the issue or the work to be done.' });
  if (['In Progress', 'Waiting for Parts'].includes(status) && v.status === 'On Trip') bad('The vehicle is on a trip; maintenance cannot start now.', 409);
  const due = f.due_on || f.service_date || f.next_service_date || today(); const inv = file ? saveFile(file, 'inv') : null;
  if (f.invoice_no && await one('SELECT id FROM maintenance_orders WHERE vehicle_id=:v AND invoice_no=:n AND deleted_at IS NULL', { v: v.id, n: f.invoice_no }, t)) throw invalid({ invoice_no: 'This invoice number is already recorded for the vehicle.' });
  const row = { ...f, vehicle_id: v.id, due_on: due, service: String(nz(b.service) || nz(b.issue) || f.category).slice(0, 120), status, critical: !!f.critical, invoice_path: inv ? inv.name : null, created_by: user.id, created_at: ts(), updated_at: ts(), number: uid('MNT') };
  row.cost = mCost(row); const mid = await insert('maintenance_orders', row, t);
  if (f.odometer != null && f.odometer > num(v.current_odometer)) await update('vehicles', v.id, { current_odometer: f.odometer }, t);
  await refreshMaint(v.id, user, t); await vlog(user, v.id, 'maintenance_created', `${row.number} ${f.category}`, t); return V.maintenanceGet(mid, user, t);
});
V.maintenanceGet = async (id, user, t) => { const m = await one('SELECT m.*, v.plate, v.code vehicle_code, v.status vehicle_status FROM maintenance_orders m JOIN vehicles v ON v.id=m.vehicle_id WHERE m.id=:i AND m.deleted_at IS NULL', { i: num(id) }, t); if (!m) bad('Maintenance record not found.', 404); await mustVehicle(m.vehicle_id, t, user); return mRow(m); };
V.updateMaintenance = async (id, b, user, file) => tx(async (t) => {
  const cur = await V.maintenanceGet(id, user, t); const v = await mustVehicle(cur.vehicle_id, t, user); await lock(t, v.id);
  if (['Completed', 'Cancelled'].includes(cur.status)) bad(`A ${cur.status} record is part of history and cannot be edited.`, 409);
  const f = mClean(b, v, false);
  if (b.status !== undefined && b.status !== cur.status) { if (!V.MAINT_STATUSES.includes(b.status)) throw invalid({ status: 'Invalid maintenance status.' }); if (b.status === 'Completed') bad('Use the complete action to finish maintenance.', 422); if (!MT[cur.status].includes(b.status)) bad(`Cannot change status from ${cur.status} to ${b.status}.`, 409); if (['In Progress', 'Waiting for Parts'].includes(b.status) && v.status === 'On Trip') bad('The vehicle is on a trip.', 409); f.status = b.status; }
  if (f.invoice_no && await one('SELECT id FROM maintenance_orders WHERE vehicle_id=:v AND invoice_no=:n AND id<>:i AND deleted_at IS NULL', { v: v.id, n: f.invoice_no, i: cur.id }, t)) throw invalid({ invoice_no: 'This invoice number is already recorded for the vehicle.' });
  if (file) f.invoice_path = saveFile(file, 'inv').name;
  f.cost = mCost({ ...cur, ...f }); f.updated_at = ts(); await update('maintenance_orders', cur.id, f, t);
  await refreshMaint(v.id, user, t); await vlog(user, v.id, f.status === 'Cancelled' ? 'maintenance_cancelled' : 'maintenance_updated', cur.number, t); return V.maintenanceGet(cur.id, user, t);
});
V.completeMaintenance = async (id, b, user, file) => tx(async (t) => {
  const cur = await V.maintenanceGet(id, user, t); const v = await mustVehicle(cur.vehicle_id, t, user); await lock(t, v.id);
  if (!['In Progress', 'Waiting for Parts', 'Pending', 'Scheduled'].includes(cur.status)) bad(`A ${cur.status} record cannot be completed.`, 409);
  const f = mClean(b, v, false); const m = { ...cur, ...f }; const e = {};
  if (!nz(m.work_performed)) e.work_performed = 'Describe the work performed.'; if (m.odometer == null) e.odometer = 'Record the current odometer.';
  if (!m.invoice_no && mCost(m) > 0) e.invoice_no = 'Enter the invoice number for the recorded cost.';
  if (Object.keys(e).length) throw invalid(e);
  if (file) f.invoice_path = saveFile(file, 'inv').name;
  const total = mCost(m);
  if (total > 0 && m.invoice_no && await one('SELECT id FROM vehicle_expenses WHERE vehicle_id=:v AND reference=:r', { v: v.id, r: m.invoice_no }, t)) bad(`An expense for invoice ${m.invoice_no} already exists for this vehicle.`, 409);
  const needsClear = !!(m.critical || V.CRITICAL.includes(m.category)); const inspection = truthy(b.inspection_passed);
  const row = { ...f, status: 'Completed', cost: total, completed_at: ts(), inspection_passed: needsClear ? (inspection ? true : null) : true, updated_at: ts() };
  if (!m.service_date) row.service_date = today();
  if (!needsClear || (inspection && V.APPROVERS.includes(user.role) && truthy(b.approve))) { row.cleared_by = user.id; row.cleared_at = ts(); }
  await update('maintenance_orders', cur.id, row, t);
  if (m.odometer != null && m.odometer > num(v.current_odometer)) await update('vehicles', v.id, { current_odometer: m.odometer }, t);
  if (total > 0) await insertExpense( { number: uid('EXP'), vehicle_id: v.id, category: ['Corrective Maintenance', 'Emergency Repairs', 'Engine Repair', 'Brake Maintenance', 'Tyre Replacement', 'Battery Replacement'].includes(m.category) ? 'Repairs' : 'Maintenance', expense_date: row.service_date || m.service_date, amount: total, reference: m.invoice_no || null, description: `${m.category} ${cur.number}`.slice(0, 255), source_type: 'maintenance', source_id: cur.id, entered_by: user.id, created_at: ts(), updated_at: ts() }, t);
  const nd = nz(b.next_service_date) || m.next_service_date;
  if (nd && !(await one("SELECT id FROM maintenance_orders WHERE vehicle_id=:v AND status IN ('Scheduled','Pending') AND due_on=:d AND deleted_at IS NULL", { v: v.id, d: nd }, t))) await insert('maintenance_orders', { number: uid('MNT'), vehicle_id: v.id, service: 'Next scheduled service', category: 'Scheduled Servicing', maintenance_type: 'Preventive', due_on: nd, status: 'Scheduled', cost: 0, next_service_odometer: m.next_service_odometer || null, created_by: user.id, created_at: ts(), updated_at: ts() }, t);
  await refreshMaint(v.id, user, t); await vlog(user, v.id, 'maintenance_completed', `${cur.number} total ${total}`, t);
  return { ...(await V.maintenanceGet(cur.id, user, t)), awaiting_clearance: needsClear && !row.cleared_at };
});
V.clearMaintenance = async (id, b, user) => tx(async (t) => {
  const cur = await V.maintenanceGet(id, user, t); const v = await mustVehicle(cur.vehicle_id, t, user); await lock(t, v.id);
  if (cur.status !== 'Completed') bad('Only completed maintenance can be cleared.', 409); if (cur.cleared_at) bad('Already cleared.', 409);
  if (!truthy(b.inspection_passed)) throw invalid({ inspection_passed: 'Confirm that the post-repair inspection was passed.' });
  await update('maintenance_orders', cur.id, { inspection_passed: true, cleared_by: user.id, cleared_at: ts(), remarks: nz(b.remarks) || cur.remarks, updated_at: ts() }, t);
  await refreshMaint(v.id, user, t); await vlog(user, v.id, 'maintenance_cleared', cur.number, t); return V.maintenanceGet(cur.id, user, t);
});
V.invoiceFile = async (id, user) => { const m = await one('SELECT * FROM maintenance_orders WHERE id=:i AND deleted_at IS NULL', { i: num(id) }); if (!m) bad('Maintenance record not found.', 404); await mustVehicle(m.vehicle_id, null, user); return sendable(m.invoice_path); };
V.upcoming = async (qs, user) => {
  const w = ['v.deleted_at IS NULL', "v.status <> 'Retired'"]; const r = {}; scope(user, w, r); const lim = inDays(num(qs.days, 30));
  const vs = await q(`SELECT v.id, v.code, v.plate, v.current_odometer FROM vehicles v WHERE ${w.join(' AND ')}`, r); const out = [];
  for (const v of vs) {
    const sched = await q("SELECT id, number, category, due_on, status FROM maintenance_orders WHERE vehicle_id=:i AND deleted_at IS NULL AND status IN ('Scheduled','Pending') ORDER BY due_on", { i: v.id });
    for (const s of sched) { const d = ymd(s.due_on); if (d <= lim) out.push({ vehicle_id: v.id, code: v.code, plate: v.plate, maintenance_id: s.id, number: s.number, category: s.category, due_on: d, basis: d < today() ? 'Overdue (date)' : 'Date', overdue: d < today() }); }
    const last = await one("SELECT next_service_odometer, number FROM maintenance_orders WHERE vehicle_id=:i AND status='Completed' AND deleted_at IS NULL AND next_service_odometer IS NOT NULL ORDER BY id DESC LIMIT 1", { i: v.id });
    if (last) { const left = num(last.next_service_odometer) - num(v.current_odometer); if (left <= 1000) out.push({ vehicle_id: v.id, code: v.code, plate: v.plate, maintenance_id: null, number: last.number, category: 'Odometer-based service', due_on: null, basis: left < 0 ? `Overdue by ${-left} km` : `${left} km remaining`, overdue: left < 0, km_remaining: left }); }
  }
  return out.sort((a, b) => Number(b.overdue) - Number(a.overdue) || String(a.due_on || '').localeCompare(String(b.due_on || '')));
};

// ───────────── fuel & expenses
const fRow = (f) => { f.logged_on = ymd(f.logged_on); f.has_receipt = !!f.receipt_path; delete f.receipt_path; delete f.receipt_hash; return f; };
V.fuelList = async (qs, user, vehicleId) => {
  if (vehicleId) await mustVehicle(vehicleId, null, user);
  const { page, size } = pg(qs); const w = ['f.deleted_at IS NULL', 'v.deleted_at IS NULL']; const r = {}; scope(user, w, r);
  if (vehicleId || nz(qs.vehicle_id)) { w.push('f.vehicle_id=:vid'); r.vid = num(vehicleId || qs.vehicle_id); } if (nz(qs.fuel_type)) { w.push('f.fuel_type=:ft'); r.ft = qs.fuel_type; }
  if (nz(qs.from)) { w.push('f.logged_on>=:f'); r.f = qs.from; } if (nz(qs.to)) { w.push('f.logged_on<=:to'); r.to = qs.to; } if (nz(qs.q)) { w.push("(LOWER(v.plate) LIKE :s OR LOWER(COALESCE(f.station,'')) LIKE :s OR LOWER(COALESCE(f.reference,'')) LIKE :s)"); r.s = like(qs.q); }
  const from = 'FROM fuel_logs f JOIN vehicles v ON v.id=f.vehicle_id LEFT JOIN drivers d ON d.id=f.driver_id WHERE ' + w.join(' AND ');
  const rows = (await q(`SELECT f.*, v.plate, v.code vehicle_code, d.name driver_name ${from} ORDER BY f.logged_on DESC, f.id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`, r)).map(fRow);
  const total = await cntOf('SELECT COUNT(*) n ' + from, r); const sum = await one(`SELECT COALESCE(SUM(f.cost),0) cost, COALESCE(SUM(COALESCE(f.quantity,f.litres)),0) qty ${from}`, r);
  return { rows, total, page, size, pages: Math.max(1, Math.ceil(total / size)), totals: { cost: num(sum.cost), quantity: num(sum.qty) } };
};
const fuelChecks = async (v, b, t, selfId) => {
  const e = {}; const qty = num(b.quantity, NaN); const price = num(b.unit_price, NaN); const odo = Math.trunc(num(b.odometer, NaN));
  if (!(qty > 0)) e.quantity = 'Quantity must be greater than zero.'; if (!(price > 0)) e.unit_price = 'Unit price must be greater than zero.';
  if (!V.FUEL.includes(b.fuel_type)) e.fuel_type = 'Select a fuel type.'; if (!dateOk(b.logged_on)) e.logged_on = 'Use YYYY-MM-DD.'; else if (b.logged_on > today()) e.logged_on = 'The date cannot be in the future.';
  if (!V.PAYMENT.includes(b.payment_method)) e.payment_method = 'Select a payment method.'; if (!nz(b.station)) e.station = 'Enter the fuel station.';
  if (Number.isNaN(odo) || odo < 0) e.odometer = 'Enter a valid odometer reading.';
  if (!e.fuel_type && v.fuel_type && v.fuel_type !== 'Other' && v.fuel_type !== b.fuel_type) e.fuel_type = `Vehicle is registered for ${v.fuel_type}.`;
  if (nz(b.driver_id) && !(await one('SELECT id FROM drivers WHERE id=:i AND deleted_at IS NULL', { i: num(b.driver_id) }, t))) e.driver_id = 'Select an existing driver.';
  if (Object.keys(e).length) throw invalid(e);
  if (odo < num(v.initial_odometer)) throw invalid({ odometer: `Odometer is below the vehicle's initial reading (${v.initial_odometer}).` });
  const prev = await one('SELECT odometer_km, logged_on FROM fuel_logs WHERE vehicle_id=:v AND deleted_at IS NULL AND odometer_km IS NOT NULL AND id<>:s AND logged_on <= :d ORDER BY logged_on DESC, id DESC LIMIT 1', { v: v.id, s: selfId || 0, d: b.logged_on }, t);
  const next = await one('SELECT odometer_km, logged_on FROM fuel_logs WHERE vehicle_id=:v AND deleted_at IS NULL AND odometer_km IS NOT NULL AND id<>:s AND logged_on > :d ORDER BY logged_on ASC, id ASC LIMIT 1', { v: v.id, s: selfId || 0, d: b.logged_on }, t);
  if (prev && odo < num(prev.odometer_km)) throw invalid({ odometer: `Odometer ${odo} is below the previous reading ${prev.odometer_km} (${ymd(prev.logged_on)}).` });
  if (next && odo > num(next.odometer_km)) throw invalid({ odometer: `Odometer ${odo} exceeds the later reading ${next.odometer_km} (${ymd(next.logged_on)}).` });
  if (nz(b.reference) && await one('SELECT id FROM fuel_logs WHERE vehicle_id=:v AND reference=:r AND id<>:s AND deleted_at IS NULL', { v: v.id, r: String(b.reference).trim(), s: selfId || 0 }, t)) bad('Duplicate transaction: this receipt/reference is already recorded for the vehicle.', 409);
  if (await one('SELECT id FROM fuel_logs WHERE vehicle_id=:v AND logged_on=:d AND odometer_km=:o AND COALESCE(quantity,litres) BETWEEN :lo AND :hi AND id<>:s AND deleted_at IS NULL', { v: v.id, d: b.logged_on, o: odo, lo: qty - 0.01, hi: qty + 0.01, s: selfId || 0 }, t)) bad('Duplicate transaction: an identical fuel record already exists.', 409);
  return { qty, price, odo, total: r2(qty * price) };
};
V.addFuel = async (id, b, user, file) => tx(async (t) => {
  const v = await mustVehicle(id, t, user); await lock(t, v.id); const c = await fuelChecks(v, b, t); const rc = file ? saveFile(file, 'rcpt') : null;
  if (rc && await one('SELECT id FROM fuel_logs WHERE receipt_hash=:h AND deleted_at IS NULL', { h: rc.hash }, t)) { fs.unlink(path.join(UP, rc.name), () => {}); bad('Duplicate receipt: this receipt file was already uploaded.', 409); }
  const fid = await insert('fuel_logs', { number: uid('FUEL'), logged_on: b.logged_on, vehicle_id: v.id, driver_id: nz(b.driver_id) ? num(b.driver_id) : null, litres: r2(c.qty), quantity: c.qty, unit_price: c.price, cost: c.total, station: String(b.station).trim().slice(0, 80), odometer_km: c.odo, fuel_type: b.fuel_type, payment_method: b.payment_method, trip_ref: nz(b.trip_ref), reference: nz(b.reference), receipt_path: rc ? rc.name : null, receipt_hash: rc ? rc.hash : null, entered_by: user.id, created_at: ts(), updated_at: ts() }, t);
  await insertExpense( { number: uid('EXP'), vehicle_id: v.id, category: b.fuel_type === 'Electric Charging' ? 'Charging' : 'Fuel', expense_date: b.logged_on, amount: c.total, reference: nz(b.reference), description: `${b.fuel_type} ${c.qty} @ ${c.price}`, trip_ref: nz(b.trip_ref), driver_id: nz(b.driver_id) ? num(b.driver_id) : null, source_type: 'fuel', source_id: fid, entered_by: user.id, created_at: ts(), updated_at: ts() }, t);
  if (c.odo > num(v.current_odometer)) await update('vehicles', v.id, { current_odometer: c.odo }, t);
  await vlog(user, v.id, 'fuel_added', `${c.qty} ${b.fuel_type} ${c.total}`, t);
  const prevFill = await one('SELECT odometer_km FROM fuel_logs WHERE vehicle_id=:v AND deleted_at IS NULL AND id<>:i AND odometer_km IS NOT NULL AND odometer_km < :o ORDER BY odometer_km DESC LIMIT 1', { v: v.id, i: fid, o: c.odo }, t); const hist = await V.efficiency(v.id, null, null);
  if (prevFill && hist.per_100km && hist.records >= 4) { const now100 = c.qty / Math.max(1, c.odo - num(prevFill.odometer_km)) * 100; if (now100 > hist.per_100km * 1.3) await notify('Fuel Alert', `Fuel Alert: ${v.plate}`, `Consumption ${r2(now100)} per 100 km is more than 30% above the average ${hist.per_100km}.`, v.id, 'warning', null, t); } return fRow(await one('SELECT * FROM fuel_logs WHERE id=:i', { i: fid }, t));
});
V.updateFuel = async (fid, b, user, file) => tx(async (t) => {
  const f = await one('SELECT * FROM fuel_logs WHERE id=:i AND deleted_at IS NULL', { i: num(fid) }, t); if (!f) bad('Fuel transaction not found.', 404); const v = await mustVehicle(f.vehicle_id, t, user); await lock(t, v.id);
  const m = { logged_on: ymd(f.logged_on), quantity: f.quantity ?? f.litres, unit_price: f.unit_price ?? (num(f.cost) / num(f.litres, 1)), odometer: f.odometer_km, fuel_type: f.fuel_type || v.fuel_type, payment_method: f.payment_method || 'Cash', station: f.station, driver_id: f.driver_id, reference: f.reference, trip_ref: f.trip_ref, ...b };
  const c = await fuelChecks(v, m, t, f.id); const row = { logged_on: m.logged_on, litres: r2(c.qty), quantity: c.qty, unit_price: c.price, cost: c.total, station: String(m.station).slice(0, 80), odometer_km: c.odo, fuel_type: m.fuel_type, payment_method: m.payment_method, driver_id: nz(m.driver_id) ? num(m.driver_id) : null, reference: nz(m.reference), trip_ref: nz(m.trip_ref), updated_at: ts() };
  if (file) { const rc = saveFile(file, 'rcpt'); if (await one('SELECT id FROM fuel_logs WHERE receipt_hash=:h AND id<>:i AND deleted_at IS NULL', { h: rc.hash, i: f.id }, t)) bad('Duplicate receipt.', 409); row.receipt_path = rc.name; row.receipt_hash = rc.hash; }
  await update('fuel_logs', f.id, row, t);
  await run("UPDATE vehicle_expenses SET expense_date=:d, amount=:a, reference=:r, trip_ref=:tr, updated_at=:n WHERE source_type='fuel' AND source_id=:i", { d: row.logged_on, a: c.total, r: row.reference, tr: row.trip_ref, n: ts(), i: f.id }, t);
  if (c.odo > num(v.current_odometer)) await update('vehicles', v.id, { current_odometer: c.odo }, t);
  await vlog(user, v.id, 'fuel_updated', f.number || String(f.id), t); return fRow(await one('SELECT * FROM fuel_logs WHERE id=:i', { i: f.id }, t));
});
V.receiptFile = async (fid, user) => { const f = await one('SELECT * FROM fuel_logs WHERE id=:i AND deleted_at IS NULL', { i: num(fid) }); if (!f) bad('Fuel transaction not found.', 404); await mustVehicle(f.vehicle_id, null, user); return sendable(f.receipt_path); };

/** Consumption from real consecutive odometer/fuel records only (first fill is the baseline). null when there is not enough data. */
V.efficiency = async (vid, from, to) => {
  const w = ['vehicle_id=:v', 'deleted_at IS NULL', 'odometer_km IS NOT NULL']; const r = { v: vid }; if (from) { w.push('logged_on>=:f'); r.f = from; } if (to) { w.push('logged_on<=:t'); r.t = to; }
  const rows = await q(`SELECT logged_on, odometer_km, COALESCE(quantity,litres) qty, fuel_type, cost FROM fuel_logs WHERE ${w.join(' AND ')} ORDER BY logged_on, id`, r);
  if (rows.length < 2) return { distance_km: 0, quantity: 0, km_per_unit: null, per_100km: null, unit: null, fuel_cost: rows.reduce((s, x) => s + num(x.cost), 0), records: rows.length, note: 'At least two fuel records with odometer readings are needed.' };
  const distance = num(rows[rows.length - 1].odometer_km) - num(rows[0].odometer_km); const used = rows.slice(1).reduce((s, x) => s + num(x.qty), 0); const ev = rows[rows.length - 1].fuel_type === 'Electric Charging';
  return { distance_km: distance, quantity: r2(used), unit: ev ? 'kWh' : 'L', ev, km_per_unit: distance > 0 && used > 0 ? r2(distance / used) : null, per_100km: distance > 0 && used > 0 ? r2(used / distance * 100) : null, fuel_cost: r2(rows.slice(1).reduce((s, x) => s + num(x.cost), 0)), records: rows.length };
};
V.fuelSummary = async (id, user) => { await mustVehicle(id, null, user); return V.efficiency(num(id)); };

V.expenseList = async (qs, user, vehicleId) => {
  if (vehicleId) await mustVehicle(vehicleId, null, user);
  const { page, size } = pg(qs); const w = ['v.deleted_at IS NULL']; const r = {}; scope(user, w, r);
  if (vehicleId || nz(qs.vehicle_id)) { w.push('e.vehicle_id=:vid'); r.vid = num(vehicleId || qs.vehicle_id); } if (nz(qs.category)) { w.push('e.category=:c'); r.c = qs.category; }
  if (nz(qs.from)) { w.push('e.expense_date>=:f'); r.f = qs.from; } if (nz(qs.to)) { w.push('e.expense_date<=:to'); r.to = qs.to; } if (nz(qs.q)) { w.push("(LOWER(v.plate) LIKE :s OR LOWER(COALESCE(e.reference,'')) LIKE :s OR LOWER(COALESCE(e.description,'')) LIKE :s)"); r.s = like(qs.q); }
  const from = 'FROM vehicle_expenses e JOIN vehicles v ON v.id=e.vehicle_id WHERE ' + w.join(' AND ');
  const rows = await q(`SELECT e.*, v.plate, v.code vehicle_code, (SELECT vn.name FROM vendors vn WHERE vn.id=e.vendor_id) vendor_name, (SELECT l.status FROM expenses l WHERE l.id=e.ledger_expense_id) ledger_status, (SELECT l.number FROM expenses l WHERE l.id=e.ledger_expense_id) ledger_number ${from} ORDER BY e.expense_date DESC, e.id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`, r); for (const x of rows) { x.expense_date = ymd(x.expense_date); x.amount = num(x.amount); }
  const total = await cntOf('SELECT COUNT(*) n ' + from, r); const byCat = await q(`SELECT e.category, SUM(e.amount) amount ${from} GROUP BY e.category ORDER BY amount DESC`, r);
  return { rows, total, page, size, pages: Math.max(1, Math.ceil(total / size)), by_category: byCat.map((x) => ({ category: x.category, amount: num(x.amount) })), sum: byCat.reduce((s, x) => s + num(x.amount), 0) };
};
const LEDGER_CAT = { Fuel: 'Fuel', Charging: 'Fuel', Maintenance: 'Maintenance', Repairs: 'Maintenance', Toll: 'Tolls', Tolls: 'Tolls', Permit: 'Permits', Permits: 'Permits', Insurance: 'Insurance' };
/** Records a vehicle expense and mirrors it into the company expense ledger (Pending, awaiting finance approval). */
const insertExpense = async (row, t) => {
  const id = await insert('vehicle_expenses', row, t);
  const v = await one('SELECT v.plate, b.name branch FROM vehicles v LEFT JOIN branches b ON b.id=v.branch_id WHERE v.id=:i', { i: row.vehicle_id }, t);
  const lid = await insert('expenses', { number: String(row.number).replace('EXP', 'FLT').slice(0, 20), category: LEDGER_CAT[row.category] || 'Other', user_id: row.entered_by, branch: v && v.branch ? v.branch : null, amount: row.amount, spent_on: row.expense_date, status: 'Pending', created_at: ts(), updated_at: ts() }, t);
  await run('UPDATE vehicle_expenses SET ledger_expense_id=:l WHERE id=:i', { l: lid, i: id }, t);
  return id;
};
V.addExpense = async (id, b, user) => tx(async (t) => {
  const v = await mustVehicle(id, t, user); const e = {}; const amt = num(b.amount, NaN);
  if (!V.EXPENSE_CATEGORIES.includes(b.category)) e.category = 'Select an expense category.'; else if (['Fuel', 'Charging', 'Maintenance', 'Repairs'].includes(b.category)) e.category = `${b.category} expenses are created automatically from fuel transactions and completed maintenance.`;
  let vendorId = null; if (nz(b.vendor_id)) { const vd = await one("SELECT id FROM vendors WHERE id=:i AND deleted_at IS NULL AND status='Active'", { i: num(b.vendor_id) }, t); if (!vd) e.vendor_id = 'Select an active vendor from the directory.'; else vendorId = vd.id; }
  if (!(amt > 0)) e.amount = 'Amount must be greater than zero.'; if (!dateOk(b.expense_date)) e.expense_date = 'Use YYYY-MM-DD.'; else if (b.expense_date > today()) e.expense_date = 'The date cannot be in the future.';
  if (Object.keys(e).length) throw invalid(e);
  if (nz(b.reference) && await one('SELECT id FROM vehicle_expenses WHERE vehicle_id=:v AND reference=:r', { v: v.id, r: String(b.reference).trim() }, t)) bad('Duplicate expense: this reference is already recorded for the vehicle.', 409);
  if (await one("SELECT id FROM vehicle_expenses WHERE vehicle_id=:v AND category=:c AND expense_date=:d AND amount=:a AND COALESCE(description,'')=:ds", { v: v.id, c: b.category, d: b.expense_date, a: amt, ds: nz(b.description) || '' }, t)) bad('Duplicate expense: an identical record already exists.', 409);
  const eid = await insertExpense( { number: uid('EXP'), vehicle_id: v.id, category: b.category, expense_date: b.expense_date, amount: amt, reference: nz(b.reference), description: nz(b.description), trip_ref: nz(b.trip_ref), driver_id: nz(b.driver_id) ? num(b.driver_id) : null, source_type: 'manual', vendor_id: vendorId, entered_by: user.id, created_at: ts(), updated_at: ts() }, t);
  await vlog(user, v.id, 'expense_added', `${b.category} ${amt}`, t); return one('SELECT * FROM vehicle_expenses WHERE id=:i', { i: eid }, t);
});
V.costSummary = async (id, user, qs = {}) => {
  const v = await mustVehicle(id, null, user); const w = ['vehicle_id=:v']; const r = { v: v.id }; if (qs.from) { w.push('expense_date>=:f'); r.f = qs.from; } if (qs.to) { w.push('expense_date<=:t'); r.t = qs.to; }
  const cats = await q(`SELECT category, SUM(amount) amount, COUNT(*) n FROM vehicle_expenses WHERE ${w.join(' AND ')} GROUP BY category`, r); const total = cats.reduce((s, x) => s + num(x.amount), 0);
  const eff = await V.efficiency(v.id, qs.from, qs.to); const dist = eff.distance_km || 0;
  return { total, by_category: cats.map((c) => ({ category: c.category, amount: num(c.amount), count: num(c.n) })), distance_km: dist || null, cost_per_km: dist > 0 ? r2(total / dist) : null, fuel_efficiency: eff, currency: 'XAF' };
};

// ───────────── trips, utilisation & performance (real dispatch / invoice / odometer data)
V.trips = async (id, user, qs = {}) => {
  await mustVehicle(id, null, user); const w = ['j.vehicle_id=:v']; const r = { v: num(id) }; if (qs.from) { w.push('COALESCE(j.completed_at, j.plan_start_at, j.created_at) >= :f'); r.f = qs.from; } if (qs.to) { w.push('COALESCE(j.completed_at, j.plan_start_at, j.created_at) < :t'); r.t = inDays(1, qs.to); }
  return q(`SELECT j.id, j.number, j.status, j.pickup_location, j.destination, j.pickup_date, j.plan_start_at, j.plan_end_at, j.completed_at, j.cargo_weight_kg, s.number shipment_number, d.name driver_name, i.amount revenue FROM dispatch_jobs j JOIN shipments s ON s.id=j.shipment_id LEFT JOIN drivers d ON d.id=j.driver_id LEFT JOIN invoices i ON i.shipment_id=s.id AND i.deleted_at IS NULL WHERE ${w.join(' AND ')} ORDER BY j.id DESC LIMIT 500`, r);
};
const windowOf = (qs, period) => { const to = qs.to || today(); const n = { daily: 1, weekly: 7, monthly: 30, yearly: 365 }[period] || 30; return { from: qs.from || inDays(-(n - 1), to), to }; };
V.performance = async (id, user, qs = {}) => {
  const v = await mustVehicle(id, null, user); const { from, to } = windowOf(qs, qs.period); const days = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1);
  const trips = await V.trips(id, user, { from, to }); const done = trips.filter((x) => x.status === 'Completed');
  const busy = new Set();
  for (const j of trips.filter((x) => !['Cancelled', 'Pending'].includes(x.status))) { const a = ymd(j.plan_start_at || j.pickup_date); const b = ymd(j.completed_at || j.plan_end_at || a); if (!a) continue; for (let d = Date.parse(a); d <= Date.parse(b || a); d += 864e5) { const k = new Date(d).toISOString().slice(0, 10); if (k >= from && k <= to) busy.add(k); } }
  const eff = await V.efficiency(v.id, from, to); const cost = await V.costSummary(id, user, { from, to });
  const mt = await q("SELECT COALESCE(service_date, due_on) s, completed_at FROM maintenance_orders WHERE vehicle_id=:v AND deleted_at IS NULL AND status IN ('In Progress','Waiting for Parts','Completed') AND COALESCE(service_date,due_on) <= :t", { v: v.id, t: to });
  let down = 0; for (const m of mt) { const a = Math.max(Date.parse(ymd(m.s)), Date.parse(from)); const b = Math.min(m.completed_at ? Date.parse(ymd(m.completed_at)) : Date.parse(to), Date.parse(to)); if (b >= a) down += Math.round((b - a) / 864e5) + 1; }
  down = Math.min(down, days); const mc = await one("SELECT COALESCE(SUM(amount),0) a FROM vehicle_expenses WHERE vehicle_id=:v AND category IN ('Maintenance','Repairs') AND expense_date>=:f AND expense_date<=:t", { v: v.id, f: from, t: to });
  const hasRev = done.some((x) => x.revenue != null); const dist = eff.distance_km > 0 ? eff.distance_km : null;
  const fin = V.FINANCE.includes(user.role);
  return { vehicle_id: v.id, plate: v.plate, period: { from, to, days }, total_distance_km: dist, total_trips: trips.length, completed_trips: done.length, utilization_rate: r2(busy.size / days * 100), active_days: busy.size, downtime_days: down, availability_pct: r2((days - down) / days * 100),
    avg_fuel_consumption: eff.per_100km, fuel_unit: eff.unit || null, fuel_efficiency_km_per_unit: eff.km_per_unit,
    fuel_cost: fin ? r2(eff.fuel_cost || 0) : null, fuel_cost_per_km: fin && dist ? r2((eff.fuel_cost || 0) / dist) : null, maintenance_cost: fin ? num(mc.a) : null, operating_cost: fin ? cost.total : null, operating_cost_per_km: fin && dist ? r2(cost.total / dist) : null, revenue: fin ? (hasRev ? done.reduce((s, x) => s + num(x.revenue), 0) : null) : null, data_note: dist ? null : 'Distance needs at least two odometer-bearing fuel records.' };
};
V.utilization = async (id, user, qs = {}) => {
  const per = ['daily', 'weekly', 'monthly', 'yearly'].includes(qs.period) ? qs.period : 'monthly'; const n = { daily: 14, weekly: 12, monthly: 12, yearly: 5 }[per]; const step = { daily: 1, weekly: 7, monthly: 30, yearly: 365 }[per]; const series = [];
  for (let i = n - 1; i >= 0; i--) { const to = inDays(-i * step); const from = inDays(-(step - 1), to); const p = await V.performance(id, user, { from, to }); series.push({ label: step === 1 ? to : `${from} → ${to}`, utilization_rate: p.utilization_rate, trips: p.total_trips, distance_km: p.total_distance_km, downtime_days: p.downtime_days }); }
  return { period: per, series };
};
V.compare = async (ids, user, qs) => { const out = []; for (const i of String(ids || '').split(',').filter(Boolean).slice(0, 8)) out.push(await V.performance(i, user, qs)); return out; };

V.gps = async (id, user) => {
  await mustVehicle(id, null, user); const devs = await q('SELECT id, device_id, imei, status, last_seen_at, last_latitude, last_longitude, last_speed, created_at, updated_at FROM driver_gps_devices WHERE vehicle_id=:v AND deleted_at IS NULL ORDER BY id DESC', { v: num(id) });
  for (const d of devs) { const s = d.last_seen_at ? String(d.last_seen_at instanceof Date ? d.last_seen_at.toISOString() : d.last_seen_at).replace(' ', 'T') : null; d.connected = d.status === 'Active' && !!s && Date.now() - new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z').getTime() < 15 * 60000; }
  const active = devs.find((d) => d.status === 'Active') || null;
  return { active, devices: devs, status: !active ? 'No GPS device linked' : !active.last_seen_at ? 'Device linked, no signal received yet' : active.connected ? 'Connected' : 'Disconnected (no signal in 15 min)' };
};
V.attachGps = async (id, b, user) => tx(async (t) => {
  const v = await mustVehicle(id, t, user); if (!nz(b.device_id)) throw invalid({ device_id: 'Enter the GPS device ID.' });
  const cur = await one("SELECT * FROM driver_gps_devices WHERE vehicle_id=:v AND status='Active' AND deleted_at IS NULL", { v: v.id }, t); const dev = await one('SELECT * FROM driver_gps_devices WHERE device_id=:d AND deleted_at IS NULL', { d: String(b.device_id).trim() }, t);
  if (dev && dev.vehicle_id && String(dev.vehicle_id) !== String(v.id)) bad('This device is already linked to another vehicle.', 409);
  if (cur && dev && cur.id === dev.id) bad('This device is already linked to the vehicle.', 409);
  if (cur) await update('driver_gps_devices', cur.id, { status: 'Replaced', updated_at: ts() }, t);
  if (dev) await update('driver_gps_devices', dev.id, { vehicle_id: v.id, status: 'Active', updated_at: ts() }, t);
  else await insert('driver_gps_devices', { device_id: String(b.device_id).trim(), imei: nz(b.imei), vehicle_id: v.id, status: 'Active', created_at: ts(), updated_at: ts() }, t);
  await vlog(user, v.id, cur ? 'gps_replaced' : 'gps_linked', b.device_id, t); return V.gps(v.id, user);
});

V.audit = async (id, user) => {
  await mustVehicle(id, null, user);
  return { audit: await q("SELECT a.id, a.action, a.detail, a.created_at, u.name user_name FROM fleet_audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.entity='vehicle' AND a.entity_id=:i ORDER BY a.id DESC LIMIT 300", { i: num(id) }), status_history: await q('SELECT h.id, h.from_status, h.to_status, h.reason, h.created_at, u.name user_name FROM vehicle_status_history h LEFT JOIN users u ON u.id=h.user_id WHERE h.vehicle_id=:i ORDER BY h.id DESC', { i: num(id) }) };
};
V.history = async (id, user) => ({ ...(await V.audit(id, user)), ownership: await V.ownership(id, user), assignments: await V.assignments(id, user), documents: await V.documents(id, user, true) });
V.overview = async (id, user) => {
  const v = await V.get(id, user); const perf = await V.performance(id, user, { period: 'monthly' }); const fin = V.FINANCE.includes(user.role);
  const cnt = (sql) => cntOf(sql, { i: v.id });
  return { vehicle: v, performance: fin ? perf : { ...perf, fuel_cost: null, maintenance_cost: null, operating_cost: null, operating_cost_per_km: null, fuel_cost_per_km: null, revenue: null }, counts: { documents: await cnt('SELECT COUNT(*) n FROM vehicle_documents WHERE vehicle_id=:i'), maintenance: await cnt('SELECT COUNT(*) n FROM maintenance_orders WHERE vehicle_id=:i AND deleted_at IS NULL'), fuel: await cnt('SELECT COUNT(*) n FROM fuel_logs WHERE vehicle_id=:i AND deleted_at IS NULL'), trips: await cnt('SELECT COUNT(*) n FROM dispatch_jobs WHERE vehicle_id=:i') }, gps: await V.gps(id, user) };
};
V.eligibilityFor = async (id, qs, user) => { const v = await mustVehicle(id, null, user); return V.eligibility(v, { cargoKg: nz(qs.cargo_kg) ? num(qs.cargo_kg) : undefined, vehicleType: nz(qs.vehicle_type), driverId: nz(qs.driver_id), checkJobs: true, endDate: nz(qs.end_date) }); };
V.eligibleList = async (qs, user) => {
  const w = ['v.deleted_at IS NULL']; const r = {}; scope(user, w, r); if (nz(qs.transporter_id)) { w.push('v.transporter_id=:tr'); r.tr = num(qs.transporter_id); }
  const out = []; for (const v of await q(`SELECT v.* FROM vehicles v WHERE ${w.join(' AND ')} ORDER BY v.plate LIMIT 300`, r)) { const e = await V.eligibility(v, { cargoKg: nz(qs.cargo_kg) ? num(qs.cargo_kg) : undefined, checkJobs: true }); if (e.eligible) out.push({ id: v.id, code: v.code, plate: v.plate, type: v.type, capacity_kg: effectiveCapKg(v), transporter_id: v.transporter_id }); }
  return out;
};

V.generateReminders = async () => {
  const soon = inDays(30);
  for (const d of await q("SELECT d.id, d.vehicle_id, d.doc_type, d.expiry_date, v.plate FROM vehicle_documents d JOIN vehicles v ON v.id=d.vehicle_id WHERE v.deleted_at IS NULL AND d.is_current=:c AND d.status='Verified' AND d.expiry_date IS NOT NULL AND d.expiry_date <= :soon", { c: true, soon })) {
    const ex = ymd(d.expiry_date) < today(); const type = /Insurance/.test(d.doc_type) ? 'Insurance Expiry' : /Permit/.test(d.doc_type) ? 'Permit Expiry' : /Fitness/.test(d.doc_type) ? 'Fitness Certificate Expiry' : 'Document Expiry';
    await notify(type, `${type}: ${d.plate}`, `${d.doc_type} ${ex ? 'expired' : 'expires'} on ${ymd(d.expiry_date)}`, d.vehicle_id, ex ? 'critical' : 'warning', `doc:${d.id}:${ymd(d.expiry_date)}:${ex ? 'x' : 'w'}`);
  }
  for (const v of await q('SELECT id, plate, reg_expiry FROM vehicles WHERE deleted_at IS NULL AND reg_expiry IS NOT NULL AND reg_expiry <= :soon', { soon })) { const ex = ymd(v.reg_expiry) < today(); await notify('Registration Expiry', `Registration Expiry: ${v.plate}`, `Registration ${ex ? 'expired' : 'expires'} on ${ymd(v.reg_expiry)}`, v.id, ex ? 'critical' : 'warning', `reg:${v.id}:${ymd(v.reg_expiry)}:${ex ? 'x' : 'w'}`); }
  for (const m of await V.upcoming({ days: 7 }, null)) await notify('Upcoming Maintenance', `Upcoming Maintenance: ${m.plate}`, `${m.category}: ${m.basis}`, m.vehicle_id, m.overdue ? 'critical' : 'warning', `mnt:${m.vehicle_id}:${m.number}:${m.overdue ? 'x' : 'w'}`);
};
V.notifications = async (qs, user) => {
  await V.generateReminders();
  const { page, size } = pg(qs, 15); const w = ['1=1']; const r = {};
  if (user.transporter_id) { w.push('(n.vehicle_id IS NULL OR v.transporter_id = :tr)'); r.tr = user.transporter_id; }
  if (user.branch_id) { w.push('(n.vehicle_id IS NULL OR v.branch_id = :br)'); r.br = user.branch_id; }
  if (qs.unread === '1') w.push('n.read_at IS NULL'); if (nz(qs.type)) { w.push('n.type=:ty'); r.ty = qs.type; }
  const from = 'FROM fleet_notifications n LEFT JOIN vehicles v ON v.id=n.vehicle_id WHERE ' + w.join(' AND ');
  const rows = await q(`SELECT n.id, n.type, n.severity, n.title, n.body, n.vehicle_id, n.read_at, n.created_at ${from} ORDER BY n.id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  const total = await cntOf('SELECT COUNT(*) n ' + from, r); const unread = await cntOf('SELECT COUNT(*) n ' + from + ' AND n.read_at IS NULL', r);
  return { rows, total, unread, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};
V.markRead = async (id, user) => {
  if (id === 'all') { await run('UPDATE fleet_notifications SET read_at=:n, read_by=:u, updated_at=:n WHERE read_at IS NULL', { n: ts(), u: user.id }); return { all: true }; }
  const n = await one('SELECT id FROM fleet_notifications WHERE id=:i', { i: num(id) }); if (!n) bad('Notification not found.', 404);
  await run('UPDATE fleet_notifications SET read_at=COALESCE(read_at,:n), read_by=:u, updated_at=:n WHERE id=:i', { n: ts(), u: user.id, i: n.id }); return { id: n.id };
};

// ───────────── dashboard, alerts, reports
V.alerts = async (user) => {
  await V.sweep(); await V.generateReminders(); const out = []; const w = ['v.deleted_at IS NULL']; const r = {}; scope(user, w, r); const soon = inDays(30);
  const docs = await q(`SELECT d.id, d.vehicle_id, d.doc_type, d.expiry_date, v.plate FROM vehicle_documents d JOIN vehicles v ON v.id=d.vehicle_id WHERE ${w.join(' AND ')} AND d.is_current=:c AND d.status='Verified' AND d.expiry_date <= :soon ORDER BY d.expiry_date LIMIT 100`, { ...r, c: true, soon });
  for (const d of docs) { const ex = ymd(d.expiry_date) < today(); out.push({ type: /Insurance/.test(d.doc_type) ? 'Insurance Expiry' : /Permit/.test(d.doc_type) ? 'Permit Expiry' : /Fitness/.test(d.doc_type) ? 'Fitness Certificate Expiry' : 'Document Expiry', severity: ex ? 'critical' : 'warning', vehicle_id: d.vehicle_id, plate: d.plate, message: `${d.doc_type} ${ex ? 'expired' : 'expires'} on ${ymd(d.expiry_date)}`, due: ymd(d.expiry_date) }); }
  for (const x of await q(`SELECT v.id, v.plate, v.reg_expiry FROM vehicles v WHERE ${w.join(' AND ')} AND v.reg_expiry <= :soon AND v.status <> 'Retired'`, { ...r, soon })) out.push({ type: 'Registration Expiry', severity: ymd(x.reg_expiry) < today() ? 'critical' : 'warning', vehicle_id: x.id, plate: x.plate, message: `Registration ${ymd(x.reg_expiry) < today() ? 'expired' : 'expires'} on ${ymd(x.reg_expiry)}`, due: ymd(x.reg_expiry) });
  for (const m of (await V.upcoming({}, user)).slice(0, 100)) out.push({ type: 'Upcoming Maintenance', severity: m.overdue ? 'critical' : 'info', vehicle_id: m.vehicle_id, plate: m.plate, message: `${m.category}: ${m.basis}`, due: m.due_on });
  for (const h of await q(`SELECT v.id, v.plate, v.status FROM vehicles v WHERE ${w.join(' AND ')} AND v.status IN ('Compliance Hold','Suspended')`, r)) out.push({ type: h.status === 'Suspended' ? 'Vehicle Suspension' : 'Compliance Hold', severity: 'critical', vehicle_id: h.id, plate: h.plate, message: `Vehicle is ${h.status}`, due: null });
  const ord = { critical: 0, warning: 1, info: 2 }; return out.sort((a, b) => ord[a.severity] - ord[b.severity]);
};
V.dashboard = async (qs, user) => {
  await V.sweep(); const { w, r } = V.where({ ...qs, from: undefined, to: undefined, status: undefined }, user); const W = w.join(' AND '); const fin = V.FINANCE.includes(user.role);
  const c = (extra, ex = {}) => cntOf(`SELECT COUNT(*) n FROM vehicles v WHERE ${W}${extra ? ' AND ' + extra : ''}`, { ...r, ...ex });
  const stats = { total: await c(), active: await c("v.status IN ('Active','Available','Assigned','On Trip')"), available: await c("v.status='Available'"), assigned: await c("v.status='Assigned'"), on_trip: await c("v.status='On Trip'"), under_maintenance: await c("v.status IN ('Under Maintenance','Maintenance')"), inactive: await c("v.status='Inactive'"), suspended: await c("v.status='Suspended'"), expired_insurance: await c('v.insurance_expiry < :t', { t: today() }), expired_registration: await c('v.reg_expiry < :t', { t: today() }), pending_compliance: await c("v.status IN ('Compliance Hold','Pending Registration','Under Verification')"), upcoming_maintenance: (await V.upcoming({}, user)).length };
  const grp = async (col) => (await q(`SELECT COALESCE(${col},'Unspecified') k, COUNT(*) n FROM vehicles v WHERE ${W} GROUP BY COALESCE(${col},'Unspecified') ORDER BY n DESC`, r)).map((x) => ({ label: x.k, value: num(x.n) }));
  const ids = `SELECT v.id FROM vehicles v WHERE ${W}`; const from = qs.from || inDays(-364); const to = qs.to || today();
  const monthly = async (sql) => { const m = {}; for (const x of await q(sql, { ...r, f: from, t: to })) { const k = ymd(x.d).slice(0, 7); m[k] = (m[k] || 0) + num(x.a); } return Object.entries(m).sort().map(([label, value]) => ({ label, value: r2(value) })); };
  const regs = {}; for (const x of await q(`SELECT v.created_at d FROM vehicles v WHERE ${W} AND v.created_at >= :f`, { ...r, f: from })) { const k = ymd(x.d).slice(0, 7); regs[k] = (regs[k] || 0) + 1; }
  const out = { stats, filters_applied: { from, to }, charts: { status: await grp('v.status'), type: await grp('v.type'), registrations: Object.entries(regs).sort().map(([label, value]) => ({ label, value })) } };
  const list = await q(`SELECT v.id, v.plate FROM vehicles v WHERE ${W} ORDER BY v.id LIMIT 300`, r); const perf = []; const f30 = inDays(-29);
  for (const v of list.slice(0, 40)) { const p = await V.performance(v.id, user, { from: f30, to: today() }); if (p.total_trips || p.active_days) perf.push({ label: v.plate, utilization: p.utilization_rate, trips: p.total_trips }); }
  out.charts.utilization = [...perf].sort((a, b) => b.utilization - a.utilization).slice(0, 10).map((x) => ({ label: x.label, value: x.utilization })); out.charts.performance = [...perf].sort((a, b) => b.trips - a.trips).slice(0, 10).map((x) => ({ label: x.label, value: x.trips }));
  if (fin) {
    const e = await one(`SELECT COALESCE(SUM(CASE WHEN category IN ('Fuel','Charging') THEN amount END),0) fuel, COALESCE(SUM(CASE WHEN category IN ('Maintenance','Repairs') THEN amount END),0) maint, COALESCE(SUM(amount),0) total FROM vehicle_expenses WHERE vehicle_id IN (${ids}) AND expense_date>=:f AND expense_date<=:t`, { ...r, f: from, t: to });
    let dist = 0; let n = 0; let cons = 0; for (const v of list.slice(0, 200)) { const ef = await V.efficiency(v.id, from, to); if (ef.distance_km > 0) { dist += ef.distance_km; if (ef.per_100km && !ef.ev) { cons += ef.per_100km; n++; } } }
    out.finance = { fuel: num(e.fuel), maintenance: num(e.maint), total: num(e.total), avg_cost_per_km: dist > 0 ? r2(num(e.total) / dist) : null, avg_fuel_consumption_per_100km: n ? r2(cons / n) : null, operating_cost: num(e.total), distance_km: dist || null, currency: 'XAF' };
    const ex = (cats) => `SELECT expense_date d, amount a FROM vehicle_expenses WHERE vehicle_id IN (${ids}) ${cats ? `AND category IN (${cats})` : ''} AND expense_date>=:f AND expense_date<=:t`;
    out.charts.fuel_expenses = await monthly(ex("'Fuel','Charging'")); out.charts.maintenance_expenses = await monthly(ex("'Maintenance','Repairs'")); out.charts.operating_cost = await monthly(ex(null));
  } else out.finance = null;
  out.recent = {
    registered: await q(`SELECT v.id, v.code, v.plate, v.type, v.status, v.created_at FROM vehicles v WHERE ${W} ORDER BY v.id DESC LIMIT 5`, r),
    assigned: await q(`SELECT a.id, a.number, a.kind, a.assignment_type, a.created_at, v.id vehicle_id, v.plate, d.name driver_name FROM vehicle_assignments a JOIN vehicles v ON v.id=a.vehicle_id LEFT JOIN drivers d ON d.id=a.driver_id WHERE ${W} ORDER BY a.id DESC LIMIT 5`, r),
    insurance_expiry: await q(`SELECT v.id, v.plate, v.insurance_expiry FROM vehicles v WHERE ${W} AND v.insurance_expiry IS NOT NULL AND v.insurance_expiry <= :soon ORDER BY v.insurance_expiry LIMIT 5`, { ...r, soon: inDays(30) }),
    maintenance: (await V.upcoming({}, user)).slice(0, 5), fuel: fin ? await q(`SELECT f.id, f.logged_on, f.fuel_type, COALESCE(f.quantity,f.litres) quantity, f.cost, v.plate, v.id vehicle_id FROM fuel_logs f JOIN vehicles v ON v.id=f.vehicle_id WHERE f.deleted_at IS NULL AND ${W} ORDER BY f.id DESC LIMIT 5`, r) : [],
    inspections: await q(`SELECT m.id, m.number, m.service_date, m.inspection_passed, m.status, v.plate, v.id vehicle_id FROM maintenance_orders m JOIN vehicles v ON v.id=m.vehicle_id WHERE m.deleted_at IS NULL AND m.category='Vehicle Inspection' AND ${W} ORDER BY m.id DESC LIMIT 5`, r),
  };
  for (const x of out.recent.registered) x.created_at = ymd(x.created_at); for (const x of out.recent.insurance_expiry) x.insurance_expiry = ymd(x.insurance_expiry);
  for (const x of out.recent.fuel) x.logged_on = ymd(x.logged_on); for (const x of out.recent.inspections) x.service_date = ymd(x.service_date); for (const x of out.recent.assigned) x.created_at = ymd(x.created_at);
  return out;
};

/** Dispatch hooks: a departed job puts the vehicle On Trip; when the trip ends or the vehicle is released its availability is recalculated from real state. */
V.markOnTrip = async (vehicleId, t) => { if (!vehicleId) return; const v = await one('SELECT * FROM vehicles WHERE id=:i', { i: vehicleId }, t); if (v && ['Available', 'Assigned', 'Active'].includes(v.status)) await setStatus(v, 'On Trip', 'Dispatched on a trip', null, t); };
V.afterTrip = async (vehicleId, t) => {
  if (!vehicleId) return; const v = await one('SELECT * FROM vehicles WHERE id=:i', { i: vehicleId }, t); if (!v || v.status !== 'On Trip') return;
  const busy = await cntOf("SELECT COUNT(*) n FROM dispatch_jobs WHERE vehicle_id=:i AND status IN ('Dispatched','In Transit','Delayed')", { i: vehicleId }, t); if (busy) return;
  const c = await V.compliance(v, t); const open = await openCritical(vehicleId, t);
  const drv = await cntOf("SELECT COUNT(*) n FROM vehicle_assignments WHERE vehicle_id=:i AND kind='driver' AND status='Active'", { i: vehicleId }, t);
  await setStatus(v, open ? 'Under Maintenance' : !c.compliant ? 'Compliance Hold' : drv ? 'Assigned' : 'Available', 'Trip ended', null, t);
};

V.REPORTS = ['utilization', 'performance', 'fuel', 'maintenance', 'downtime', 'operating-cost', 'transporter', 'trips', 'compliance', 'expenses'];
V.report = async (kind, qs, user) => {
  if (!V.REPORTS.includes(kind)) bad('Unknown report.', 404);
  if (['operating-cost', 'expenses', 'fuel', 'maintenance'].includes(kind) && !V.FINANCE.includes(user.role)) bad('You do not have permission to view financial reports.', 403);
  if (kind === 'compliance') return V.complianceReport(qs, user);
  const { w, r } = V.where(qs, user); const vs = await q(`SELECT v.id, v.code, v.plate, v.type, v.status, t.name transporter_name FROM vehicles v LEFT JOIN transporters t ON t.id=v.transporter_id WHERE ${w.join(' AND ')} ORDER BY v.plate LIMIT 300`, r);
  const { from, to } = windowOf(qs, qs.period); const rows = [];
  if (kind === 'trips') { for (const v of vs) for (const j of await V.trips(v.id, user, { from, to })) rows.push({ code: v.code, plate: v.plate, trip: j.number, shipment: j.shipment_number, status: j.status, from: j.pickup_location, to: j.destination, driver: j.driver_name, completed_at: ymd(j.completed_at) }); return { rows, total: rows.length, period: { from, to } }; }
  for (const v of vs) {
    const p = await V.performance(v.id, user, { from, to });
    rows.push({ code: v.code, plate: v.plate, type: v.type, transporter: v.transporter_name, status: v.status, distance_km: p.total_distance_km, trips: p.total_trips, completed_trips: p.completed_trips, utilization_pct: p.utilization_rate, downtime_days: p.downtime_days, availability_pct: p.availability_pct, fuel_per_100km: p.avg_fuel_consumption, fuel_cost: p.fuel_cost, fuel_cost_per_km: p.fuel_cost_per_km, maintenance_cost: p.maintenance_cost, operating_cost: p.operating_cost, operating_cost_per_km: p.operating_cost_per_km, revenue: p.revenue });
  }
  if (kind === 'transporter') { const g = {}; for (const x of rows) { const k = x.transporter || 'Company / unassigned'; const a = g[k] || (g[k] = { transporter: k, vehicles: 0, trips: 0, distance_km: 0 }); a.vehicles++; a.trips += x.trips; a.distance_km += x.distance_km || 0; } return { rows: Object.values(g), total: Object.keys(g).length, period: { from, to } }; }
  const pick = { utilization: ['code', 'plate', 'type', 'trips', 'completed_trips', 'utilization_pct', 'availability_pct'], performance: ['code', 'plate', 'type', 'distance_km', 'trips', 'completed_trips', 'utilization_pct', 'fuel_per_100km', 'operating_cost_per_km', 'revenue'], fuel: ['code', 'plate', 'distance_km', 'fuel_per_100km', 'fuel_cost', 'fuel_cost_per_km'], maintenance: ['code', 'plate', 'maintenance_cost', 'downtime_days'], downtime: ['code', 'plate', 'status', 'downtime_days', 'availability_pct'], 'operating-cost': ['code', 'plate', 'distance_km', 'fuel_cost', 'maintenance_cost', 'operating_cost', 'operating_cost_per_km'], expenses: ['code', 'plate', 'fuel_cost', 'maintenance_cost', 'operating_cost'] }[kind];
  return { rows: rows.map((x) => Object.fromEntries(pick.map((k) => [k, x[k]]))), total: rows.length, period: { from, to } };
};
V.exportRows = async (kind, qs, user) => {
  if (kind === 'vehicles') { const d = await V.list({ ...qs, page: 1, size: 200 }, user); return d.rows.map((x) => ({ vehicle_id: x.code, registration: x.plate, name: x.vehicle_name, type: x.type, category: x.category, manufacturer: x.manufacturer, model: x.model, year: x.year, owner_transporter: x.transporter_name || x.owner_name, driver: x.driver_name, insurance: x.insurance_status, maintenance: x.maintenance_status, status: x.status })); }
  return (await V.report(kind, qs, user)).rows;
};

module.exports = V;
