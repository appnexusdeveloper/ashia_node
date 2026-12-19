'use strict';
/**
 * International Freight: one service for the nine portal screens. CRUD + validation are driven by src/support/IntlConfig.js;
 * workflow rules (route/leg connectivity, border + customs status flows, partner approval, air/sea status events) are the hooks below.
 * Nothing here fabricates official clearance, flight or vessel data: every status change is a manual, user-attributed, time-stamped record.
 */
const fs = require('node:fs');
const path = require('node:path');
const { sequelize: sq } = require('../models');
const dbBool = (v) => (sq.getDialect() === 'postgres' ? !!v : (v ? 1 : 0));   // Postgres boolean columns reject 0/1
const { R, REF_TABLES, DOC_TYPES, MODES } = require('../support/IntlConfig');
const Access = require('../support/Access');

const S = {};
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const q = (sql, r = {}, t) => sq.query(sql, { replacements: r, type: 'SELECT', transaction: t });
const run = (sql, r = {}, t) => sq.query(sql, { replacements: r, transaction: t });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const ts = (d = new Date()) => d.toISOString().slice(0, 19).replace('T', ' ');
const today = () => new Date().toISOString().slice(0, 10);
const APPROVER = ['super_admin', 'operations_manager'];
const FIN = ['super_admin', 'finance_manager', 'operations_manager'];
const BANK = ['super_admin', 'finance_manager'];
const role = (u) => (u && u.role) || 'super_admin';
const UPLOAD_DIR = path.join(__dirname, '../../storage/international');
const FILE_OK = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };

const tableOf = (key) => (R[key] ? R[key].table : REF_TABLES[key][0]);
const labelOf = (key) => (R[key] ? R[key].label : REF_TABLES[key][1]);
const res = (key) => { const r = R[key]; if (!r) throw err(404, 'Unknown resource.'); return r; };
const dbf = (r) => r.fields.filter((f) => !f.virtual);
const parseTags = (v) => { if (Array.isArray(v)) return v; try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch (e) { return v ? String(v).split(',').map((x) => x.trim()).filter(Boolean) : []; } };

// ───────────────────────────── permissions / audit / events
S.canView = (u) => Access.can(u, 'international');
S.assertWrite = (u) => { if (!Access.canWrite(u)) throw err(403, 'You have read-only access to International Freight.'); };
S.assertApprover = (u) => { S.assertWrite(u); if (!APPROVER.includes(role(u))) throw err(403, 'Only a Super Admin or Operations Manager can approve, verify or clear.'); };
S.canFin = (u) => FIN.includes(role(u));

async function audit(u, action, entity, id, shipmentId, details, ip) {
  await run('INSERT INTO international_freight_audit_logs (user_id,user_name,action,entity,entity_id,shipment_id,details,ip,created_at,updated_at) VALUES (:u,:n,:a,:e,:i,:s,:d,:ip,:t,:t)',
    { u: u ? u.id : null, n: u ? u.name : null, a: action, e: entity, i: id || null, s: shipmentId || null, d: typeof details === 'string' ? details : JSON.stringify(details || {}), ip: (ctxIp(u) || null), t: ts() });
}
const ctxIp = () => null;

const SHIP_UPDATE_TYPES = ['Departed', 'Arrived', 'Cleared', 'Crossing Completed', 'Handed Over'];
/** Records an international event on the shipment timeline, notifies the customer and (for departures) advances the shipment through ShipmentOps. */
async function shipmentEvent(shipmentId, module, refId, type, description, location, u, { notify = true, advance } = {}) {
  if (!shipmentId) return;
  const at = ts();
  await run('INSERT INTO international_shipment_events (shipment_id,module,ref_id,event_type,description,location,occurred_at,user_id,created_at,updated_at) VALUES (:s,:m,:r,:e,:d,:l,:t,:u,:t,:t)', { s: shipmentId, m: module, r: refId || null, e: type, d: String(description).slice(0, 500), l: location || null, t: at, u: u ? u.id : null });
  await run("INSERT INTO shipment_tracking_events (shipment_id,event_type,location,description,source,occurred_at,recorded_by,created_at) VALUES (:s,:e,:l,:d,'Manual',:t,:u,:t)", { s: shipmentId, e: String(type).slice(0, 40), l: location || null, d: String(description).slice(0, 500), t: at, u: u ? u.id : null }).catch(() => {});
  await run('UPDATE shipments SET milestone = :m WHERE id = :i', { m: String(type).slice(0, 40), i: shipmentId }).catch(() => {});
  if (advance) { try { await require('./ShipmentOps').recordInternationalProgress(shipmentId, { status: advance, location, remarks: description, description }, { user: u, ip: null }); } catch (e) { /* preserve the recorded freight event if a shipment cannot be advanced */ } }
  if (notify) {
    const sh = await one('SELECT customer_id, number FROM shipments WHERE id = :i', { i: shipmentId });
    if (sh) await require('./Notifier').notify(sh.customer_id, 'shipment', `${type} - ${sh.number}`, description, { shipment_id: shipmentId, module }).catch(() => {});
  }
}
S.shipmentEvent = shipmentEvent;

// ───────────────────────────── coercion / validation
const isoDT = (v) => { if (v == null || v === '') return null; const d = new Date(String(v).length === 16 ? `${v}:00` : v); if (Number.isNaN(d.getTime())) return undefined; return /T|Z/.test(String(v)) || String(v).length > 10 ? String(v).replace('T', ' ').replace(/\.\d+Z?$|Z$/, '').padEnd(19, ':00').slice(0, 19) : `${v} 00:00:00`; };
function coerce(f, v, errors) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return f.t === 'bool' ? dbBool(0) : null;
  const bad = (m) => { errors[f.k] = m; return undefined; };
  switch (f.t) {
    case 'number': { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : bad(`${f.l} must be a non-negative number.`); }
    case 'int': { const n = Number(v); return Number.isInteger(n) && n >= 0 ? n : bad(`${f.l} must be a whole number.`); }
    case 'bool': return dbBool(v === true || v === 1 || v === '1' || v === 'true' || v === 'on');
    case 'date': return /^\d{4}-\d{2}-\d{2}$/.test(String(v).slice(0, 10)) && !Number.isNaN(new Date(String(v).slice(0, 10)).getTime()) ? String(v).slice(0, 10) : bad(`${f.l} is not a valid date.`);
    case 'datetime': { const x = isoDT(v); return x === undefined ? bad(`${f.l} is not a valid date/time.`) : x; }
    case 'select': return !f.o || f.o.includes(v) ? String(v) : bad(`${f.l}: "${v}" is not a supported value.`);
    case 'ref': { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : bad(`${f.l} is invalid.`); }
    case 'tags': return JSON.stringify(parseTags(v));
    default: return String(v).slice(0, f.t === 'textarea' ? 4000 : 190);
  }
}

async function refExists(key, id, t) { const r = await one(`SELECT id FROM ${tableOf(key)} WHERE id = :i`, { i: id }, t); return !!r; }
const shipRow = (id, t) => one('SELECT s.id, s.number, s.booking_id, s.customer_id, s.status, s.service FROM shipments s WHERE s.id = :i AND s.deleted_at IS NULL', { i: id }, t);

const HOOKS = {};
S.HOOKS = HOOKS;

async function save(key, id, input, u, t) {
  const r = res(key); const isNew = !id; const errors = {};
  const old = isNew ? {} : await one(`SELECT * FROM ${r.table} WHERE id = :i`, { i: id }, t);
  if (!isNew && !old) throw err(404, 'Record not found.');
  const row = { ...old };
  for (const f of dbf(r)) {
    if (f.ro && !isNew) continue;
    let v = input[f.k];
    if (f.ro && isNew && !(f.def !== undefined)) v = undefined;
    if (f.ro && isNew) v = undefined;
    if (isNew && v === undefined && f.def !== undefined) v = f.def;
    const c = coerce(f, v, errors); if (c !== undefined) row[f.k] = c;
  }
  if (isNew) for (const f of dbf(r)) if (f.ro && f.def !== undefined) row[f.k] = f.def;
  const virt = {}; for (const f of r.fields.filter((x) => x.virtual)) if (input[f.k] !== undefined) virt[f.k] = f.t === 'multiref' ? [].concat(input[f.k] || []).filter(Boolean).map(Number) : parseTags(input[f.k]);
  for (const f of r.fields) {
    if (f.req && !f.virtual && (row[f.k] === undefined || row[f.k] === null || row[f.k] === '')) errors[f.k] = `${f.l} is required.`;
    if (f.t === 'ref' && row[f.k] != null && !errors[f.k] && (isNew || row[f.k] !== old[f.k]) && !(await refExists(f.ref, row[f.k], t))) errors[f.k] = `${f.l} does not exist.`;
    if (f.uniq && row[f.k] && !errors[f.k]) { const d = await one(`SELECT id FROM ${r.table} WHERE LOWER(${f.k}) = LOWER(:v) AND id <> :i`, { v: row[f.k], i: id || 0 }, t); if (d) errors[f.k] = `${f.l} "${row[f.k]}" already exists.`; }
  }
  if (HOOKS[key] && HOOKS[key].before) await HOOKS[key].before(row, { isNew, old, errors, virt, u, t, input });
  if (Object.keys(errors).length) throw err(422, Object.values(errors)[0], errors);
  const names = dbf(r).map((f) => f.k).filter((k) => row[k] !== undefined);
  const now = ts();
  if (isNew) {
    const vals = Object.fromEntries(names.map((k) => [k, row[k]]));
    await run(`INSERT INTO ${r.table} (${names.join(',')},ref,created_by,created_at,updated_at) VALUES (${names.map((k) => `:${k}`).join(',')},:__ref,:__u,:__t,:__t)`, { ...vals, __ref: `TMP${Date.now()}${Math.random()}`.slice(0, 24), __u: u ? u.id : null, __t: now }, t);
    const [{ id: nid }] = await q(`SELECT id FROM ${r.table} WHERE ref LIKE 'TMP%' ORDER BY id DESC LIMIT 1`, {}, t);
    id = nid; await run(`UPDATE ${r.table} SET ref = :r WHERE id = :i`, { r: `${r.prefix}-${String(id).padStart(5, '0')}`, i: id }, t);
  } else {
    const changed = names.filter((k) => row[k] !== old[k]);
    if (changed.length) await run(`UPDATE ${r.table} SET ${changed.map((k) => `${k} = :${k}`).join(',')}, updated_at = :__t WHERE id = :__i`, { ...Object.fromEntries(changed.map((k) => [k, row[k]])), __t: now, __i: id }, t);
  }
  const fresh = await one(`SELECT * FROM ${r.table} WHERE id = :i`, { i: id }, t);
  if (HOOKS[key] && HOOKS[key].after) await HOOKS[key].after(fresh, { isNew, old, virt, u, t });
  await audit(u, isNew ? 'create' : 'update', key, id, fresh.shipment_id, isNew ? { ref: fresh.ref } : Object.fromEntries(names.filter((k) => row[k] !== old[k]).map((k) => [k, [old[k], row[k]]])));
  return fresh;
}

// ───────────────────────────── generic list / get / create / update
function present(r, row, u) {
  if (!row) return row; const o = { ...row };
  for (const f of r.fields) {
    if (f.t === 'tags' && o[f.k] !== undefined) o[f.k] = parseTags(o[f.k]);
    if (f.t === 'bool') o[f.k] = !!o[f.k];
    if (f.k === 'bank_details' && !BANK.includes(role(u))) o[f.k] = o[f.k] ? '••• restricted •••' : null;
    if (f.fin && !FIN.includes(role(u))) o[f.k] = null;
  }
  return o;
}
async function labels(r, rows) {
  for (const f of r.fields.filter((x) => x.t === 'ref')) {
    const ids = [...new Set(rows.map((x) => x[f.k]).filter(Boolean))]; if (!ids.length) continue;
    const m = Object.fromEntries((await q(`SELECT id, ${labelOf(f.ref)} AS l FROM ${tableOf(f.ref)} WHERE id IN (${ids.map(Number).join(',')})`)).map((x) => [x.id, x.l]));
    for (const x of rows) x[`${f.k}_label`] = m[x[f.k]] || null;
  }
  return rows;
}
S.list = async (key, qs, u) => {
  const r = res(key); const where = ['1=1']; const rep = {};
  const page = Math.max(1, parseInt(qs.page, 10) || 1); const per = Math.min(100, Math.max(1, parseInt(qs.per_page, 10) || 15));
  if (qs.search) { where.push(`(${[...r.search, 'ref'].map((c) => `LOWER(COALESCE(${c},'')) LIKE :s`).join(' OR ')})`); rep.s = `%${String(qs.search).toLowerCase()}%`; }
  for (const f of r.fields) { if (f.virtual || qs[f.k] === undefined || qs[f.k] === '' || !['select', 'ref'].includes(f.t)) continue; where.push(`${f.k} = :f_${f.k}`); rep[`f_${f.k}`] = qs[f.k]; }
  if (qs.from) { where.push('created_at >= :from'); rep.from = `${qs.from} 00:00:00`; } if (qs.to) { where.push('created_at <= :to'); rep.to = `${qs.to} 23:59:59`; }
  const cols = ['id', 'ref', 'created_at', ...dbf(r).map((f) => f.k)]; const sort = cols.includes(qs.sort) ? qs.sort : 'id'; const dir = String(qs.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const [{ n }] = await q(`SELECT COUNT(*) n FROM ${r.table} WHERE ${where.join(' AND ')}`, rep);
  const rows = await q(`SELECT * FROM ${r.table} WHERE ${where.join(' AND ')} ORDER BY ${sort} ${dir} LIMIT ${per} OFFSET ${(page - 1) * per}`, rep);
  await labels(r, rows);
  return { items: rows.map((x) => present(r, x, u)), total: Number(n), page, per_page: per, pages: Math.max(1, Math.ceil(Number(n) / per)) };
};
S.get = async (key, id, u) => {
  const r = res(key); const row = await one(`SELECT * FROM ${r.table} WHERE id = :i`, { i: id });
  if (!row) throw err(404, `${r.prefix} record not found.`);
  await labels(r, [row]); const out = present(r, row, u);
  if (HOOKS[key] && HOOKS[key].detail) out.detail = await HOOKS[key].detail(row, u);
  return out;
};
S.create = (key, body, u) => { S.assertWrite(u); return sq.transaction((t) => save(key, null, body || {}, u, t)).then((x) => S.get(key, x.id, u)); };
S.update = (key, id, body, u) => { S.assertWrite(u); return sq.transaction((t) => save(key, id, body || {}, u, t)).then(() => S.get(key, id, u)); };

/** Status change with flow validation, evidence rules, event + notification. */
S.setStatus = async (key, id, body, u) => {
  S.assertWrite(u); const r = res(key); body = body || {}; const to = body.status;
  const row = await one(`SELECT * FROM ${r.table} WHERE id = :i`, { i: id }); if (!row) throw err(404, 'Record not found.');
  const sf = r.statusField || 'status'; const f = r.fields.find((x) => x.k === sf);
  if (!to || (f.o && !f.o.includes(to))) throw err(422, 'Select a valid status.', { status: 'Unsupported status.' });
  if (row[sf] === to) throw err(422, `Already "${to}".`, { status: 'No change.' });
  if (r.flow && !(r.flow[row[sf]] || []).includes(to)) throw err(422, `Invalid status transition: ${row[sf]} → ${to}.`, { status: `Allowed next: ${(r.flow[row[sf]] || []).join(', ') || 'none (final state)'}` });
  if (['Cleared', 'Rejected'].includes(to) || key === 'partners' || key === 'countries') S.assertApprover(u);
  const x = { from: row[sf], to, body, u, row };
  return sq.transaction(async (t) => {
    let extra = {}; if (HOOKS[key] && HOOKS[key].status) extra = (await HOOKS[key].status({ ...x, t })) || {};
    const cols = { [sf]: to, ...extra };
    await run(`UPDATE ${r.table} SET ${Object.keys(cols).map((k) => `${k} = :${k}`).join(',')}, updated_at = :__t WHERE id = :__i`, { ...cols, __t: ts(), __i: id }, t);
    await audit(u, 'status', key, id, row.shipment_id, { from: row[sf], to, note: body.remarks || body.notes || null });
    return true;
  }).then(async () => { if (HOOKS[key] && HOOKS[key].afterStatus) await HOOKS[key].afterStatus({ ...x, id }); return S.get(key, id, u); });
};

// ───────────────────────────── helpers: documents
S.listDocs = async (ownerType, ownerId) => q('SELECT d.id, d.doc_type, d.original_name, d.mime, d.size, d.status, d.verified_at, d.verify_note, d.expires_on, d.created_at, u.name uploaded_by, v.name verified_by FROM international_documents d LEFT JOIN users u ON u.id = d.uploaded_by LEFT JOIN users v ON v.id = d.verified_by WHERE d.owner_type = :o AND d.owner_id = :i ORDER BY d.id DESC', { o: ownerType, i: ownerId });
const OWNERS = { customs: 'customs', borders: 'borders', partners: 'partners', air_bookings: 'air_bookings', sea_bookings: 'sea_bookings', air_carriers: 'air_carriers', shipping_lines: 'shipping_lines', routes: 'routes' };
S.upload = async (ownerType, ownerId, body, file, u) => {
  S.assertWrite(u);
  if (!OWNERS[ownerType]) throw err(422, 'Unsupported document owner.', { owner_type: 'Unsupported.' });
  if (!DOC_TYPES.includes(body.doc_type)) throw err(422, 'Select a valid document type.', { doc_type: 'Select a valid document type.' });
  if (!file || !file.buffer || !file.size) throw err(422, 'Choose a file to upload.', { file: 'A file is required.' });
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (!FILE_OK[ext]) throw err(422, `File type ${ext || '(none)'} is not allowed. Use PDF, image, Word or Excel files.`, { file: 'Unsupported file type.' });
  if (file.size > 10 * 1024 * 1024) throw err(422, 'File is larger than 10 MB.', { file: 'Too large.' });
  if (body.expires_on && !/^\d{4}-\d{2}-\d{2}$/.test(body.expires_on)) throw err(422, 'Invalid expiry date.', { expires_on: 'Invalid date.' });
  const row = await one(`SELECT * FROM ${R[ownerType].table} WHERE id = :i`, { i: ownerId }); if (!row) throw err(404, 'Record not found.');
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const stored = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${ext}`; fs.writeFileSync(path.join(UPLOAD_DIR, stored), file.buffer);
  await run('INSERT INTO international_documents (owner_type,owner_id,shipment_id,doc_type,original_name,path,mime,size,status,expires_on,uploaded_by,created_at,updated_at) VALUES (:o,:i,:s,:d,:n,:p,:m,:z,\'Pending\',:e,:u,:t,:t)',
    { o: ownerType, i: ownerId, s: row.shipment_id || null, d: body.doc_type, n: path.basename(file.originalname).slice(0, 250), p: stored, m: FILE_OK[ext], z: file.size, e: body.expires_on || null, u: u.id, t: ts() });
  if (ownerType === 'customs') await run('INSERT INTO international_customs_events (declaration_id,event_type,notes,user_id,user_name,created_at,updated_at) VALUES (:i,\'Document uploaded\',:n,:u,:un,:t,:t)', { i: ownerId, n: body.doc_type, u: u.id, un: u.name, t: ts() });
  await audit(u, 'upload', ownerType, ownerId, row.shipment_id, { doc_type: body.doc_type });
  return S.listDocs(ownerType, ownerId);
};
S.verifyDoc = async (docId, body, u) => {
  S.assertApprover(u); const d = await one('SELECT * FROM international_documents WHERE id = :i', { i: docId }); if (!d) throw err(404, 'Document not found.');
  const st = body.status === 'Rejected' ? 'Rejected' : 'Verified';
  if (st === 'Rejected' && !body.note) throw err(422, 'A reason is required to reject a document.', { note: 'Required.' });
  await run('UPDATE international_documents SET status=:s, verified_by=:u, verified_at=:t, verify_note=:n, updated_at=:t WHERE id=:i', { s: st, u: u.id, t: ts(), n: body.note || null, i: docId });
  if (d.owner_type === 'customs') await run('INSERT INTO international_customs_events (declaration_id,event_type,notes,user_id,user_name,created_at,updated_at) VALUES (:i,:e,:n,:u,:un,:t,:t)', { i: d.owner_id, e: `Document ${st.toLowerCase()}`, n: `${d.doc_type}${body.note ? ` - ${body.note}` : ''}`, u: u.id, un: u.name, t: ts() });
  await audit(u, `doc-${st.toLowerCase()}`, d.owner_type, d.owner_id, d.shipment_id, { doc: d.doc_type });
  return S.listDocs(d.owner_type, d.owner_id);
};
S.docFile = async (id) => { const d = await one('SELECT * FROM international_documents WHERE id = :i', { i: id }); if (!d) throw err(404, 'Document not found.'); const p = path.join(UPLOAD_DIR, d.path); if (!fs.existsSync(p)) throw err(404, 'File is missing from storage.'); return { path: p, name: d.original_name }; };

// ───────────────────────────── countries
HOOKS.countries = {
  async after() { await require('./OperatingCountries').refresh(true); },
  before(row, { errors }) {
    if (row.iso2) { row.iso2 = String(row.iso2).toUpperCase(); if (!/^[A-Z]{2}$/.test(row.iso2)) errors.iso2 = 'ISO Alpha-2 must be 2 letters.'; }
    if (row.iso3) { row.iso3 = String(row.iso3).toUpperCase(); if (!/^[A-Z]{3}$/.test(row.iso3)) errors.iso3 = 'ISO Alpha-3 must be 3 letters.'; }
    if (row.currency_code) { row.currency_code = String(row.currency_code).toUpperCase(); if (!/^[A-Z]{3}$/.test(row.currency_code)) errors.currency_code = 'Currency code must be 3 letters.'; }
  },
  async detail(row) {
    const id = row.id; const n = async (sql) => Number((await q(sql, { i: id }))[0].n);
    return {
      routes: await q('SELECT id, ref, name, mode, status FROM international_routes WHERE origin_country_id = :i OR destination_country_id = :i ORDER BY id DESC LIMIT 50', { i: id }),
      ports: await q('SELECT id, ref, name, port_code, status FROM sea_ports WHERE country_id = :i', { i: id }),
      airports: await q('SELECT id, ref, name, iata_code, status FROM airports WHERE country_id = :i', { i: id }),
      requirements: await q('SELECT id, declaration_type, cargo_type, document_type, mandatory FROM country_customs_requirements WHERE country_id = :i ORDER BY declaration_type, document_type', { i: id }),
      shipments: await n('SELECT COUNT(DISTINCT shipment_id) n FROM (SELECT shipment_id, origin_country_id o, destination_country_id d FROM international_customs_declarations UNION ALL SELECT shipment_id, origin_country_id, destination_country_id FROM international_multi_leg_routes) x WHERE (o = :i OR d = :i)'),
    };
  },
  async status({ to, row, t }) {
    if (to === 'Inactive') { const [{ n }] = await q("SELECT COUNT(*) n FROM international_routes WHERE status = 'Active' AND (origin_country_id = :i OR destination_country_id = :i)", { i: row.id }, t); if (Number(n)) throw err(409, `${n} active route(s) use this country. Deactivate or change those routes first.`); }
  },
};
/** Seeds countries (ISO 3166 data from @sil/data) and the airports / ports already maintained in MobileReference. Idempotent; only fills an empty table. */
const REGION = { Africa: 'Central Africa (CEMAC)', Europe: 'Europe', Asia: 'Asia', 'North America': 'North America', 'South America': 'South America', Oceania: 'Oceania' };
S.ensureReference = async () => {
  const [{ n }] = await q('SELECT COUNT(*) n FROM countries'); const t = ts();
  if (!Number(n)) {
    const { countries } = require('@sil/data'); let i = 0;
    for (const c of countries) {
      if (!c.alpha2 || !c.alpha3 || c.alpha2 === 'XN') continue;
      await run('INSERT INTO countries (ref,name,iso2,iso3,dial_code,currency,currency_code,languages,trade_region,status,created_at,updated_at) VALUES (:r,:n,:a,:b,:d,:c,:c,:l,:g,:st,:t,:t)',
        { st: 'Active', r: 'CTRY-' + String(++i).padStart(5, '0'), n: c.name, a: c.alpha2, b: c.alpha3, d: c.phoneCode || null, c: c.currency || null, l: (c.languages || []).join(', '), g: c.continent === 'Africa' ? (['CM','TD','CF','CG','GA','GQ'].includes(c.alpha2) ? 'Central Africa (CEMAC)' : 'Africa (other)') : (REGION[c.continent] || null), t });
    }
  }
  if (!Number(n)) await run("UPDATE countries SET operating_registration = :on WHERE iso2 IN ('TD','CM','CF','GA','CG','NE','NG','IN')", { on: true }).catch(() => {});   // first seed only: later changes belong to the admin toggle
  const META = require('../support/MobileReference').META || {};
  const cid = async (iso) => { const c = await one('SELECT id FROM countries WHERE iso2 = :c', { c: iso }); return c && c.id; };
  const [{ a }] = await q('SELECT COUNT(*) a FROM airports'); const [{ p }] = await q('SELECT COUNT(*) p FROM sea_ports');
  if (!Number(a)) {
    // Bulk insert (thousands of worldwide airports): one country lookup, chunked multi-row inserts inside a single transaction.
    const iso = new Map((await q('SELECT id, iso2 FROM countries')).map((c) => [c.iso2, c.id])); const seen = new Set(); const rows = []; let i = 0;
    for (const x of META.airports || []) { const c = iso.get(x.country); if (!c || !x.id || seen.has(x.id)) continue; seen.add(x.id); rows.push({ ref: 'APT-' + String(++i).padStart(5, '0'), name: x.name, iata_code: x.id, country_id: c, cargo_capable: true, status: 'Operational', created_at: t, updated_at: t }); }
    await sq.transaction(async (tx) => { for (let k = 0; k < rows.length; k += 500) await sq.getQueryInterface().bulkInsert('airports', rows.slice(k, k + 500), { transaction: tx }); });
  }
  if (!Number(p)) { let i = 0; for (const x of META.ports || []) { const c = await cid(x.country); if (!c) continue; await run('INSERT INTO sea_ports (ref,name,port_code,country_id,port_type,status,created_at,updated_at) VALUES (:r,:n,:i,:c,:pt,:st,:t,:t)', { pt: 'Seaport', st: 'Operational', r: 'PORT-' + String(++i).padStart(5, '0'), n: x.name, i: x.id, c, t }); } }
};

// ───────────────────────────── routes & corridors
HOOKS.routes = {
  async before(row, { errors, virt, t, isNew, old }) {
    if (row.origin_country_id && row.origin_country_id === row.destination_country_id) errors.destination_country_id = 'An international route must connect two different countries.';
    const chk = async (idk, countryKey, label) => { if (!row[idk]) return; const p = await one(`SELECT country_id FROM ${idk.includes('port') ? 'sea_ports' : 'airports'} WHERE id = :i`, { i: row[idk] }, t); if (p && p.country_id !== row[countryKey]) errors[idk] = `${label} is not in the selected country.`; };
    await chk('origin_port_id', 'origin_country_id', 'Origin port'); await chk('destination_port_id', 'destination_country_id', 'Destination port');
    await chk('origin_airport_id', 'origin_country_id', 'Origin airport'); await chk('destination_airport_id', 'destination_country_id', 'Destination airport');
    if (row.mode === 'Sea Freight') { if (!row.origin_port_id) errors.origin_port_id = 'Sea freight needs an origin port.'; if (!row.destination_port_id) errors.destination_port_id = 'Sea freight needs a destination port.'; }
    if (row.mode === 'Air Freight') { if (!row.origin_airport_id) errors.origin_airport_id = 'Air freight needs an origin airport.'; if (!row.destination_airport_id) errors.destination_airport_id = 'Air freight needs a destination airport.'; }
    const tc = virt.transit_countries !== undefined ? virt.transit_countries : (!isNew ? (await q("SELECT country_id FROM international_route_transit_points WHERE route_id = :i AND kind = 'Transit Country'", { i: old.id }, t)).map((x) => x.country_id) : []);
    for (const c of tc) { if (!(await refExists('countries', c, t))) errors.transit_countries = `Transit country #${c} does not exist.`; else if (c === row.origin_country_id || c === row.destination_country_id) errors.transit_countries = 'Transit countries must differ from origin and destination.'; }
    const permits = virt.permits !== undefined ? virt.permits : (!isNew ? (await q('SELECT name FROM international_route_permits WHERE route_id = :i', { i: old.id }, t)).map((x) => x.name) : []);
    if (['Road Freight', 'Rail Freight'].includes(row.mode) && tc.length && !permits.length) errors.permits = 'Overland routes crossing transit countries need at least one required permit (e.g. transit permit).';
    if (row.status === 'Active' && Object.keys(errors).length === 0) { /* activation only after validation */ }
  },
  async after(row, { isNew, virt, u, t }) {
    if (virt.transit_countries) { await run("DELETE FROM international_route_transit_points WHERE route_id = :i AND kind = 'Transit Country'", { i: row.id }, t); let n = 0; for (const c of virt.transit_countries) await run("INSERT INTO international_route_transit_points (route_id,kind,country_id,seq,created_at,updated_at) VALUES (:r,'Transit Country',:c,:s,:t,:t)", { r: row.id, c, s: n++, t: ts() }, t); }
    if (virt.border_points) { await run("DELETE FROM international_route_transit_points WHERE route_id = :i AND kind = 'Border Checkpoint'", { i: row.id }, t); let n = 0; for (const b of virt.border_points) await run("INSERT INTO international_route_transit_points (route_id,kind,name,seq,created_at,updated_at) VALUES (:r,'Border Checkpoint',:c,:s,:t,:t)", { r: row.id, c: b, s: n++, t: ts() }, t); }
    if (virt.permits) { await run('DELETE FROM international_route_permits WHERE route_id = :i', { i: row.id }, t); for (const p of virt.permits) await run('INSERT INTO international_route_permits (route_id,name,required,created_at,updated_at) VALUES (:r,:n,:rq,:t,:t)', { r: row.id, n: p, rq: dbBool(1), t: ts() }, t); }
    await run('INSERT INTO international_route_history (route_id,action,summary,user_id,user_name,created_at,updated_at) VALUES (:r,:a,:s,:u,:un,:t,:t)', { r: row.id, a: isNew ? 'Created' : 'Updated', s: `${row.name} (${row.mode})`, u: u ? u.id : null, un: u ? u.name : null, t: ts() }, t);
  },
  async detail(row) {
    const tp = await q('SELECT p.id, p.kind, p.name, p.seq, p.country_id, c.name country FROM international_route_transit_points p LEFT JOIN countries c ON c.id = p.country_id WHERE p.route_id = :i ORDER BY p.kind, p.seq', { i: row.id });
    return {
      transit_countries: tp.filter((x) => x.kind === 'Transit Country').map((x) => ({ id: x.country_id, name: x.country })), border_points: tp.filter((x) => x.kind === 'Border Checkpoint').map((x) => x.name),
      permits: (await q('SELECT name, required, permit_no FROM international_route_permits WHERE route_id = :i', { i: row.id })).map((x) => x.name),
      history: await q('SELECT action, summary, user_name, created_at FROM international_route_history WHERE route_id = :i ORDER BY id DESC LIMIT 50', { i: row.id }),
      verified_distance: String(row.estimate_source || '').startsWith('Verified') ? row.distance_km : null,
      note: String(row.estimate_source || '').startsWith('Verified') ? 'Distance/transit time marked as verified by the user-selected source.' : 'Distance and transit time are manually configured estimates, not verified routing data.',
      documents: await S.listDocs('routes', row.id),
    };
  },
  async status({ to, row, t }) {
    if (to === 'Active') { const r = await q("SELECT 1 FROM international_routes WHERE id = :i AND origin_country_id IN (SELECT id FROM countries WHERE status = 'Active') AND destination_country_id IN (SELECT id FROM countries WHERE status = 'Active')", { i: row.id }, t); if (!r.length) throw err(409, 'Origin and destination countries must be Active.'); }
  },
};

// ───────────────────────────── multi-leg routes
const EXECUTED = ['Departed', 'In Transit', 'Arrived', 'Handed Over'];
const norm = (s) => String(s || '').trim().toLowerCase();
async function partnerEligible(partnerId, leg, t) {
  const p = await one('SELECT * FROM international_shipping_partners WHERE id = :i', { i: partnerId }, t);
  if (!p) return 'Shipping partner not found.'; if (p.status !== 'Approved') return `Partner "${p.company_name}" is ${p.status}, not Approved.`;
  if (p.contract_end && p.contract_end < today()) return `Partner "${p.company_name}" contract expired on ${p.contract_end}.`;
  const modes = parseTags(p.modes); if (modes.length && !modes.includes(leg.mode)) return `Partner "${p.company_name}" does not support ${leg.mode}.`;
  const areas = parseTags(p.service_areas).map(norm);
  if (areas.length) { const cs = await q('SELECT name, iso2 FROM countries WHERE id IN (:a, :b)', { a: leg.origin_country_id, b: leg.destination_country_id }, t); const ok = cs.some((c) => areas.includes(norm(c.name)) || areas.includes(norm(c.iso2))); if (!ok) return `Partner "${p.company_name}" does not serve these countries.`; }
  return null;
}
// Postgres returns TIMESTAMP columns as JS Date objects, while SQLite (used in tests) returns plain
// "YYYY-MM-DD HH:MM:SS" strings; this must handle both or the subtraction below silently becomes NaN on Postgres.
const asMs = (v) => { if (v == null) return null; if (v instanceof Date) return v.getTime(); const s = String(v); const t = new Date(/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s.replace(' ', 'T')}Z`).getTime(); return Number.isNaN(t) ? null : t; };
async function recompute(multiId, t) {
  const legs = await q("SELECT est_departure, est_arrival FROM international_route_legs WHERE multi_route_id = :i AND status <> 'Cancelled'", { i: multiId }, t);
  const hrs = legs.reduce((a, l) => { const dep = asMs(l.est_departure); const arr = asMs(l.est_arrival); return dep != null && arr != null ? a + Math.max(0, (arr - dep) / 36e5) : a; }, 0);
  await run('UPDATE international_multi_leg_routes SET legs_count = :n, total_hours = :h, updated_at = :t WHERE id = :i', { n: legs.length, h: Math.round(hrs * 10) / 10, t: ts(), i: multiId }, t);
}
HOOKS.multi_routes = {
  async before(row, { errors, t, isNew, old }) {
    if (row.origin_country_id && row.origin_country_id === row.destination_country_id) errors.destination_country_id = 'Origin and destination countries must differ.';
    if (row.shipment_id) { const s = await shipRow(row.shipment_id, t); if (!s) errors.shipment_id = 'Shipment not found.'; else { if (!row.booking_id) row.booking_id = s.booking_id; if (isNew || row.shipment_id !== old.shipment_id) { const d = await one("SELECT ref FROM international_multi_leg_routes WHERE shipment_id = :s AND status <> 'Cancelled' AND id <> :i", { s: row.shipment_id, i: old.id || 0 }, t); if (d) throw err(409, `Shipment already has route configuration ${d.ref}.`, { shipment_id: 'Duplicate route configuration.' }); } } }
    if (isNew) { row.legs_count = 0; row.total_hours = 0; }
  },
  async after(row, { isNew, u, t }) { if (isNew) await shipmentEvent(row.shipment_id, 'multi_route', row.id, 'Route configured', `Multi-leg route ${row.ref} configured`, null, u, { notify: true }); },
  async detail(row) { return { legs: await S.legs(row.id), timeline: await S.routeTimeline(row.id) }; },
  async status({ to, row, t }) {
    if (to === 'Planned') { const l = await q("SELECT * FROM international_route_legs WHERE multi_route_id = :i AND status <> 'Cancelled' ORDER BY seq", { i: row.id }, t); if (!l.length) throw err(409, 'Add at least one leg before planning the route.'); const bad = connectivity(l); if (bad) throw err(409, bad); }
    if (to === 'Cancelled' && (await q("SELECT 1 FROM international_route_legs WHERE multi_route_id = :i AND status IN ('Departed','In Transit','Arrived','Handed Over')", { i: row.id }, t)).length) throw err(409, 'Executed legs exist; the route cannot be cancelled.');
  },
};
function connectivity(legs) {
  for (let i = 1; i < legs.length; i++) { const a = legs[i - 1]; const b = legs[i]; if (norm(a.destination_location) !== norm(b.origin_location) || a.destination_country_id !== b.origin_country_id) return `Leg ${a.seq} ends at "${a.destination_location}" but leg ${b.seq} starts at "${b.origin_location}": consecutive legs must connect.`; }
  return null;
}
S.legs = async (multiId) => labels(R.legs, await q("SELECT * FROM international_route_legs WHERE multi_route_id = :i AND status <> 'Cancelled' ORDER BY seq", { i: multiId }));
S.routeTimeline = async (multiId) => q("SELECT e.* FROM international_shipment_events e WHERE e.module IN ('leg','multi_route') AND (e.ref_id = :i AND e.module = 'multi_route' OR e.ref_id IN (SELECT id FROM international_route_legs WHERE multi_route_id = :i) AND e.module = 'leg') ORDER BY e.id", { i: multiId });
HOOKS.legs = {
  async before(row, { errors, t, isNew, old, u }) {
    const mr = await one('SELECT * FROM international_multi_leg_routes WHERE id = :i', { i: row.multi_route_id }, t); if (!mr) { errors.multi_route_id = 'Route configuration not found.'; return; }
    if (['Completed', 'Cancelled'].includes(mr.status)) throw err(409, `Route configuration is ${mr.status}; legs cannot be changed.`);
    if (!isNew && EXECUTED.includes(old.status)) throw err(409, 'This leg has already been executed and cannot be edited. Record events instead.');
    if (row.origin_country_id === row.destination_country_id && norm(row.origin_location) === norm(row.destination_location)) errors.destination_location = 'Leg origin and destination are identical.';
    if (row.mode === 'Air Freight' && !row.carrier_id && !row.partner_id) errors.carrier_id = 'Air legs need an air carrier or shipping partner.';
    if (row.mode === 'Sea Freight' && !row.line_id && !row.partner_id) errors.line_id = 'Sea legs need a shipping line or shipping partner.';
    if (row.est_departure && row.est_arrival && row.est_arrival < row.est_departure) errors.est_arrival = 'Estimated arrival is before departure.';
    if (row.partner_id) { const m = await partnerEligible(row.partner_id, row, t); if (m) errors.partner_id = m; }
    if (row.carrier_id) { const c = await one('SELECT status, contract_end, name FROM air_cargo_carriers WHERE id = :i', { i: row.carrier_id }, t); if (c && c.status !== 'Active') errors.carrier_id = `Carrier ${c.name} is ${c.status}.`; }
    if (row.line_id) { const c = await one('SELECT status, name FROM shipping_lines WHERE id = :i', { i: row.line_id }, t); if (c && c.status !== 'Active') errors.line_id = `Shipping line ${c.name} is ${c.status}.`; }
    if (isNew) { const [{ m }] = await q("SELECT COALESCE(MAX(seq),0) m FROM international_route_legs WHERE multi_route_id = :i AND status <> 'Cancelled'", { i: row.multi_route_id }, t); const want = row.seq == null ? Number(m) + 1 : Number(row.seq); if (want !== Number(m) + 1) { if (want < 1 || want > Number(m) + 1) errors.seq = `Sequence must be between 1 and ${Number(m) + 1}.`; else { const ex = await q("SELECT id,status FROM international_route_legs WHERE multi_route_id = :i AND seq >= :s AND status <> 'Cancelled'", { i: row.multi_route_id, s: want }, t); if (ex.some((e) => EXECUTED.includes(e.status))) errors.seq = 'Cannot insert before an executed leg.'; else await run("UPDATE international_route_legs SET seq = seq + 1 WHERE multi_route_id = :i AND seq >= :s AND status <> 'Cancelled'", { i: row.multi_route_id, s: want }, t); } } row.seq = want; row.shipment_id = mr.shipment_id; }
    else row.shipment_id = mr.shipment_id;
    if (!Object.keys(errors).length) { const all = await q("SELECT * FROM international_route_legs WHERE multi_route_id = :i AND status <> 'Cancelled' AND id <> :x ORDER BY seq", { i: row.multi_route_id, x: old.id || 0 }, t); all.push({ ...row, seq: row.seq }); all.sort((a, b) => a.seq - b.seq); const bad = connectivity(all); if (bad) errors.origin_location = bad; }
  },
  async after(row, { isNew, u, t }) { await recompute(row.multi_route_id, t); await shipmentEvent(row.shipment_id, 'leg', row.id, isNew ? 'Leg added' : 'Leg updated', `${row.mode}: ${row.origin_location} → ${row.destination_location}`, null, u, { notify: false }); },
};
// legs need their shipment_id column: add via the multi-route
S.legAdd = (multiId, body, u) => S.create('legs', { ...body, multi_route_id: multiId }, u);
S.legDelete = async (legId, u) => {
  S.assertWrite(u); const l = await one('SELECT * FROM international_route_legs WHERE id = :i', { i: legId }); if (!l) throw err(404, 'Leg not found.');
  if (l.status !== 'Planned') throw err(409, 'Only planned legs can be removed; executed legs are kept for history.');
  await sq.transaction(async (t) => {
    await run("UPDATE international_route_legs SET status = 'Cancelled', updated_at = :t WHERE id = :i", { t: ts(), i: legId }, t);
    const rest = await q("SELECT id FROM international_route_legs WHERE multi_route_id = :m AND status <> 'Cancelled' ORDER BY seq", { m: l.multi_route_id }, t); let n = 1; for (const x of rest) await run('UPDATE international_route_legs SET seq = :s WHERE id = :i', { s: n++, i: x.id }, t);
    const all = await q("SELECT * FROM international_route_legs WHERE multi_route_id = :m AND status <> 'Cancelled' ORDER BY seq", { m: l.multi_route_id }, t); const bad = connectivity(all);
    if (bad) throw err(409, `Removing this leg would break the route: ${bad}`);
    await recompute(l.multi_route_id, t); await audit(u, 'leg-remove', 'legs', legId, l.shipment_id, {});
  });
  return { removed: true };
};
S.legReorder = async (multiId, order, u) => {
  S.assertWrite(u); const legs = await q("SELECT * FROM international_route_legs WHERE multi_route_id = :i AND status <> 'Cancelled' ORDER BY seq", { i: multiId });
  if (!Array.isArray(order) || order.length !== legs.length || new Set(order.map(Number)).size !== legs.length || !order.every((id) => legs.some((l) => l.id === Number(id)))) throw err(422, 'Order must list every active leg exactly once.');
  const byId = Object.fromEntries(legs.map((l) => [l.id, l])); const next = order.map((id, i) => ({ ...byId[id], seq: i + 1 }));
  for (const l of legs) { const ni = next.find((x) => x.id === l.id).seq; if (ni !== l.seq && EXECUTED.includes(l.status)) throw err(409, `Leg ${l.seq} has been executed and cannot be moved.`); }
  const bad = connectivity(next); if (bad) throw err(409, `Reordering breaks connectivity: ${bad}`);
  await sq.transaction(async (t) => { for (const l of next) await run('UPDATE international_route_legs SET seq = :s WHERE id = :i', { s: l.seq, i: l.id }, t); await audit(u, 'leg-reorder', 'multi_routes', multiId, legs[0] && legs[0].shipment_id, { order }); });
  return S.legs(multiId);
};
/** Execution events on a leg: depart / arrive / handover. Events must follow the leg sequence. */
S.legEvent = async (legId, body, u) => {
  S.assertWrite(u); const l = await one('SELECT * FROM international_route_legs WHERE id = :i', { i: legId }); if (!l) throw err(404, 'Leg not found.');
  const ev = body.event; const at = isoDT(body.at) || ts(); if (at === undefined) throw err(422, 'Invalid date/time.', { at: 'Invalid.' });
  const mr = await one('SELECT status FROM international_multi_leg_routes WHERE id = :i', { i: l.multi_route_id });
  if (mr.status === 'Draft' || mr.status === 'Cancelled') throw err(409, `Route configuration is ${mr.status}; plan it before executing legs.`);
  const prev = await one("SELECT * FROM international_route_legs WHERE multi_route_id = :m AND seq < :s AND status <> 'Cancelled' ORDER BY seq DESC LIMIT 1", { m: l.multi_route_id, s: l.seq });
  const rules = { depart: ['Planned', 'Departed', 'act_departure', 'Departed'], arrive: ['Departed', 'Arrived', 'act_arrival', 'Arrived'], handover: ['Arrived', 'Handed Over', 'handover_at', 'Handed Over'] }[ev];
  if (!rules) throw err(422, 'Event must be depart, arrive or handover.', { event: 'Invalid.' });
  const cur = l.status === 'In Transit' ? 'Departed' : l.status; if (cur !== rules[0]) throw err(409, `Cannot record "${ev}" while the leg is "${l.status}".`);
  if (ev === 'depart' && prev && prev.status !== 'Handed Over') throw err(409, `Previous leg ${prev.seq} must be handed over before this leg departs.`);
  if (ev === 'handover' && !(body.location || l.handover_location)) throw err(422, 'Handover location is required.', { location: 'Required.' });
  await sq.transaction(async (t) => {
    await run(`UPDATE international_route_legs SET status = :s, ${rules[2]} = :a ${ev === 'handover' ? ', handover_location = :hl' : ''}, updated_at = :t WHERE id = :i`, { s: rules[1], a: at, hl: body.location || l.handover_location, t: ts(), i: legId }, t);
    const rest = await q("SELECT status FROM international_route_legs WHERE multi_route_id = :m AND status <> 'Cancelled'", { m: l.multi_route_id }, t);
    const route = rest.every((x) => x.status === 'Handed Over') ? 'Completed' : 'In Progress'; await run('UPDATE international_multi_leg_routes SET status = :s, updated_at = :t WHERE id = :i', { s: route, t: ts(), i: l.multi_route_id }, t);
    await audit(u, `leg-${ev}`, 'legs', legId, l.shipment_id, { at });
  });
  const label = { depart: 'Departed', arrive: 'Arrived', handover: 'Handed Over' }[ev];
  await shipmentEvent(l.shipment_id, 'leg', legId, `Leg ${l.seq} ${label}`, `Leg ${l.seq} (${l.mode}) ${label.toLowerCase()}: ${l.origin_location} → ${l.destination_location}${body.notes ? ` - ${body.notes}` : ''}`, ev === 'arrive' ? l.destination_location : l.origin_location, u, { advance: ev === 'depart' && l.seq === 1 ? 'In Transit' : undefined });
  return one('SELECT * FROM international_route_legs WHERE id = :i', { i: legId });
};

// ───────────────────────────── border crossings
HOOKS.borders = {
  async before(row, { errors, t, u, isNew }) {
    if (row.shipment_id) { const s = await shipRow(row.shipment_id, t); if (!s) errors.shipment_id = 'Shipment not found.'; }
    if (row.leg_id) { const l = await one('SELECT shipment_id FROM international_route_legs WHERE id = :i', { i: row.leg_id }, t); if (l && l.shipment_id !== row.shipment_id) errors.leg_id = 'This leg belongs to a different shipment.'; }
    if (row.route_id && row.transit_country_id) { /* border country must be on the route when the route lists countries */ const tc = await q("SELECT country_id FROM international_route_transit_points WHERE route_id = :r AND kind = 'Transit Country'", { r: row.route_id }, t); const route = await one('SELECT origin_country_id o, destination_country_id d FROM international_routes WHERE id = :r', { r: row.route_id }, t); if (route && ![route.o, route.d, ...tc.map((x) => x.country_id)].includes(row.transit_country_id)) errors.transit_country_id = 'Border country is not on the selected route.'; }
    if (row.entry_at && row.exit_at && row.exit_at < row.entry_at) errors.exit_at = 'Exit time is before entry time.';
    if (row.vehicle_reg) row.vehicle_reg = String(row.vehicle_reg).toUpperCase();
  },
  async after(row, { isNew, u }) { if (isNew) await shipmentEvent(row.shipment_id, 'border', row.id, 'Border crossing scheduled', `Crossing ${row.ref} at ${row.checkpoint} registered`, row.checkpoint, u, { notify: false }); },
  async detail(row, u) { return { documents: await S.listDocs('borders', row.id), history: await q("SELECT event_type, description, location, occurred_at FROM international_shipment_events WHERE module = 'border' AND ref_id = :i ORDER BY id DESC", { i: row.id }), customs: await q('SELECT id, ref, status, declaration_type FROM international_customs_declarations WHERE shipment_id = :s', { s: row.shipment_id }) }; },
  async status({ to, body, row, u, t }) {
    const x = { };
    if (['Cleared', 'Crossing Completed'].includes(to)) {
      const docs = await q("SELECT 1 FROM international_documents WHERE owner_type = 'borders' AND owner_id = :i AND status = 'Verified' AND doc_type = 'Border Evidence'", { i: row.id }, t);
      if (to === 'Cleared' && !docs.length && !(row.permit_no && body.evidence)) throw err(422, 'Clearance needs verified evidence: upload and verify a "Border Evidence" document, or supply the permit number plus an evidence reference.', { evidence: 'Evidence required.' });
    }
    if (to === 'Rejected' && !body.remarks) throw err(422, 'A reason is required.', { remarks: 'Required.' });
    if (to === 'Delayed' && !(Number(body.delay_hours) > 0)) throw err(422, 'Enter the delay in hours.', { delay_hours: 'Required.' });
    if (['Arrived at Border'].includes(to)) x.entry_at = ts(); if (to === 'Crossing Completed') x.exit_at = ts();
    if (to === 'Delayed') x.delay_hours = Number(body.delay_hours); if (to === 'Under Inspection') x.inspection_status = 'In Progress'; if (to === 'Cleared') { x.inspection_status = 'Passed'; x.approved_by = u.id; }
    if (to === 'Rejected') x.inspection_status = 'Failed'; if (body.remarks) x.remarks = body.remarks;
    return x;
  },
  async afterStatus({ to, row, body, u }) {
    const b = await one('SELECT * FROM international_border_crossings WHERE id = :i', { i: row.id });
    await shipmentEvent(b.shipment_id, 'border', b.id, `Border: ${to}`, `${b.checkpoint}: ${to}${body.remarks ? ` - ${body.remarks}` : ''}${to === 'Cleared' ? ' (evidence recorded by ' + u.name + ')' : ''}`, b.checkpoint, u, { notify: ['Arrived at Border', 'Cleared', 'Crossing Completed', 'Delayed', 'Rejected', 'On Hold'].includes(to) });
    if (b.leg_id && ['Delayed', 'Rejected', 'On Hold'].includes(to)) await run('UPDATE international_route_legs SET instructions = :n, updated_at = :t WHERE id = :i', { n: `Border ${to} at ${b.checkpoint}`.slice(0, 500), t: ts(), i: b.leg_id });
  },
};
S.borderInspection = async (id, body, u) => {
  S.assertWrite(u); const b = await one('SELECT * FROM international_border_crossings WHERE id = :i', { i: id }); if (!b) throw err(404, 'Crossing not found.');
  if (!['Pending', 'In Progress', 'Passed', 'Failed', 'Not Required'].includes(body.inspection_status)) throw err(422, 'Invalid inspection status.', { inspection_status: 'Invalid.' });
  await run('UPDATE international_border_crossings SET inspection_status = :s, remarks = COALESCE(:r, remarks), updated_at = :t WHERE id = :i', { s: body.inspection_status, r: body.remarks || null, t: ts(), i: id });
  await shipmentEvent(b.shipment_id, 'border', id, 'Border inspection', `Inspection ${body.inspection_status} at ${b.checkpoint}${body.remarks ? ` - ${body.remarks}` : ''}`, b.checkpoint, u, { notify: false });
  await audit(u, 'inspection', 'borders', id, b.shipment_id, body); return S.get('borders', id, u);
};
S.borderReport = async (qs) => {
  const rows = await q('SELECT b.ref, s.number shipment, c.name border_country, b.checkpoint, b.status, b.inspection_status, b.delay_hours, b.entry_at, b.exit_at FROM international_border_crossings b LEFT JOIN shipments s ON s.id = b.shipment_id LEFT JOIN countries c ON c.id = b.transit_country_id ORDER BY b.id DESC');
  const by = {}; for (const r of rows) by[r.checkpoint] = by[r.checkpoint] || { checkpoint: r.checkpoint, crossings: 0, delayed: 0, delay_hours: 0 }, by[r.checkpoint].crossings++, by[r.checkpoint].delayed += r.status === 'Delayed' || Number(r.delay_hours) > 0 ? 1 : 0, by[r.checkpoint].delay_hours += Number(r.delay_hours || 0);
  return { generated_at: ts(), total: rows.length, by_checkpoint: Object.values(by), rows };
};

// ───────────────────────────── customs
S.missingDocs = async (declId, t) => {
  const d = await one('SELECT * FROM international_customs_declarations WHERE id = :i', { i: declId }, t); if (!d) throw err(404, 'Declaration not found.');
  const country = d.declaration_type === 'Export' ? d.origin_country_id : d.destination_country_id;
  const reqs = await q('SELECT document_type, mandatory, cargo_type FROM country_customs_requirements WHERE country_id = :c AND declaration_type = :t', { c: country, t: d.declaration_type }, t);
  const docs = await q('SELECT doc_type, status FROM international_documents WHERE owner_type = \'customs\' AND owner_id = :i', { i: declId }, t);
  const hay = norm(`${d.goods} ${d.hs_code}`);
  return reqs.filter((r) => !r.cargo_type || hay.includes(norm(r.cargo_type))).map((r) => ({ document_type: r.document_type, mandatory: !!r.mandatory, submitted: docs.some((x) => x.doc_type === r.document_type), verified: docs.some((x) => x.doc_type === r.document_type && x.status === 'Verified') }));
};
HOOKS.customs = {
  async before(row, { errors, t, isNew, old }) {
    if (row.shipment_id) { const s = await shipRow(row.shipment_id, t); if (!s) errors.shipment_id = 'Shipment not found.'; else { if (!row.booking_id) row.booking_id = s.booking_id; if (isNew || row.declaration_type !== old.declaration_type) { const d = await one("SELECT ref FROM international_customs_declarations WHERE shipment_id = :s AND declaration_type = :d AND id <> :i", { s: row.shipment_id, d: row.declaration_type, i: old.id || 0 }, t); if (d) throw err(409, `A ${row.declaration_type} declaration (${d.ref}) already exists for this shipment.`, { declaration_type: 'Duplicate.' }); } } }
    if (row.hs_code && !/^\d{4}([.\s]?\d{2}){0,3}$/.test(row.hs_code)) errors.hs_code = 'HS code must be 4-10 digits (e.g. 8704.21).';
    if (row.origin_country_id && row.origin_country_id === row.destination_country_id && row.declaration_type !== 'Transit') errors.destination_country_id = 'Import/export declarations need different origin and destination countries.';
    if (row.currency) row.currency = String(row.currency).toUpperCase().slice(0, 3);
    if (row.declaration_date && row.clearance_date && row.clearance_date < row.declaration_date) errors.clearance_date = 'Clearance date precedes declaration date.';
    if (row.broker_id) { const b = await one('SELECT partner_type, status, company_name FROM international_shipping_partners WHERE id = :i', { i: row.broker_id }, t); if (b && b.partner_type !== 'Customs Broker') errors.broker_id = 'Selected partner is not a Customs Broker.'; else if (b && b.status !== 'Approved') errors.broker_id = `Broker ${b.company_name} is ${b.status}.`; }
  },
  async after(row, { isNew, u, t }) { if (isNew) { await run('INSERT INTO international_customs_events (declaration_id,event_type,to_status,notes,user_id,user_name,created_at,updated_at) VALUES (:i,\'Created\',\'Not Started\',\'Declaration record created\',:u,:un,:t,:t)', { i: row.id, u: u.id, un: u.name, t: ts() }, t); await shipmentEvent(row.shipment_id, 'customs', row.id, 'Customs record created', `${row.declaration_type} customs record ${row.ref} created`, null, u, { notify: false }); } },
  async detail(row, u) {
    return { documents: await S.listDocs('customs', row.id), events: await q('SELECT * FROM international_customs_events WHERE declaration_id = :i ORDER BY id DESC', { i: row.id }), requirements: await S.missingDocs(row.id), allowed_next: R.customs.flow[row.status] || [],
      disclaimer: 'Status values are manual entries by authorised staff with evidence; they are not an official customs system response unless linked to an authorised customs integration.' };
  },
  async status({ to, body, row, u, t }) {
    const x = {}; const docs = await q("SELECT doc_type, status FROM international_documents WHERE owner_type = 'customs' AND owner_id = :i", { i: row.id }, t);
    if (to === 'Documents Submitted' && !docs.length) throw err(422, 'Upload at least one customs document before marking documents as submitted.');
    if (to === 'Customs Inspection') x.inspection_date = body.inspection_date || today();
    if (to === 'Cleared') {
      const missing = (await S.missingDocs(row.id, t)).filter((m) => m.mandatory && !m.verified);
      if (missing.length) throw err(422, `Mandatory documents not verified: ${missing.map((m) => m.document_type).join(', ')}.`, { documents: 'Verify required documents.' });
      const cust = body.customs_ref || row.customs_ref; if (!cust) throw err(422, 'Enter the customs clearance reference number issued by the authority.', { customs_ref: 'Required.' });
      if (!docs.some((d) => d.doc_type === 'Clearance Certificate' && d.status === 'Verified') && !body.evidence) throw err(422, 'Upload and verify a Clearance Certificate, or record the evidence reference, before marking as cleared.', { evidence: 'Evidence required.' });
      if (Number(row.duty_amount || 0) + Number(row.tax_amount || 0) > 0 && !body.duty_confirmed && !docs.length) throw err(422, 'Duty/tax payment must be confirmed.');
      x.customs_ref = cust; x.clearance_date = body.clearance_date || today(); x.approved_by = u.id;
    }
    if (['Rejected', 'On Hold', 'Additional Information Required'].includes(to) && !body.remarks) throw err(422, 'A reason is required for this status.', { remarks: 'Required.' });
    return x;
  },
  async afterStatus({ to, from, row, body, u, id }) {
    await run('INSERT INTO international_customs_events (declaration_id,event_type,from_status,to_status,notes,evidence,user_id,user_name,created_at,updated_at) VALUES (:i,\'Status change\',:f,:t,:n,:e,:u,:un,:ts,:ts)', { i: id, f: from, t: to, n: body.remarks || null, e: body.evidence || null, u: u.id, un: u.name, ts: ts() });
    const d = await one('SELECT * FROM international_customs_declarations WHERE id = :i', { i: id });
    const note = { 'Documents Pending': 'Customs documentation pending', 'Customs Inspection': 'Customs inspection', Cleared: 'Customs clearance recorded' }[to] || `Customs: ${to}`;
    await shipmentEvent(d.shipment_id, 'customs', id, note, `${d.declaration_type} customs ${d.ref}: ${to}${body.remarks ? ` - ${body.remarks}` : ''}`, null, u, { notify: ['Documents Pending', 'Customs Inspection', 'Cleared', 'Rejected', 'On Hold'].includes(to) });
  },
};
S.customsDuty = async (id, body, u) => {
  if (!S.canFin(u)) throw err(403, 'You cannot edit financial information.'); S.assertWrite(u);
  const d = await one('SELECT * FROM international_customs_declarations WHERE id = :i', { i: id }); if (!d) throw err(404, 'Declaration not found.');
  const duty = Number(body.duty_amount); const tax = Number(body.tax_amount || 0); if (!(duty >= 0) || !(tax >= 0)) throw err(422, 'Duty and tax must be non-negative numbers.');
  await run('UPDATE international_customs_declarations SET duty_amount=:d, tax_amount=:x, updated_at=:t WHERE id=:i', { d: duty, x: tax, t: ts(), i: id });
  await run('INSERT INTO international_customs_events (declaration_id,event_type,notes,user_id,user_name,created_at,updated_at) VALUES (:i,\'Duty/tax recorded\',:n,:u,:un,:t,:t)', { i: id, n: `Duty ${duty} / Tax ${tax} ${d.currency || ''}`, u: u.id, un: u.name, t: ts() });
  await audit(u, 'duty', 'customs', id, d.shipment_id, { duty, tax }); return S.get('customs', id, u);
};
S.customsInspection = async (id, body, u) => {
  S.assertWrite(u); const d = await one('SELECT * FROM international_customs_declarations WHERE id = :i', { i: id }); if (!d) throw err(404, 'Declaration not found.');
  const date = body.inspection_date || today(); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw err(422, 'Invalid inspection date.', { inspection_date: 'Invalid.' });
  await run('UPDATE international_customs_declarations SET inspection_date=:d, updated_at=:t WHERE id=:i', { d: date, t: ts(), i: id });
  await run('INSERT INTO international_customs_events (declaration_id,event_type,notes,user_id,user_name,created_at,updated_at) VALUES (:i,\'Inspection recorded\',:n,:u,:un,:t,:t)', { i: id, n: body.notes || `Inspection on ${date}`, u: u.id, un: u.name, t: ts() });
  return S.get('customs', id, u);
};
S.customsReport = async () => {
  const rows = await q('SELECT status, COUNT(*) n, SUM(duty_amount) duty, SUM(tax_amount) tax FROM international_customs_declarations GROUP BY status');
  const list = await q('SELECT c.ref, s.number shipment, c.declaration_type, c.hs_code, c.status, c.customs_ref, c.clearance_date FROM international_customs_declarations c LEFT JOIN shipments s ON s.id = c.shipment_id ORDER BY c.id DESC');
  return { generated_at: ts(), by_status: rows, rows: list };
};

// ───────────────────────────── partners
HOOKS.partners = {
  async before(row, { errors, t, isNew, old }) {
    if (row.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(row.email)) errors.email = 'Enter a valid email address.';
    if (row.reg_no) { const d = await one('SELECT company_name FROM international_shipping_partners WHERE LOWER(reg_no) = LOWER(:r) AND id <> :i', { r: row.reg_no, i: old.id || 0 }, t); if (d) throw err(409, `Registration number already belongs to "${d.company_name}".`, { reg_no: 'Duplicate partner.' }); }
    if (row.company_name && row.country_id) { const d = await one('SELECT id FROM international_shipping_partners WHERE LOWER(company_name) = LOWER(:n) AND country_id = :c AND id <> :i', { n: row.company_name, c: row.country_id, i: old.id || 0 }, t); if (d) throw err(409, 'A partner with this name already exists in that country.', { company_name: 'Duplicate partner.' }); }
    if (row.contract_start && row.contract_end && row.contract_end < row.contract_start) errors.contract_end = 'Contract end precedes start.';
    if (isNew) row.status = 'Pending';
  },
  async after(row, { isNew, old, u, t }) { if (isNew || row.contract_start !== old.contract_start || row.contract_end !== old.contract_end || row.contract_terms !== old.contract_terms) await run('INSERT INTO international_partner_contracts (partner_id,start_date,end_date,terms,charges,created_by,created_at,updated_at) VALUES (:p,:s,:e,:te,:c,:u,:t,:t)', { p: row.id, s: row.contract_start, e: row.contract_end, te: row.contract_terms, c: row.service_charges, u: u ? u.id : null, t: ts() }, t); },
  async detail(row, u) {
    return { documents: await S.listDocs('partners', row.id), contracts: await q('SELECT * FROM international_partner_contracts WHERE partner_id = :i ORDER BY id DESC', { i: row.id }),
      assignments: await q("SELECT l.ref, l.mode, l.status, s.number shipment FROM international_route_legs l LEFT JOIN shipments s ON s.id = l.shipment_id WHERE l.partner_id = :i ORDER BY l.id DESC LIMIT 50", { i: row.id }),
      customs: await q('SELECT ref, status FROM international_customs_declarations WHERE broker_id = :i ORDER BY id DESC LIMIT 50', { i: row.id }),
      performance: await S.partnerPerformance(row.id), contract_valid: !row.contract_end || row.contract_end >= today() };
  },
  async status({ to, row, u, t, body }) {
    if (to === 'Approved') {
      const docs = await q("SELECT 1 FROM international_documents WHERE owner_type = 'partners' AND owner_id = :i AND doc_type = 'Business Registration' AND status = 'Verified'", { i: row.id }, t);
      if (!docs.length) throw err(422, 'Upload and verify a "Business Registration" document before approving.', { documents: 'Verified business registration required.' });
      if (row.contract_end && row.contract_end < today()) throw err(422, 'Contract has expired; update the contract before approving.', { contract_end: 'Expired.' });
      return { approved_by: u.id };
    }
    if (['Rejected', 'Suspended'].includes(to) && !body.remarks) throw err(422, 'A reason is required.', { remarks: 'Required.' });
  },
  async afterStatus({ to, row, body, u }) { await audit(u, `partner-${to.toLowerCase()}`, 'partners', row.id, null, { reason: body.remarks || null }); },
};
S.partnerPerformance = async (id) => {
  const legs = await q("SELECT status, est_arrival, act_arrival FROM international_route_legs WHERE partner_id = :i AND status <> 'Cancelled'", { i: id });
  const done = legs.filter((l) => l.act_arrival && l.est_arrival); const onTime = done.filter((l) => l.act_arrival <= l.est_arrival).length;
  return { legs_assigned: legs.length, legs_completed: legs.filter((l) => l.status === 'Handed Over' || l.status === 'Arrived').length, on_time_pct: done.length ? Math.round((onTime / done.length) * 100) : null, measured_legs: done.length };
};

// ───────────────────────────── air cargo
HOOKS.air_carriers = { before(row, { errors }) { if (row.airline_code) { row.airline_code = String(row.airline_code).toUpperCase(); if (!/^[A-Z0-9]{2,3}$/.test(row.airline_code)) errors.airline_code = 'Airline code must be 2-3 letters/digits.'; } if (row.contract_start && row.contract_end && row.contract_end < row.contract_start) errors.contract_end = 'Contract end precedes start.'; },
  async detail(row) { return { documents: await S.listDocs('air_carriers', row.id), bookings: await q('SELECT id, ref, flight_no, status FROM air_freight_bookings WHERE carrier_id = :i ORDER BY id DESC LIMIT 30', { i: row.id }), contract_valid: !row.contract_end || row.contract_end >= today() }; } };
HOOKS.airports = { before(row, { errors }) { if (row.iata_code) { row.iata_code = String(row.iata_code).toUpperCase(); if (!/^[A-Z]{3}$/.test(row.iata_code)) errors.iata_code = 'IATA code must be 3 letters.'; } if (row.icao_code) row.icao_code = String(row.icao_code).toUpperCase(); } };
HOOKS.ports = { before(row, { errors }) { if (row.port_code) { row.port_code = String(row.port_code).toUpperCase().replace(/\s/g, ''); if (!/^[A-Z]{5}$/.test(row.port_code)) errors.port_code = 'Port code must be a 5-letter UN/LOCODE (e.g. CMDLA).'; } } };
HOOKS.requirements = { async before(row, { t, errors, isNew, old }) { if (row.country_id && row.declaration_type && row.document_type) { const d = await one("SELECT id FROM country_customs_requirements WHERE country_id = :c AND declaration_type = :d AND document_type = :t AND COALESCE(cargo_type,'') = COALESCE(:g,'') AND id <> :i", { c: row.country_id, d: row.declaration_type, t: row.document_type, g: row.cargo_type || '', i: old.id || 0 }, t); if (d) errors.document_type = 'This requirement is already configured.'; } } };
HOOKS.shipping_lines = { async detail(row) { return { documents: await S.listDocs('shipping_lines', row.id), vessels: await q('SELECT id, ref, name, vessel_no, status FROM vessels WHERE line_id = :i', { i: row.id }), bookings: await q('SELECT id, ref, status FROM sea_freight_bookings WHERE line_id = :i ORDER BY id DESC LIMIT 30', { i: row.id }) }; } };
HOOKS.air_bookings = {
  async before(row, { errors, t, isNew, old }) {
    if (row.shipment_id) { const s = await shipRow(row.shipment_id, t); if (!s) errors.shipment_id = 'Shipment not found.'; else if (!row.booking_id) row.booking_id = s.booking_id; }
    if (row.origin_airport_id && row.origin_airport_id === row.destination_airport_id) errors.destination_airport_id = 'Origin and destination airports must differ.';
    for (const k of ['origin_airport_id', 'destination_airport_id']) if (row[k]) { const a = await one('SELECT status, cargo_capable, name FROM airports WHERE id = :i', { i: row[k] }, t); if (a && (!a.cargo_capable || a.status === 'Closed')) errors[k] = `${a.name} cannot handle cargo / is closed.`; }
    if (row.carrier_id && (isNew || row.carrier_id !== old.carrier_id)) { const c = await one('SELECT * FROM air_cargo_carriers WHERE id = :i', { i: row.carrier_id }, t); if (c) { if (c.status !== 'Active') errors.carrier_id = `Carrier ${c.name} is ${c.status}.`; else if (c.contract_end && c.contract_end < today()) errors.carrier_id = `Carrier contract expired on ${c.contract_end}.`; } }
    if (!(Number(row.weight_kg) > 0)) errors.weight_kg = 'Cargo weight must be greater than zero.';
    if (row.chargeable_kg && Number(row.chargeable_kg) < Number(row.weight_kg) * 0.99) errors.chargeable_kg = 'Chargeable weight cannot be below actual weight.';
    if (row.awb_no && !/^\d{3}-?\d{8}$/.test(row.awb_no)) errors.awb_no = 'Air Waybill must be 3 digits + 8 digits (e.g. 176-12345675).';
    if (row.departure_at && row.arrival_at && row.arrival_at < row.departure_at) errors.arrival_at = 'Arrival is before departure.';
  },
  async after(row, { isNew, u, t }) { if (isNew) { await run("INSERT INTO air_freight_tracking_events (booking_id,event_type,occurred_at,source,notes,user_id,created_at,updated_at) VALUES (:b,'Booked',:t,'Manual','Air freight booking created',:u,:t,:t)", { b: row.id, t: ts(), u: u.id }, t); await shipmentEvent(row.shipment_id, 'air', row.id, 'Air freight booked', `Air booking ${row.ref} created`, null, u, { notify: false }); } },
  async detail(row) { return { events: await q('SELECT e.*, u.name user_name FROM air_freight_tracking_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.booking_id = :i ORDER BY e.occurred_at DESC, e.id DESC', { i: row.id }), documents: await S.listDocs('air_bookings', row.id), allowed_next: R.air_bookings.flow[row.status] || [], disclaimer: 'Flight data is manually entered; no live flight tracking is claimed.' }; },
  async status({ to, row, body }) { if (to === 'Accepted' && !row.awb_no && !body.awb_no) throw err(422, 'Record the Air Waybill number before cargo acceptance.', { awb_no: 'Required.' }); const x = {}; if (body.awb_no) x.awb_no = body.awb_no; if (to === 'Departed') { if (!row.flight_no) throw err(422, 'Record the flight number before departure.', { flight_no: 'Required.' }); x.departure_at = isoDT(body.at) || ts(); } if (to === 'Arrived') x.arrival_at = isoDT(body.at) || ts(); if (to === 'Cancelled' && !body.remarks) throw err(422, 'A reason is required.', { remarks: 'Required.' }); return x; },
  async afterStatus({ to, row, body, u, id }) {
    const b = await one('SELECT b.*, a.name dest FROM air_freight_bookings b LEFT JOIN airports a ON a.id = b.destination_airport_id WHERE b.id = :i', { i: id });
    await run('INSERT INTO air_freight_tracking_events (booking_id,event_type,location,occurred_at,source,notes,user_id,created_at,updated_at) VALUES (:b,:e,:l,:t,\'Manual\',:n,:u,:t,:t)', { b: id, e: to, l: to === 'Arrived' ? b.dest : null, t: ts(), n: body.remarks || null, u: u.id });
    if (b.leg_id && ['Departed', 'Arrived', 'Handed Over'].includes(to)) await S.legEvent(b.leg_id, { event: { Departed: 'depart', Arrived: 'arrive', 'Handed Over': 'handover' }[to], location: b.dest }, u).catch(() => {});
    await shipmentEvent(b.shipment_id, 'air', id, { Departed: 'Flight departed', Arrived: 'Flight arrived' }[to] || `Air cargo: ${to}`, `${b.ref} flight ${b.flight_no || '-'}: ${to} (manual record)`, null, u, { notify: ['Departed', 'Arrived', 'Handed Over'].includes(to), advance: to === 'Departed' ? 'In Transit' : undefined });
  },
};

// ───────────────────────────── sea freight
HOOKS.vessels = { before(row, { errors }) { if (row.vessel_no && !/^[A-Za-z0-9-]{4,20}$/.test(row.vessel_no)) errors.vessel_no = 'Vessel number (IMO) is invalid.'; } };
HOOKS.sea_bookings = {
  async before(row, { errors, t, isNew, old }) {
    if (row.shipment_id) { const s = await shipRow(row.shipment_id, t); if (!s) errors.shipment_id = 'Shipment not found.'; else if (!row.booking_id) row.booking_id = s.booking_id; }
    if (row.origin_port_id && row.origin_port_id === row.destination_port_id) errors.destination_port_id = 'Origin and destination ports must differ.';
    for (const k of ['origin_port_id', 'destination_port_id']) if (row[k]) { const p = await one('SELECT status, name FROM sea_ports WHERE id = :i', { i: row[k] }, t); if (p && p.status === 'Closed') errors[k] = `${p.name} is closed.`; }
    if (row.line_id && (isNew || row.line_id !== old.line_id)) { const l = await one('SELECT status, name FROM shipping_lines WHERE id = :i', { i: row.line_id }, t); if (l && l.status !== 'Active') errors.line_id = `Shipping line ${l.name} is ${l.status}.`; }
    if (row.vessel_id) { const v = await one('SELECT line_id, status, name FROM vessels WHERE id = :i', { i: row.vessel_id }, t); if (v && v.line_id !== row.line_id) errors.vessel_id = 'Vessel does not belong to the selected shipping line.'; else if (v && v.status !== 'In Service') errors.vessel_id = `Vessel ${v.name} is ${v.status}.`; }
    if (row.container_qty != null && Number(row.container_qty) < 1) errors.container_qty = 'Quantity must be at least 1.';
    if (row.etd && row.eta && row.eta < row.etd) errors.eta = 'ETA is before ETD.';
    if (row.container_no && !/^[A-Z]{4}\d{7}$/.test(String(row.container_no).toUpperCase().replace(/[\s-]/g, ''))) errors.container_no = 'Container number must be 4 letters + 7 digits (ISO 6346, e.g. MSKU1234567).'; else if (row.container_no) row.container_no = String(row.container_no).toUpperCase().replace(/[\s-]/g, '');
  },
  async after(row, { isNew, u, t }) { if (isNew) { await run("INSERT INTO sea_freight_tracking_events (booking_id,event_type,occurred_at,source,notes,user_id,created_at,updated_at) VALUES (:b,'Booked',:t,'Manual','Sea freight booking created',:u,:t,:t)", { b: row.id, t: ts(), u: u.id }, t); await shipmentEvent(row.shipment_id, 'sea', row.id, 'Sea freight booked', `Sea booking ${row.ref} created`, null, u, { notify: false }); } },
  async detail(row) { return { events: await q('SELECT e.*, u.name user_name FROM sea_freight_tracking_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.booking_id = :i ORDER BY e.occurred_at DESC, e.id DESC', { i: row.id }), containers: await q('SELECT * FROM sea_containers WHERE booking_id = :i ORDER BY id', { i: row.id }), documents: await S.listDocs('sea_bookings', row.id), allowed_next: R.sea_bookings.flow[row.status] || [], disclaimer: 'Vessel movements are manually recorded; no live vessel tracking is claimed.' }; },
  async status({ to, row, body }) {
    const x = {}; if (to === 'Container Allocated' && !row.container_no && !body.container_no) throw err(422, 'Record the container number to allocate.', { container_no: 'Required.' });
    if (body.container_no) x.container_no = String(body.container_no).toUpperCase().replace(/[\s-]/g, '');
    if (to === 'Departed') { if (!row.bl_no && !body.bl_no) throw err(422, 'Record the Bill of Lading number before departure.', { bl_no: 'Required.' }); x.actual_departure = isoDT(body.at) || ts(); }
    if (body.bl_no) x.bl_no = body.bl_no; if (to === 'Arrived') x.actual_arrival = isoDT(body.at) || ts();
    if (to === 'Cancelled' && !body.remarks) throw err(422, 'A reason is required.', { remarks: 'Required.' });
    if (to === 'Released') { const d = Number(body.demurrage_days || row.demurrage_days || 0); x.demurrage_days = d; if (body.demurrage_amount != null) x.demurrage_amount = Number(body.demurrage_amount); }
    return x;
  },
  async afterStatus({ to, body, u, id }) {
    const b = await one('SELECT b.*, p.name dest, o.name orig FROM sea_freight_bookings b LEFT JOIN sea_ports p ON p.id = b.destination_port_id LEFT JOIN sea_ports o ON o.id = b.origin_port_id WHERE b.id = :i', { i: id });
    await run('INSERT INTO sea_freight_tracking_events (booking_id,event_type,location,occurred_at,source,notes,user_id,created_at,updated_at) VALUES (:b,:e,:l,:t,\'Manual\',:n,:u,:t,:t)', { b: id, e: to, l: to === 'Arrived' || to === 'Unloaded' ? b.dest : b.orig, t: ts(), n: body.remarks || null, u: u.id });
    if (['Container Allocated', 'Loaded', 'Unloaded'].includes(to) && b.container_no) { const ex = await one('SELECT id FROM sea_containers WHERE booking_id = :b AND container_no = :c', { b: id, c: b.container_no }); if (!ex) await run('INSERT INTO sea_containers (booking_id,container_no,container_type,status,allocated_at,created_at,updated_at) VALUES (:b,:c,:t,\'Allocated\',:n,:n,:n)', { b: id, c: b.container_no, t: b.container_type, n: ts() }); else await run(`UPDATE sea_containers SET status = :s, ${to === 'Loaded' ? 'loaded_at' : to === 'Unloaded' ? 'unloaded_at' : 'allocated_at'} = :n, updated_at = :n WHERE id = :i`, { s: to === 'Container Allocated' ? 'Allocated' : to, n: ts(), i: ex.id }); }
    if (b.leg_id && ['Departed', 'Arrived'].includes(to)) await S.legEvent(b.leg_id, { event: to === 'Departed' ? 'depart' : 'arrive', location: b.dest }, u).catch(() => {});
    await shipmentEvent(b.shipment_id, 'sea', id, { Departed: 'Vessel departed', Arrived: 'Port arrival' }[to] || `Sea freight: ${to}`, `${b.ref} ${b.vessel_id ? 'vessel' : 'sea'} ${to} (manual record)`, to === 'Arrived' ? b.dest : b.orig, u, { notify: ['Departed', 'Arrived', 'Released'].includes(to), advance: to === 'Departed' ? 'In Transit' : undefined });
  },
};
S.addContainer = async (bookingId, body, u) => {
  S.assertWrite(u); const b = await one('SELECT * FROM sea_freight_bookings WHERE id = :i', { i: bookingId }); if (!b) throw err(404, 'Booking not found.');
  const no = String(body.container_no || '').toUpperCase().replace(/[\s-]/g, ''); if (!/^[A-Z]{4}\d{7}$/.test(no)) throw err(422, 'Container number must be 4 letters + 7 digits.', { container_no: 'Invalid.' });
  if (await one('SELECT id FROM sea_containers WHERE booking_id = :b AND container_no = :c', { b: bookingId, c: no })) throw err(409, 'Container already allocated to this booking.');
  const [{ n }] = await q('SELECT COUNT(*) n FROM sea_containers WHERE booking_id = :b', { b: bookingId }); if (Number(n) >= Number(b.container_qty || 1)) throw err(409, `Booking is for ${b.container_qty || 1} container(s); all are allocated.`);
  await run('INSERT INTO sea_containers (booking_id,container_no,container_type,seal_no,status,allocated_at,notes,created_at,updated_at) VALUES (:b,:c,:t,:s,\'Allocated\',:n,:no,:n,:n)', { b: bookingId, c: no, t: body.container_type || b.container_type, s: body.seal_no || null, n: ts(), no: body.notes || null });
  await audit(u, 'container', 'sea_bookings', bookingId, b.shipment_id, { no }); return q('SELECT * FROM sea_containers WHERE booking_id = :b', { b: bookingId });
};
S.addTrackingEvent = async (kind, id, body, u) => {
  S.assertWrite(u); const tbl = kind === 'air' ? 'air_freight_tracking_events' : 'sea_freight_tracking_events'; const bt = kind === 'air' ? 'air_freight_bookings' : 'sea_freight_bookings';
  const b = await one(`SELECT * FROM ${bt} WHERE id = :i`, { i: id }); if (!b) throw err(404, 'Booking not found.'); if (!body.event_type) throw err(422, 'Event type is required.', { event_type: 'Required.' });
  const at = isoDT(body.occurred_at) || ts(); if (at === undefined) throw err(422, 'Invalid date/time.');
  await run(`INSERT INTO ${tbl} (booking_id,event_type,location,occurred_at,source,notes,user_id,created_at,updated_at) VALUES (:b,:e,:l,:a,'Manual',:n,:u,:t,:t)`, { b: id, e: String(body.event_type).slice(0, 40), l: body.location || null, a: at, n: body.notes || null, u: u.id, t: ts() });
  await shipmentEvent(b.shipment_id, kind, id, String(body.event_type).slice(0, 40), `${b.ref}: ${body.event_type}${body.notes ? ` - ${body.notes}` : ''} (manual)`, body.location, u, { notify: false });
  return S.get(kind === 'air' ? 'air_bookings' : 'sea_bookings', id, u);
};

// ───────────────────────────── reference options for dropdowns
const OPT = { countries: ["id, name || ' (' || iso2 || ')' l", 'countries', "status = 'Active'", 'name'], ports: ["id, name || ' (' || port_code || ')' l, country_id", 'sea_ports', "status <> 'Closed'", 'name'], airports: ["id, name || ' (' || iata_code || ')' l, country_id", 'airports', "status <> 'Closed'", 'name'],
  partners: ["id, company_name || ' [' || partner_type || ']' l, country_id", 'international_shipping_partners', "status = 'Approved'", 'company_name'], air_carriers: ['id, name l', 'air_cargo_carriers', "status = 'Active'", 'name'], shipping_lines: ['id, name l', 'shipping_lines', "status = 'Active'", 'name'], vessels: ['id, name l, line_id', 'vessels', "status = 'In Service'", 'name'],
  routes: ['id, name l', 'international_routes', '1=1', 'name'], multi_routes: ['id, ref l', 'international_multi_leg_routes', "status <> 'Cancelled'", 'ref'], legs: ["id, ref || ' (' || origin_location || ' > ' || destination_location || ')' l, shipment_id", 'international_route_legs', "status <> 'Cancelled'", 'ref'],
  shipments: ["id, number l, booking_id, status, service", 'shipments', 'deleted_at IS NULL', 'id DESC'], bookings: ["id, number l, status, service", 'bookings', 'deleted_at IS NULL', 'id DESC'], transporters: ['id, name l', 'transporters', "status = 'Active' AND deleted_at IS NULL", 'name'], vehicles: ['id, plate l, transporter_id', 'vehicles', 'deleted_at IS NULL', 'plate'], drivers: ['id, name l', 'drivers', 'deleted_at IS NULL', 'name'], customers: ['id, name l', 'customers', 'deleted_at IS NULL', 'name'] };
S.options = async (src, qs = {}) => {
  const o = OPT[src]; if (!o) throw err(404, 'Unknown option source.');
  const w = [o[2]]; const rep = {};
  if (qs.q) { w.push(`LOWER(${src === 'shipments' || src === 'bookings' ? 'number' : (OPT[src][0].includes('company_name') ? 'company_name' : src === 'legs' ? 'ref' : 'name')}) LIKE :q`); rep.q = `%${String(qs.q).toLowerCase()}%`; }
  if (qs.country_id && ['ports', 'airports', 'partners'].includes(src)) { w.push('country_id = :c'); rep.c = qs.country_id; }
  if (qs.line_id && src === 'vessels') { w.push('line_id = :ln'); rep.ln = qs.line_id; }
  if (qs.shipment_id && src === 'legs') { w.push('shipment_id = :sh'); rep.sh = qs.shipment_id; }
  if (qs.international === '1' && src === 'shipments') w.push("(service LIKE 'International%' OR booking_id IN (SELECT id FROM bookings WHERE scope = 'international' OR service = 'International') OR id IN (SELECT shipment_id FROM international_multi_leg_routes) OR id IN (SELECT shipment_id FROM international_customs_declarations))");
  if (qs.type && src === 'partners') { w.push('partner_type = :pt'); rep.pt = qs.type; }
  return q(`SELECT ${o[0]} FROM ${o[1]} WHERE ${w.join(' AND ')} ORDER BY ${o[3]} LIMIT 300`, rep);
};
S.meta = (u) => ({
  resources: Object.fromEntries(Object.entries(R).map(([k, r]) => [k, { prefix: r.prefix, perm: r.perm, statusField: r.statusField || null, flow: r.flow || null, fields: r.fields.filter((f) => !(f.k === 'bank_details' && !BANK.includes(role(u))) && !(f.fin && !FIN.includes(role(u)))) }])),
  doc_types: DOC_TYPES, modes: MODES, can_write: Access.canWrite(u), can_approve: APPROVER.includes(role(u)), can_fin: FIN.includes(role(u)), role: role(u),
});

// ───────────────────────────── shipment integration
S.internationalShipments = async (qs = {}) => {
  const rows = await q(`SELECT s.id, s.number, s.status, s.origin, s.destination, s.service, s.eta, s.booking_id, s.customer_id, s.created_at, b.number booking_number, b.scope, c.name customer FROM shipments s LEFT JOIN bookings b ON b.id = s.booking_id LEFT JOIN customers c ON c.id = s.customer_id WHERE s.deleted_at IS NULL AND (s.service LIKE 'International%' OR b.scope = 'international' OR b.service = 'International' OR s.id IN (SELECT shipment_id FROM international_multi_leg_routes) OR s.id IN (SELECT shipment_id FROM international_customs_declarations) OR s.id IN (SELECT shipment_id FROM international_border_crossings) OR s.id IN (SELECT shipment_id FROM air_freight_bookings) OR s.id IN (SELECT shipment_id FROM sea_freight_bookings)) ORDER BY s.id DESC LIMIT 3000`);
  return rows;
};
S.shipmentView = async (id, u) => {
  const s = await one('SELECT s.*, b.number booking_number, b.details booking_details, c.name customer FROM shipments s LEFT JOIN bookings b ON b.id = s.booking_id LEFT JOIN customers c ON c.id = s.customer_id WHERE s.id = :i AND s.deleted_at IS NULL', { i: id });
  if (!s) throw err(404, 'Shipment not found.');
  const sel = async (k) => labels(R[k], await q(`SELECT * FROM ${R[k].table} WHERE shipment_id = :i ORDER BY id`, { i: id }));
  return { shipment: { id: s.id, number: s.number, status: s.status, origin: s.origin, destination: s.destination, service: s.service, booking_id: s.booking_id, booking_number: s.booking_number, customer: s.customer, milestone: s.milestone },
    multi_routes: await sel('multi_routes'), customs: (await sel('customs')).map((x) => present(R.customs, x, u)), borders: await sel('borders'), air: (await sel('air_bookings')).map((x) => present(R.air_bookings, x, u)), sea: (await sel('sea_bookings')).map((x) => present(R.sea_bookings, x, u)) };
};
S.shipmentTimeline = async (id) => { if (!(await shipRow(id))) throw err(404, 'Shipment not found.'); return q('SELECT e.id, e.module, e.event_type, e.description, e.location, e.occurred_at, u.name user_name FROM international_shipment_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.shipment_id = :i ORDER BY e.id DESC', { i: id }); };
S.audit = async (qs) => q('SELECT * FROM international_freight_audit_logs ORDER BY id DESC LIMIT 200');

// ───────────────────────────── dashboard (all numbers come from the tables above)
S.dashboard = async (qs = {}, u) => {
  const ships = await S.internationalShipments();
  const [mrs, customs, borders, airs, seas, legs] = await Promise.all([
    q('SELECT * FROM international_multi_leg_routes'), q('SELECT * FROM international_customs_declarations'), q('SELECT * FROM international_border_crossings'), q('SELECT * FROM air_freight_bookings'), q('SELECT * FROM sea_freight_bookings'),
    q("SELECT * FROM international_route_legs WHERE status <> 'Cancelled'")]);
  const countries = Object.fromEntries((await q('SELECT id, name FROM countries')).map((c) => [c.id, c.name]));
  const by = (arr) => arr.reduce((m, x) => { (m[x.shipment_id] = m[x.shipment_id] || []).push(x); return m; }, {});
  const M = by(mrs); const C = by(customs); const B = by(borders); const A = by(airs); const Z = by(seas); const L = by(legs);
  const items = ships.map((s) => {
    const modes = new Set(); (L[s.id] || []).forEach((l) => modes.add(l.mode)); if ((A[s.id] || []).length) modes.add('Air Freight'); if ((Z[s.id] || []).length) modes.add('Sea Freight');
    const mode = modes.size > 1 ? 'Multimodal Freight' : [...modes][0] || null;
    const m = (M[s.id] || [])[0]; const c = (C[s.id] || [])[0];
    const partners = (L[s.id] || []).map((l) => l.partner_id).filter(Boolean);
    return { ...s, mode, origin_country_id: m ? m.origin_country_id : (c ? c.origin_country_id : null), destination_country_id: m ? m.destination_country_id : (c ? c.destination_country_id : null),
      customs_status: c ? c.status : 'Not Started', border_status: (B[s.id] || []).length ? B[s.id][B[s.id].length - 1].status : null, partners, customs: C[s.id] || [], borders: B[s.id] || [], air: A[s.id] || [], sea: Z[s.id] || [], legs: L[s.id] || [] };
  }).filter((x) => (!qs.origin_country_id || String(x.origin_country_id) === String(qs.origin_country_id)) && (!qs.destination_country_id || String(x.destination_country_id) === String(qs.destination_country_id))
    && (!qs.mode || x.mode === qs.mode) && (!qs.partner_id || x.partners.includes(Number(qs.partner_id))) && (!qs.status || x.status === qs.status) && (!qs.customs_status || x.customs_status === qs.customs_status)
    && (!qs.border_status || x.borders.some((b) => b.status === qs.border_status)) && (!qs.from || String(x.created_at).slice(0, 10) >= qs.from) && (!qs.to || String(x.created_at).slice(0, 10) <= qs.to));
  const cnt = (f) => items.filter(f).length; const IN_TRANSIT = ['Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Picked Up'];
  const delayed = (x) => x.status === 'On Hold' || x.borders.some((b) => b.status === 'Delayed') || x.legs.some((l) => l.est_arrival && !l.act_arrival && l.est_arrival < ts() && EXECUTED.includes(l.status)) || (x.eta && String(x.eta).slice(0, 10) < today() && !['Delivered', 'Cancelled', 'Returned'].includes(x.status));
  const stats = {
    total: items.length, pending_bookings: Number((await q("SELECT COUNT(*) n FROM bookings WHERE deleted_at IS NULL AND status IN ('Pending','Under Review') AND (scope = 'international' OR service = 'International' OR booking_type = 'International Freight')").catch(() => [{ n: 0 }]))[0].n),
    in_transit: cnt((x) => IN_TRANSIT.includes(x.status)), customs_pending: cnt((x) => x.customs.length && !['Cleared', 'Rejected'].includes(x.customs_status)), customs_cleared: cnt((x) => x.customs.length && x.customs.every((c) => c.status === 'Cleared')),
    border_pending: cnt((x) => x.borders.some((b) => !['Cleared', 'Crossing Completed', 'Rejected'].includes(b.status))), delayed: cnt(delayed),
    // Air/sea figures count shipments that use that mode, including multimodal shipments.
    air: cnt((x) => x.air.length > 0 || x.legs.some((l) => l.mode === 'Air Freight')),
    sea: cnt((x) => x.sea.length > 0 || x.legs.some((l) => l.mode === 'Sea Freight')),
    multimodal: cnt((x) => x.mode === 'Multimodal Freight'),
    completed: cnt((x) => x.status === 'Delivered'), cancelled: cnt((x) => x.status === 'Cancelled'),
  };
  const tally = (fn) => { const m = {}; items.forEach((x) => { const k = fn(x); if (k) m[k] = (m[k] || 0) + 1; }); return Object.entries(m).map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count); };
  const lanes = {}; items.forEach((x) => { if (x.origin_country_id && x.destination_country_id) { const k = `${countries[x.origin_country_id]} → ${countries[x.destination_country_id]}`; lanes[k] = lanes[k] || { lane: k, count: 0, in_transit: 0 }; lanes[k].count++; if (IN_TRANSIT.includes(x.status)) lanes[k].in_transit++; } });
  const partners = await q("SELECT id, company_name FROM international_shipping_partners WHERE status = 'Approved'");
  const perf = []; for (const p of partners) { const pf = await S.partnerPerformance(p.id); if (pf.legs_assigned) perf.push({ partner: p.company_name, ...pf }); }
  const upcomingSea = (await labels(R.sea_bookings, await q("SELECT * FROM sea_freight_bookings WHERE status IN ('Booked','Container Allocated','Loaded') AND etd IS NOT NULL ORDER BY etd LIMIT 8"))).map((x) => present(R.sea_bookings, x, u));
  const upcomingAir = (await labels(R.air_bookings, await q("SELECT * FROM air_freight_bookings WHERE status IN ('Booked','Accepted','At Airport Handling') AND departure_at IS NOT NULL ORDER BY departure_at LIMIT 8"))).map((x) => present(R.air_bookings, x, u));
  const pendingDocs = await q("SELECT d.id, d.doc_type, d.owner_type, d.owner_id, d.created_at, s.number shipment FROM international_documents d LEFT JOIN shipments s ON s.id = d.shipment_id WHERE d.status = 'Pending' ORDER BY d.id DESC LIMIT 10");
  const ids = new Set(items.map((x) => x.id));
  return { stats, filters_applied: Object.keys(qs).filter((k) => qs[k]),
    by_origin: tally((x) => countries[x.origin_country_id]), by_destination: tally((x) => countries[x.destination_country_id]), by_mode: tally((x) => x.mode), customs_status: tally((x) => x.customs.length ? x.customs_status : null), border_status: (() => { const m = {}; items.forEach((x) => x.borders.forEach((b) => { m[b.status] = (m[b.status] || 0) + 1; })); return Object.entries(m).map(([label, count]) => ({ label, count })); })(),
    lanes: Object.values(lanes).sort((a, b) => b.count - a.count).slice(0, 12), tracking: items.filter((x) => IN_TRANSIT.includes(x.status)).slice(0, 15).map((x) => ({ id: x.id, number: x.number, status: x.status, milestone: x.milestone, origin: x.origin, destination: x.destination, mode: x.mode })),
    upcoming_vessels: upcomingSea, upcoming_flights: upcomingAir, delayed: items.filter(delayed).slice(0, 10).map((x) => ({ id: x.id, number: x.number, status: x.status, destination: x.destination, eta: x.eta })), pending_docs: pendingDocs, partner_performance: perf,
    activities: (await q('SELECT e.shipment_id, e.module, e.event_type, e.description, e.occurred_at, s.number shipment FROM international_shipment_events e LEFT JOIN shipments s ON s.id = e.shipment_id ORDER BY e.id DESC LIMIT 15')).filter((a) => ids.has(a.shipment_id) || !qs.mode) };
};

S.seaSummary = async () => {
  const since = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const [{ containers_30d = 0 } = {}] = await q(`SELECT
    COALESCE((SELECT SUM(container_qty) FROM sea_freight_bookings WHERE created_at >= :since AND status <> 'Cancelled'), 0) +
    COALESCE((SELECT SUM(s.containers) FROM shipments s WHERE s.deleted_at IS NULL AND s.service = 'Sea Freight' AND s.created_at >= :since
      AND NOT EXISTS (SELECT 1 FROM sea_freight_bookings b WHERE b.shipment_id = s.id)), 0) containers_30d`, { since });
  const [{ active_ports = 0 } = {}] = await q("SELECT COUNT(*) active_ports FROM sea_ports WHERE status = 'Operational'");
  const [{ active_vessels = 0 } = {}] = await q("SELECT COUNT(*) active_vessels FROM vessels WHERE status = 'In Service'");
  // The legacy port register remains editable through the shared dataset screens. Include
  // those real records in the sea coordination summary while the dedicated port master grows.
  const rows = await require('../models').DatasetRecord.findAll({ where: { dataset: 'ports' }, attributes: ['data'], raw: true });
  const data = rows.map((r) => { if (Array.isArray(r.data)) return r.data; try { return JSON.parse(r.data || '[]'); } catch (_) { return []; } });
  const num = (v) => { const n = Number(String(v ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : 0; };
  const legacyVessels = data.reduce((n, r) => n + num(r[2]), 0);
  const dwell = data.map((r) => num(r[3])).filter((n) => n > 0);
  return { containers_30d: Number(containers_30d), active_ports: Number(active_ports), active_vessels: Number(active_vessels),
    vessels_in_port: legacyVessels || Number(active_vessels), avg_dwell: dwell.length ? dwell.reduce((a, b) => a + b, 0) / dwell.length : null };
};
S.activities = async () => q('SELECT e.shipment_id, e.module, e.event_type, e.description, e.occurred_at, s.number shipment FROM international_shipment_events e LEFT JOIN shipments s ON s.id = e.shipment_id ORDER BY e.id DESC LIMIT 50');

S.SLUG_RESOURCE = { 'intl-overview': 'dashboard', 'country-management': 'countries', 'routes-corridors': 'routes', 'multi-leg': 'multi_routes', 'border-crossings': 'borders', 'customs-clearance': 'customs', 'shipping-partners': 'partners', 'air-carriers': 'air_carriers', 'sea-ports': 'ports' };
module.exports = S;
