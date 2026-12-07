'use strict';
/** Transporters & Fleet Partners: registration, KYC, vehicles, drivers, contracts, commissions, performance. Raw bound SQL; soft deletes honoured. */
const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
const models = require('../models');
const { sequelize, User } = models;
const { HttpError } = require('../utils/HttpError');

// aggregate columns come back as strings on PostgreSQL (bigint / numeric) - normalise so `if (row.n)` is safe
const AGG = new Set(['n', 'total', 'active', 'inactive', 'maintenance', 'pending', 'available', 'orders', 'completed', 'cancelled', 'value', 'amount', 'docs', 'vehicles', 'drivers', 'verified', 'suspended', 'expiring', 'won', 'documents', 'avgpct', 'a', 'avg']);
const norm = (r) => { for (const k of Object.keys(r)) if (AGG.has(k) && typeof r[k] === 'string' && r[k] !== '' && !Number.isNaN(Number(r[k]))) r[k] = Number(r[k]); return r; };
const q = async (sql, r = {}, t) => (await sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t })).map(norm);
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const run = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, transaction: t });
const ts = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const today = () => new Date().toISOString().slice(0, 10);
const inDays = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const bad = (m, s = 422) => { throw new HttpError(s, m); };
const nz = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const arr = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
const js = (v) => JSON.stringify(arr(v));
const unjs = (v) => { try { return JSON.parse(v || '[]'); } catch (_) { return []; } };
const like = (s) => `%${String(s).toLowerCase().replace(/[%_\\]/g, '')}%`;
const L = (cols) => '(' + cols.map((c) => `LOWER(${c}) LIKE :s`).join(' OR ') + ')';
const dateOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !Number.isNaN(Date.parse(v));
const invalid = (errors) => { const e = new HttpError(422, 'Please correct the highlighted fields.'); e.errors = errors; return e; };
const insert = async (table, row, t) => {
  const k = Object.keys(row); await run(`INSERT INTO ${table} (${k.join(',')}) VALUES (${k.map((x) => ':' + x).join(',')})`, row, t);
  return (await one('SELECT MAX(id) AS n FROM ' + table, {}, t)).n;
};
const update = (table, id, row, t) => { const k = Object.keys(row); return run(`UPDATE ${table} SET ${k.map((x) => `${x}=:${x}`).join(',')} WHERE id=:__id`, { ...row, __id: id }, t); };
const tx = (fn) => sequelize.transaction(fn);
const cnt = async (sql, r, t) => num((await one(sql, r, t)).n);
const audit = (user, entity, id, action, detail, t) => run('INSERT INTO fleet_audit_logs (user_id,entity,entity_id,action,detail,created_at,updated_at) VALUES (:u,:e,:i,:a,:d,:n,:n)', { u: user ? user.id : null, e: entity, i: id, a: action, d: detail ? String(detail).slice(0, 500) : null, n: ts() }, t);
const paged = (qs) => { const size = Math.min(100, Math.max(5, num(qs.size, 10))); const page = Math.max(1, num(qs.page, 1)); return { size, page, off: (page - 1) * size }; };
const pages = (total, size) => Math.max(1, Math.ceil(total / size));

const S = {
  TYPES: ['Individual', 'Company'], STATUSES: ['Active', 'Inactive', 'Pending', 'Suspended'],
  KYC: ['Not Submitted', 'Pending Verification', 'Under Review', 'Additional Documents Required', 'Approved', 'Rejected', 'Expired'],
  VEH_STATUS: ['Available', 'On Trip', 'Maintenance', 'Inactive'], DRV_STATUS: ['Available', 'On Trip', 'On Leave', 'Inactive', 'Suspended'],
  DOC_TYPES: { transporter: ['Business Registration Certificate', 'GST Certificate', 'PAN Document', 'Insurance Document', 'Other Supporting Document'], vehicle: ['Registration Certificate', 'Insurance', 'Fitness Certificate', 'Permit', 'Pollution Certificate', 'Other'], driver: ['Driver Photograph', 'Driving Licence', 'Medical/Fitness Certificate', 'Other'], contract: ['Signed Agreement'] },
  MIME: { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'application/msword': '.doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx' },
  q, one, run, audit,

  async reference() {
    return {
      types: S.TYPES, statuses: S.STATUSES, kyc: S.KYC, vehicleStatuses: S.VEH_STATUS, driverStatuses: S.DRV_STATUS, docTypes: S.DOC_TYPES,
      geo: await q('SELECT DISTINCT country, state, city FROM transporters WHERE deleted_at IS NULL AND country IS NOT NULL ORDER BY country, state, city'),
      transporters: await q("SELECT id, code, name, status, kyc_status FROM transporters WHERE deleted_at IS NULL AND onboarding_status <> 'Draft' ORDER BY name"),
      vehicleTypes: (await q('SELECT DISTINCT type FROM vehicles WHERE deleted_at IS NULL ORDER BY type')).map((x) => x.type),
    };
  },

  // ───────────── Transporters
  async list(qs) {
    const w = ['t.deleted_at IS NULL']; const r = {};
    if (qs.q) { w.push(L(['t.name', 't.company_name', 't.phone', 't.email', 't.code'])); r.s = like(qs.q); }
    if (qs.status === 'Verified') w.push("t.kyc_status = 'Approved'"); else if (qs.status) { w.push('t.status = :st'); r.st = qs.status; }
    if (qs.onboarding) { w.push('t.onboarding_status = :ob'); r.ob = qs.onboarding; } else if (!qs.drafts) w.push("t.onboarding_status <> 'Draft'");
    if (qs.kyc) { w.push('t.kyc_status = :kyc'); r.kyc = qs.kyc; }
    for (const c of ['city', 'state', 'country']) if (qs[c]) { w.push(`t.${c} = :${c}`); r[c] = qs[c]; }
    if (qs.from) { w.push('t.registered_on >= :f'); r.f = qs.from; } if (qs.to) { w.push('t.registered_on <= :to'); r.to = qs.to; }
    const sort = { name: 't.name', date: 't.registered_on', status: 't.status', performance: 't.rating', code: 't.code' }[qs.sort] || 't.id';
    const dir = qs.dir === 'asc' ? 'ASC' : 'DESC'; const p = paged(qs);
    const total = await cnt(`SELECT COUNT(*) AS n FROM transporters t WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT t.id,t.code,t.name,t.company_name,t.transporter_type,t.contact_person,t.email,t.phone,t.city,t.state,t.country,t.status,t.onboarding_status,t.kyc_status,t.rating,t.registered_on,t.reg_step,
      (SELECT COUNT(*) FROM vehicles v WHERE v.transporter_id=t.id AND v.deleted_at IS NULL) AS vehicles, (SELECT COUNT(*) FROM drivers d WHERE d.transporter_id=t.id AND d.deleted_at IS NULL) AS drivers
      FROM transporters t WHERE ${w.join(' AND ')} ORDER BY ${sort} ${dir}, t.id DESC LIMIT ${p.size} OFFSET ${p.off}`, r);
    const kpis = await one(`SELECT COUNT(*) AS total, SUM(CASE WHEN status='Active' THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN onboarding_status='Pending' THEN 1 ELSE 0 END) AS pending, SUM(CASE WHEN kyc_status='Approved' THEN 1 ELSE 0 END) AS verified, SUM(CASE WHEN status='Suspended' THEN 1 ELSE 0 END) AS suspended FROM transporters WHERE deleted_at IS NULL AND onboarding_status<>'Draft'`);
    return { rows, total, page: p.page, size: p.size, pages: pages(total, p.size), kpis };
  },

  async get(id, { bank = false } = {}) {
    const t = await one('SELECT * FROM transporters WHERE id=:id AND deleted_at IS NULL', { id }); if (!t) bad('Transporter not found.', 404);
    const p = (await one('SELECT * FROM transporter_profiles WHERE transporter_id=:id', { id })) || {};
    for (const k of ['service_areas', 'transport_categories', 'vehicle_types']) p[k] = unjs(p[k]);
    if (!bank && p.bank_account) p.bank_account = '•••• ' + String(p.bank_account).slice(-4);
    return { ...t, profile: p, documents: await S.documents('transporter', id) };
  },

  async profile(id, bank) {
    const t = await S.get(id, { bank });
    const [vehicles, drivers, contracts, kycHistory, ratings, activity, commissionSummary] = await Promise.all([
      q('SELECT id,code,plate,type,status,verification_status,insurance_expiry FROM vehicles WHERE transporter_id=:id AND deleted_at IS NULL ORDER BY id DESC', { id }),
      q('SELECT id,code,name,phone,status,licence_expiry,vehicle_id FROM drivers WHERE transporter_id=:id AND deleted_at IS NULL ORDER BY id DESC', { id }),
      q('SELECT * FROM transporter_contracts WHERE transporter_id=:id AND deleted_at IS NULL ORDER BY id DESC', { id }),
      q('SELECT * FROM kyc_events WHERE transporter_id=:id ORDER BY id DESC', { id }),
      q('SELECT r.*, u.name AS rater FROM transporter_ratings r LEFT JOIN users u ON u.id=r.rated_by WHERE r.transporter_id=:id ORDER BY r.id DESC LIMIT 20', { id }),
      q("SELECT action, detail, created_at FROM fleet_audit_logs WHERE entity='transporter' AND entity_id=:id ORDER BY id DESC LIMIT 25", { id }),
      q('SELECT status, COUNT(*) AS n, COALESCE(SUM(commission_amount),0) AS amount FROM commission_transactions WHERE transporter_id=:id GROUP BY status', { id }),
    ]);
    return { transporter: t, vehicles, drivers, contracts, activeContract: contracts.find((c) => c.status === 'Active') || null, kycHistory, ratings, activity, commissionSummary, performance: await S.performance(id, {}) };
  },

  async _dup(table, field, value, excludeId, label) {
    if (!value) return;
    const key = table === 'transporters' ? 'id' : 'transporter_id';
    const where = (table === 'transporters' ? 'deleted_at IS NULL AND ' : '') + `${field}=:v` + (excludeId ? ` AND ${key}<>:x` : '');
    if (await one(`SELECT 1 AS n FROM ${table} WHERE ${where}`, { v: value, x: excludeId })) bad(`${label} is already registered.`, 409);
  },

  REQUIRED: { name: 'Transporter name', contact_person: 'Contact person', email: 'Email address', phone: 'Mobile number', business_reg_no: 'Business registration number', business_type: 'Business type', address: 'Business address', country: 'Country', state: 'State', city: 'City', postal_code: 'Postal code', bank_holder: 'Account holder name', bank_name: 'Bank name', bank_account: 'Account number', bank_code: 'IFSC/SWIFT code' },

  validate(b, submit) {
    const e = {};
    if (!nz(b.name)) e.name = 'Transporter name is required.';
    if (b.transporter_type && !S.TYPES.includes(b.transporter_type)) e.transporter_type = 'Type must be Individual or Company.';
    if (nz(b.email) && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(b.email)) e.email = 'Enter a valid email address.';
    for (const k of ['phone', 'alt_phone']) if (nz(b[k]) && !/^\+?[0-9 ()-]{7,20}$/.test(b[k])) e[k] = 'Enter a valid phone number.';
    if (nz(b.website) && !/^https?:\/\/\S+\.\S+/.test(b.website)) e.website = 'Website must start with http:// or https://';
    if (nz(b.fleet_size) && !(Number.isInteger(num(b.fleet_size, -1)) && num(b.fleet_size) >= 0)) e.fleet_size = 'Fleet size must be a whole number.';
    if (submit) {
      for (const [k, l] of Object.entries(S.REQUIRED)) if (!nz(b[k])) e[k] = `${l} is required.`;
      if (b.transporter_type === 'Company' && !nz(b.company_name)) e.company_name = 'Company name is required for companies.';
      if (!arr(b.service_areas).length) e.service_areas = 'Select at least one service area.';
      if (!arr(b.transport_categories).length) e.transport_categories = 'Select at least one transport category.';
    }
    if (Object.keys(e).length) throw invalid(e);
  },

  async save(b, user, id) {
    const submit = b.submit === true || b.submit === 'true' || b.submit === '1';
    S.validate(b, submit);
    await S._dup('transporters', 'name', nz(b.name), id, 'This transporter name');
    await S._dup('transporters', 'email', nz(b.email), id, 'This email');
    await S._dup('transporters', 'phone', nz(b.phone), id, 'This mobile number');
    await S._dup('transporter_profiles', 'business_reg_no', nz(b.business_reg_no), id, 'This business registration number');
    const newId = await tx(async (t) => {
      const T = { transporter_type: b.transporter_type || 'Company', name: nz(b.name), company_name: nz(b.company_name), contact_person: nz(b.contact_person), email: nz(b.email), phone: nz(b.phone), alt_phone: nz(b.alt_phone), website: nz(b.website), address: nz(b.address), country: nz(b.country), state: nz(b.state), city: nz(b.city), postal_code: nz(b.postal_code), updated_at: ts() };
      const P = { business_reg_no: nz(b.business_reg_no), business_type: nz(b.business_type), gst_no: nz(b.gst_no), pan_no: nz(b.pan_no), tax_id: nz(b.tax_id), service_areas: js(b.service_areas), transport_categories: js(b.transport_categories), vehicle_types: js(b.vehicle_types), fleet_size: num(b.fleet_size), operating_locations: nz(b.operating_locations), years_experience: num(b.years_experience), capacity: nz(b.capacity), bank_holder: nz(b.bank_holder), bank_name: nz(b.bank_name), bank_account: nz(b.bank_account), bank_code: nz(b.bank_code), bank_branch: nz(b.bank_branch), updated_at: ts() };
      if (P.bank_account && /^•/.test(P.bank_account)) delete P.bank_account;   // masked value posted back unchanged
      if (b.reg_step) T.reg_step = Math.min(6, Math.max(1, num(b.reg_step, 1)));
      let cur = null;
      if (id) { cur = await one('SELECT * FROM transporters WHERE id=:id AND deleted_at IS NULL', { id }, t); if (!cur) bad('Transporter not found.', 404); }
      const wasDraft = !cur || cur.onboarding_status === 'Draft';
      if (submit && wasDraft && id) {
        if (!(await cnt("SELECT COUNT(*) AS n FROM partner_documents WHERE owner_type='transporter' AND owner_id=:id AND doc_type='Business Registration Certificate' AND deleted_at IS NULL", { id }, t))) { const e = invalid({ documents: 'Business Registration Certificate is required.' }); e.message = 'Upload the Business Registration Certificate before submitting.'; throw e; }
      }
      if (submit && wasDraft && !id) { const e = invalid({ documents: 'Business Registration Certificate is required.' }); e.message = 'Save the draft and upload the Business Registration Certificate before submitting.'; throw e; }
      if (submit && wasDraft) Object.assign(T, { onboarding_status: 'Pending', status: 'Pending', registered_on: today(), reg_step: 6 });
      if (!id) {
        Object.assign(T, { onboarding_status: 'Draft', status: 'Pending', code: 'TMP' + crypto.randomBytes(5).toString('hex'), created_at: ts(), kyc_status: 'Not Submitted', reg_step: T.reg_step || 1 });
        id = await insert('transporters', T, t); await update('transporters', id, { code: 'TRN-' + (20000 + id) }, t);
        await insert('transporter_profiles', { ...P, transporter_id: id, created_at: ts() }, t); await audit(user, 'transporter', id, 'draft_saved', T.name, t);
      } else {
        await update('transporters', id, T, t);
        const has = await one('SELECT id FROM transporter_profiles WHERE transporter_id=:id', { id }, t);
        if (has) await update('transporter_profiles', has.id, P, t); else await insert('transporter_profiles', { ...P, transporter_id: id, created_at: ts() }, t);
        await audit(user, 'transporter', id, submit && wasDraft ? 'registered' : wasDraft ? 'draft_saved' : 'updated', T.name, t);
      }
      return id;
    });
    return S.get(newId, { bank: true });
  },

  async setStatus(id, to, reason, user) {
    const t = await S.get(id); const from = t.status;
    if (!S.STATUSES.includes(to)) bad('Invalid status.');
    if (t.onboarding_status === 'Draft') bad('A draft registration has no status yet. Submit the registration first.');
    if (to === 'Active' && t.onboarding_status !== 'Approved') bad('Approve the onboarding application before activating this transporter.');
    if ((to === 'Suspended' || to === 'Inactive') && !nz(reason)) bad(`A reason is required to ${to === 'Suspended' ? 'suspend' : 'deactivate'} a transporter.`);
    await update('transporters', id, { status: to, status_reason: nz(reason), updated_at: ts() });
    if (to === 'Suspended' || to === 'Inactive') await run("UPDATE vehicles SET status='Inactive', updated_at=:n WHERE transporter_id=:id AND status='Available' AND deleted_at IS NULL", { n: ts(), id });
    if (to === 'Active' && from !== 'Active') await run("UPDATE vehicles SET status='Available', updated_at=:n WHERE transporter_id=:id AND status='Inactive' AND deleted_at IS NULL", { n: ts(), id });
    await audit(user, 'transporter', id, 'status_' + to.toLowerCase(), `${from} → ${to}${reason ? ': ' + reason : ''}`);
    return S.get(id);
  },

  async decideOnboarding(id, decision, reason, user) {
    const t = await S.get(id); if (t.onboarding_status !== 'Pending') bad('Only pending applications can be decided.', 409);
    if (decision === 'approve') await update('transporters', id, { onboarding_status: 'Approved', status: 'Active', updated_at: ts() });
    else if (decision === 'reject') { if (!nz(reason)) bad('A rejection reason is required.'); await update('transporters', id, { onboarding_status: 'Rejected', status: 'Inactive', status_reason: reason, updated_at: ts() }); }
    else bad('Decision must be approve or reject.');
    await audit(user, 'transporter', id, 'onboarding_' + decision, reason); return S.get(id);
  },

  async remove(id, user) {
    const t = await S.get(id);
    const v = await cnt('SELECT COUNT(*) AS n FROM vehicles WHERE transporter_id=:id AND deleted_at IS NULL', { id });
    const d = await cnt('SELECT COUNT(*) AS n FROM drivers WHERE transporter_id=:id AND deleted_at IS NULL', { id });
    const c = await cnt("SELECT COUNT(*) AS n FROM transporter_contracts WHERE transporter_id=:id AND status='Active' AND deleted_at IS NULL", { id });
    const o = await cnt('SELECT COUNT(*) AS n FROM dispatches WHERE transporter_id=:id', { id });
    if (v || d || c || o) bad(`Cannot delete ${t.name}: it still has ${v} vehicle(s), ${d} driver(s), ${c} active contract(s) and ${o} dispatch record(s). Remove or terminate them first, or deactivate the transporter instead.`, 409);
    await update('transporters', id, { deleted_at: ts() }); await audit(user, 'transporter', id, 'deleted', t.name); return { id };
  },

  // ───────────── Documents (secure upload)
  async addDocument(file, b, user) {
    const type = b.owner_type; const owner = num(b.owner_id);
    const table = { transporter: 'transporters', vehicle: 'vehicles', driver: 'drivers', contract: 'transporter_contracts' }[type]; if (!table) bad('Invalid document owner.');
    if (!(await one(`SELECT id FROM ${table} WHERE id=:id AND deleted_at IS NULL`, { id: owner }))) bad('Owner record not found.', 404);
    if (!file) bad('Choose a file to upload.');
    const ext = S.MIME[file.mimetype]; if (!ext) bad('Unsupported file type. Allowed: PDF, JPG, PNG, DOC, DOCX, XLSX.');
    if (file.size > 10 * 1024 * 1024) bad('File is larger than 10 MB.');
    if (!nz(b.doc_type)) bad('Document type is required.');
    if (nz(b.expires_on) && !dateOk(b.expires_on)) bad('Expiry must be a valid date (YYYY-MM-DD).');
    const dir = path.join(__dirname, '../../storage/uploads/fleet'); fs.mkdirSync(dir, { recursive: true });
    const name = crypto.randomBytes(16).toString('hex') + ext; fs.writeFileSync(path.join(dir, name), file.buffer);
    const id = await insert('partner_documents', { owner_type: type, owner_id: owner, doc_type: String(b.doc_type).slice(0, 80), filename: String(file.originalname || 'file').replace(/[^\w.\- ]/g, '_').slice(0, 200), mime: file.mimetype, size: file.size, path: name, status: 'Pending Verification', expires_on: nz(b.expires_on), created_at: ts(), updated_at: ts() });
    await audit(user, type, owner, 'document_uploaded', `${b.doc_type} (${file.originalname})`);
    return one('SELECT id,doc_type,filename,status,expires_on FROM partner_documents WHERE id=:id', { id });
  },
  documents(type, id) { return q('SELECT id,doc_type,filename,mime,size,status,expires_on,reject_reason,created_at FROM partner_documents WHERE owner_type=:t AND owner_id=:i AND deleted_at IS NULL ORDER BY id DESC', { t: type, i: id }); },
  async documentFile(id) { const d = await one('SELECT * FROM partner_documents WHERE id=:id AND deleted_at IS NULL', { id }); if (!d) bad('Document not found.', 404); const f = path.join(__dirname, '../../storage/uploads/fleet', path.basename(d.path)); if (!fs.existsSync(f)) bad('File is missing from storage.', 404); return { d, f }; },
  async deleteDocument(id, user) { const d = await one('SELECT * FROM partner_documents WHERE id=:id AND deleted_at IS NULL', { id }); if (!d) bad('Document not found.', 404); await update('partner_documents', id, { deleted_at: ts() }); await audit(user, d.owner_type, d.owner_id, 'document_deleted', d.doc_type); return { id }; },
  async decideDocument(id, status, reason, user) {
    const d = await one('SELECT * FROM partner_documents WHERE id=:id AND deleted_at IS NULL', { id }); if (!d) bad('Document not found.', 404);
    if (!['Verified', 'Rejected', 'Pending Verification', 'Additional Required'].includes(status)) bad('Invalid document status.');
    if ((status === 'Rejected' || status === 'Additional Required') && !nz(reason)) bad('A reason is required.');
    await update('partner_documents', id, { status, reject_reason: ['Rejected', 'Additional Required'].includes(status) ? reason : null, verified_by: user.id, verified_at: ts(), updated_at: ts() });
    await audit(user, d.owner_type, d.owner_id, 'document_' + status.toLowerCase().replace(/ /g, '_'), `${d.doc_type}${reason ? ': ' + reason : ''}`);
    if (d.owner_type === 'transporter' && status === 'Rejected') await S.kycTransition(d.owner_id, 'Additional Documents Required', 'document_rejected', `${d.doc_type} rejected: ${reason}`, user, true);
    return one('SELECT id,doc_type,status,reject_reason FROM partner_documents WHERE id=:id', { id });
  },

  // ───────────── KYC
  async kycTransition(id, to, action, reason, user, onlyIfApprovedOrPending) {
    const t = await one('SELECT kyc_status FROM transporters WHERE id=:id AND deleted_at IS NULL', { id }); if (!t) bad('Transporter not found.', 404);
    if (onlyIfApprovedOrPending && !['Approved', 'Pending Verification', 'Under Review'].includes(t.kyc_status)) return;
    await update('transporters', id, { kyc_status: to, updated_at: ts() });
    if (to === 'Approved') await run("UPDATE transporters SET status='Active', updated_at=:n WHERE id=:id AND status='Pending' AND onboarding_status='Approved'", { n: ts(), id });
    await insert('kyc_events', { transporter_id: id, action, from_status: t.kyc_status, to_status: to, reason: nz(reason), user_id: user ? user.id : null, created_at: ts(), updated_at: ts() });
    await audit(user, 'transporter', id, 'kyc_' + action, `${t.kyc_status} → ${to}${reason ? ': ' + reason : ''}`);
  },
  async kyc(id) {
    await S.expiryScan(); const t = await S.get(id);
    return { transporter: { id: t.id, code: t.code, name: t.name, kyc_status: t.kyc_status, status: t.status }, documents: t.documents, history: await q('SELECT k.*, u.name AS actor FROM kyc_events k LEFT JOIN users u ON u.id=k.user_id WHERE transporter_id=:id ORDER BY k.id DESC', { id }), requiredTypes: S.DOC_TYPES.transporter };
  },
  async kycAction(id, action, reason, user) {
    const t = await S.get(id); const docs = t.documents; const st = t.kyc_status;
    if (t.onboarding_status === 'Draft') bad('Complete the registration before KYC.');
    if (action === 'submit') { if (!docs.length) bad('Upload at least one document before submitting KYC.'); if (!['Not Submitted', 'Additional Documents Required', 'Rejected', 'Expired'].includes(st)) bad(`KYC is already ${st}.`, 409); await S.kycTransition(id, 'Pending Verification', 'submitted', null, user); }
    else if (action === 'review') { if (st !== 'Pending Verification') bad('Only submissions pending verification can be moved under review.', 409); await S.kycTransition(id, 'Under Review', 'review_started', null, user); }
    else if (action === 'approve') {
      if (st === 'Approved') bad('KYC is already approved.', 409);
      if (!docs.length) bad('Upload and verify the required documents before approving KYC.');
      if (!docs.some((d) => d.doc_type === 'Business Registration Certificate' && d.status === 'Verified')) bad('Verify the Business Registration Certificate before approving KYC.');
      const open = docs.filter((d) => d.status !== 'Verified');
      if (open.length) bad(`${open.length} document(s) are not verified yet: ${open.map((d) => d.doc_type).join(', ')}.`);
      await S.kycTransition(id, 'Approved', 'approved', null, user);
    } else if (action === 'reject') { if (!nz(reason)) bad('A rejection reason is required.'); if (st === 'Not Submitted') bad('Nothing has been submitted.', 409); await S.kycTransition(id, 'Rejected', 'rejected', reason, user); }
    else if (action === 'request_documents') { if (!nz(reason)) bad('Describe which additional documents are needed.'); if (st === 'Not Submitted') bad('Nothing has been submitted.', 409); await S.kycTransition(id, 'Additional Documents Required', 'documents_requested', reason, user); }
    else bad('Unknown KYC action.');
    return S.kyc(id);
  },
  /** Marks documents past expiry, flips Approved KYC to Expired and expires contracts past their end date. */
  async expiryScan() {
    const d = today();
    await run("UPDATE transporters SET status='Active', updated_at=:n WHERE deleted_at IS NULL AND status='Pending' AND onboarding_status='Approved' AND kyc_status='Approved'", { n: ts() });
    await run("UPDATE partner_documents SET status='Expired', updated_at=:n WHERE deleted_at IS NULL AND expires_on IS NOT NULL AND expires_on < :d AND status IN ('Verified','Pending Verification')", { n: ts(), d });
    for (const r of await q("SELECT DISTINCT d.owner_id AS n FROM partner_documents d JOIN transporters t ON t.id=d.owner_id WHERE d.owner_type='transporter' AND d.status='Expired' AND d.deleted_at IS NULL AND t.kyc_status='Approved'")) await S.kycTransition(r.n, 'Expired', 'document_expired', 'A verified document has expired. Renewal required.', null);
    await run("UPDATE transporter_contracts SET status='Expired', updated_at=:n WHERE deleted_at IS NULL AND status='Active' AND end_date < :d", { n: ts(), d });
  },
  async alerts() {
    await S.expiryScan(); const s = { s: inDays(30) };
    return {
      documents: await q('SELECT id,owner_type,owner_id,doc_type,expires_on,status FROM partner_documents WHERE deleted_at IS NULL AND expires_on IS NOT NULL AND expires_on <= :s ORDER BY expires_on LIMIT 50', s),
      contracts: await q("SELECT c.id,c.number,c.end_date,c.status,t.name FROM transporter_contracts c JOIN transporters t ON t.id=c.transporter_id WHERE c.deleted_at IS NULL AND c.status IN ('Active','Expired') AND c.end_date <= :s ORDER BY c.end_date LIMIT 50", s),
      insurance: await q('SELECT id,plate,insurance_expiry FROM vehicles WHERE deleted_at IS NULL AND insurance_expiry IS NOT NULL AND insurance_expiry <= :s ORDER BY insurance_expiry LIMIT 50', s),
      licences: await q('SELECT id,name,licence_expiry FROM drivers WHERE deleted_at IS NULL AND licence_expiry IS NOT NULL AND licence_expiry <= :s ORDER BY licence_expiry LIMIT 50', s),
    };
  },
  async kycList(qs) {
    const p = paged(qs); const w = ['t.deleted_at IS NULL', "t.onboarding_status<>'Draft'"]; const r = {};
    if (qs.kyc) { w.push('t.kyc_status=:k'); r.k = qs.kyc; } if (qs.q) { w.push(L(['t.name', 't.code'])); r.s = like(qs.q); }
    const total = await cnt(`SELECT COUNT(*) AS n FROM transporters t WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT t.id,t.code,t.name,t.kyc_status,t.status,(SELECT COUNT(*) FROM partner_documents d WHERE d.owner_type='transporter' AND d.owner_id=t.id AND d.deleted_at IS NULL) AS docs FROM transporters t WHERE ${w.join(' AND ')} ORDER BY t.id DESC LIMIT ${p.size} OFFSET ${p.off}`, r);
    return { rows, total, page: p.page, pages: pages(total, p.size), counts: await q("SELECT kyc_status AS status, COUNT(*) AS n FROM transporters WHERE deleted_at IS NULL AND onboarding_status<>'Draft' GROUP BY kyc_status") };
  },

  // ───────────── Fleet overview
  async fleet(qs) {
    const tid = num(qs.transporter_id); const tw = tid ? ' AND transporter_id=:tid' : ''; const r = { tid };
    const v = await one(`SELECT COUNT(*) AS total, SUM(CASE WHEN status IN ('Available','On Trip') THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN status='Inactive' THEN 1 ELSE 0 END) AS inactive, SUM(CASE WHEN status='Maintenance' THEN 1 ELSE 0 END) AS maintenance, SUM(CASE WHEN verification_status='Pending' THEN 1 ELSE 0 END) AS pending FROM vehicles WHERE deleted_at IS NULL${tw}`, r);
    const d = await one(`SELECT COUNT(*) AS total, SUM(CASE WHEN status='Available' THEN 1 ELSE 0 END) AS available FROM drivers WHERE deleted_at IS NULL${tw}`, r);
    return {
      kpis: { transporters: await cnt("SELECT COUNT(*) AS n FROM transporters WHERE deleted_at IS NULL AND onboarding_status<>'Draft'"), vehicles: v.total, active: v.active || 0, inactive: v.inactive || 0, maintenance: v.maintenance || 0, pendingVerification: v.pending || 0, drivers: d.total, availableDrivers: d.available || 0 },
      byType: await q(`SELECT COALESCE(type,'Unspecified') AS label, COUNT(*) AS value FROM vehicles WHERE deleted_at IS NULL${tw} GROUP BY type ORDER BY value DESC`, r),
      byStatus: await q(`SELECT status AS label, COUNT(*) AS value FROM vehicles WHERE deleted_at IS NULL${tw} GROUP BY status`, r),
      byTransporter: await q(`SELECT t.name AS label, COUNT(v.id) AS value FROM transporters t LEFT JOIN vehicles v ON v.transporter_id=t.id AND v.deleted_at IS NULL WHERE t.deleted_at IS NULL AND t.onboarding_status<>'Draft'${tid ? ' AND t.id=:tid' : ''} GROUP BY t.id, t.name ORDER BY value DESC LIMIT 10`, r),
    };
  },

  // ───────────── Vehicles
  VCOLS: ['plate', 'type', 'category', 'manufacturer', 'model', 'fuel_type', 'capacity', 'dimensions', 'engine_no', 'chassis_no', 'insurance_no', 'insurance_expiry', 'fitness_cert', 'fitness_expiry', 'permit_details', 'pollution_cert', 'pollution_expiry', 'location'],
  async vehicles(qs) {
    const w = ['v.deleted_at IS NULL']; const r = {};
    if (qs.q) { w.push(L(['v.plate', 'v.code', 'v.manufacturer', 'v.model'])); r.s = like(qs.q); }
    for (const c of ['status', 'type', 'transporter_id', 'verification_status']) if (qs[c]) { w.push(`v.${c}=:${c}`); r[c] = qs[c]; }
    if (qs.expiring) { w.push('v.insurance_expiry <= :ex'); r.ex = inDays(30); }
    const p = paged(qs); const total = await cnt(`SELECT COUNT(*) AS n FROM vehicles v WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT v.*, t.name AS transporter_name, t.code AS transporter_code, (SELECT d.name FROM drivers d WHERE d.vehicle_id=v.id AND d.deleted_at IS NULL LIMIT 1) AS driver_name FROM vehicles v LEFT JOIN transporters t ON t.id=v.transporter_id WHERE ${w.join(' AND ')} ORDER BY v.id DESC LIMIT ${p.size} OFFSET ${p.off}`, r);
    return { rows, total, page: p.page, pages: pages(total, p.size), kpis: (await S.fleet({})).kpis };
  },
  async vehicle(id) {
    const v = await one('SELECT v.*, t.name AS transporter_name, t.code AS transporter_code FROM vehicles v LEFT JOIN transporters t ON t.id=v.transporter_id WHERE v.id=:id AND v.deleted_at IS NULL', { id }); if (!v) bad('Vehicle not found.', 404);
    v.documents = await S.documents('vehicle', id); v.driver = await one('SELECT id,code,name,phone FROM drivers WHERE vehicle_id=:id AND deleted_at IS NULL', { id });
    v.history = await q('SELECT a.*, d.name AS driver_name FROM driver_vehicle_assignments a JOIN drivers d ON d.id=a.driver_id WHERE a.vehicle_id=:id ORDER BY a.id DESC LIMIT 20', { id }); return v;
  },
  async saveVehicle(b, user, id) {
    const e = {}; const plate = nz(b.plate) && String(b.plate).toUpperCase().replace(/\s+/g, ' ').trim();
    if (!plate) e.plate = 'Registration number is required.';
    if (!num(b.transporter_id)) e.transporter_id = 'Select a transporter.';
    if (!nz(b.type)) e.type = 'Vehicle type is required.';
    if (nz(b.year) && !(num(b.year) >= 1980 && num(b.year) <= new Date().getFullYear() + 1)) e.year = 'Enter a valid manufacturing year.';
    if (b.status && !S.VEH_STATUS.includes(b.status)) e.status = 'Invalid status.';
    for (const k of ['insurance_expiry', 'fitness_expiry', 'pollution_expiry']) if (nz(b[k]) && !dateOk(b[k])) e[k] = 'Enter a valid date.';
    if (Object.keys(e).length) throw invalid(e);
    const tr = await one('SELECT id,status,onboarding_status FROM transporters WHERE id=:id AND deleted_at IS NULL', { id: num(b.transporter_id) }); if (!tr) bad('Selected transporter does not exist.', 404);
    if (!id && (tr.status === 'Suspended' || tr.onboarding_status === 'Draft')) bad('Vehicles cannot be added to a suspended or unregistered transporter.', 409);
    if (await one('SELECT id FROM vehicles WHERE plate=:p AND id<>:i', { p: plate, i: id || 0 })) bad(`A vehicle with registration number ${plate} already exists.`, 409);
    const row = {}; for (const c of S.VCOLS) row[c] = nz(b[c]); row.plate = plate; row.transporter_id = tr.id; row.year = nz(b.year) ? num(b.year) : null; row.status = b.status || 'Available'; row.updated_at = ts();
    if (id) {
      const cur = await one('SELECT * FROM vehicles WHERE id=:id AND deleted_at IS NULL', { id }); if (!cur) bad('Vehicle not found.', 404);
      if (Number(cur.transporter_id) !== tr.id && await one('SELECT id FROM drivers WHERE vehicle_id=:id AND deleted_at IS NULL', { id })) bad('Release the assigned driver before moving this vehicle to another transporter.', 409);
      if (['Maintenance', 'Inactive'].includes(row.status) && await one("SELECT id FROM drivers WHERE vehicle_id=:id AND status='On Trip' AND deleted_at IS NULL", { id })) bad('The vehicle is on a trip and cannot be taken out of service.', 409);
      await update('vehicles', id, row); await audit(user, 'vehicle', id, 'updated', plate);
    } else {
      Object.assign(row, { code: 'TMP' + crypto.randomBytes(4).toString('hex'), created_at: ts(), verification_status: 'Pending' });
      id = await insert('vehicles', row); await update('vehicles', id, { code: 'VEH-' + (30000 + id) }); await audit(user, 'vehicle', id, 'created', plate);
    }
    return S.vehicle(id);
  },
  async vehicleVerify(id, status, user) { if (!['Verified', 'Pending', 'Rejected'].includes(status)) bad('Invalid verification status.'); await S.vehicle(id); await update('vehicles', id, { verification_status: status, updated_at: ts() }); await audit(user, 'vehicle', id, 'verification_' + status.toLowerCase()); return S.vehicle(id); },
  async deleteVehicle(id, user) {
    const v = await S.vehicle(id);
    if (v.driver) bad(`Vehicle ${v.plate} is assigned to ${v.driver.name}. Release the driver first.`, 409);
    if (await cnt("SELECT COUNT(*) AS n FROM dispatches WHERE vehicle_id=:id AND status NOT IN ('Completed','Delivered','Cancelled')", { id })) bad('Vehicle has an active dispatch and cannot be deleted.', 409);
    await update('vehicles', id, { deleted_at: ts() }); await audit(user, 'vehicle', id, 'deleted', v.plate); return { id };
  },

  // ───────────── Drivers
  async drivers(qs) {
    const w = ['d.deleted_at IS NULL']; const r = {};
    if (qs.q) { w.push(L(['d.name', 'd.code', 'd.phone', 'd.licence'])); r.s = like(qs.q); }
    for (const c of ['status', 'transporter_id']) if (qs[c]) { w.push(`d.${c}=:${c}`); r[c] = qs[c]; }
    if (qs.unassigned) w.push('d.vehicle_id IS NULL');
    if (qs.expiring) { w.push('d.licence_expiry <= :ex'); r.ex = inDays(30); }
    const p = paged(qs); const total = await cnt(`SELECT COUNT(*) AS n FROM drivers d WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT d.*, t.name AS transporter_name, v.plate AS vehicle_plate FROM drivers d LEFT JOIN transporters t ON t.id=d.transporter_id LEFT JOIN vehicles v ON v.id=d.vehicle_id WHERE ${w.join(' AND ')} ORDER BY d.id DESC LIMIT ${p.size} OFFSET ${p.off}`, r);
    return { rows, total, page: p.page, pages: pages(total, p.size), kpis: (await S.fleet({})).kpis };
  },
  async driver(id) {
    const d = await one('SELECT d.*, t.name AS transporter_name, v.plate AS vehicle_plate FROM drivers d LEFT JOIN transporters t ON t.id=d.transporter_id LEFT JOIN vehicles v ON v.id=d.vehicle_id WHERE d.id=:id AND d.deleted_at IS NULL', { id }); if (!d) bad('Driver not found.', 404);
    d.documents = await S.documents('driver', id); d.history = await q('SELECT a.*, v.plate FROM driver_vehicle_assignments a JOIN vehicles v ON v.id=a.vehicle_id WHERE a.driver_id=:id ORDER BY a.id DESC LIMIT 20', { id }); return d;
  },
  async saveDriver(b, user, id) {
    const e = {};
    if (!nz(b.name)) e.name = 'Full name is required.'; if (!num(b.transporter_id)) e.transporter_id = 'Select a transporter.';
    if (b.password && String(b.password).length < 8) e.password = 'The password must be at least 8 characters.';
    if (b.password && (String(b.phone || '').replace(/\D/g, '').length < 8 || String(b.phone || '').replace(/\D/g, '').length > 15)) e.phone = 'Enter a mobile number with 8 to 15 digits for Driver app access.';
    if (!/^\+?[0-9 ()-]{7,20}$/.test(b.phone || '')) e.phone = 'Enter a valid mobile number.';
    if (!nz(b.licence)) e.licence = 'Driving licence number is required.';
    if (nz(b.email) && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(b.email)) e.email = 'Enter a valid email address.';
    if (!dateOk(b.licence_expiry)) e.licence_expiry = 'Licence expiry date is required.';
    if (nz(b.dob) && (!dateOk(b.dob) || new Date(b.dob) > new Date(Date.now() - 18 * 365.25 * 864e5))) e.dob = 'Driver must be at least 18 years old.';
    if (b.status && !S.DRV_STATUS.includes(b.status)) e.status = 'Invalid status.';
    if (Object.keys(e).length) throw invalid(e);
    const tr = await one('SELECT id,status,onboarding_status FROM transporters WHERE id=:id AND deleted_at IS NULL', { id: num(b.transporter_id) }); if (!tr) bad('Selected transporter does not exist.', 404);
    if (!id && (tr.status === 'Suspended' || tr.onboarding_status === 'Draft')) bad('Drivers cannot be added to a suspended or unregistered transporter.', 409);
    if (await one('SELECT id FROM drivers WHERE licence=:l AND id<>:i AND deleted_at IS NULL', { l: b.licence, i: id || 0 })) bad('This driving licence number is already registered.', 409);
    if (await one('SELECT id FROM drivers WHERE phone=:l AND id<>:i AND deleted_at IS NULL', { l: b.phone, i: id || 0 })) bad('This mobile number is already registered to another driver.', 409);
    const row = { name: nz(b.name), transporter_id: tr.id, phone: nz(b.phone), email: nz(b.email), dob: nz(b.dob), address: nz(b.address), licence: nz(b.licence), licence_type: nz(b.licence_type), licence_expiry: nz(b.licence_expiry), experience: num(b.experience), emergency_contact: nz(b.emergency_contact), status: b.status || 'Available', updated_at: ts() };
    const vid = num(b.vehicle_id);
    await tx(async (t) => {
      if (id) { const cur = await one('SELECT * FROM drivers WHERE id=:id AND deleted_at IS NULL', { id }, t); if (!cur) bad('Driver not found.', 404); if (Number(cur.transporter_id) !== tr.id && cur.vehicle_id) bad('Release the vehicle before moving this driver to another transporter.', 409); await update('drivers', id, row, t); await audit(user, 'driver', id, 'updated', row.name, t); }
      else { Object.assign(row, { code: 'TMP' + crypto.randomBytes(4).toString('hex'), created_at: ts(), verification_status: 'Pending' }); id = await insert('drivers', row, t); await update('drivers', id, { code: 'DRV-' + (30000 + id) }, t); await audit(user, 'driver', id, 'created', row.name, t); }
      if (b.password) {
        const phone = (String(row.phone).startsWith('+') ? '+' : '') + String(row.phone).replace(/\D/g, '');
        const linked = await one('SELECT user_id FROM drivers WHERE id=:id', { id }, t);
        let account = linked.user_id ? await User.findByPk(linked.user_id, { transaction: t }) : await User.findOne({ where: { phone }, transaction: t });
        if (account && account.account_type !== 'driver' && account.role !== 'driver') bad('This phone number is already used by a non-driver app account.', 409);
        if (account) {
          const other = await one('SELECT id FROM drivers WHERE user_id=:u AND id<>:id AND deleted_at IS NULL', { u: account.id, id }, t);
          if (other) bad('This app account is already linked to another driver.', 409);
          await account.update({ password: String(b.password) }, { transaction: t });
        } else {
          const digits = phone.replace(/\D/g, '');
          account = await User.create({ name: row.name, phone, email: `${digits}@phone.ashia.local`, password: String(b.password), role: 'driver', account_type: 'driver', is_active: true, partner_status: 'pending' }, { transaction: t });
        }
        await update('drivers', id, { user_id: account.id, updated_at: ts() }, t);
      }
    });
    const cur = await one('SELECT vehicle_id FROM drivers WHERE id=:id', { id });
    if (vid && vid !== Number(cur.vehicle_id)) await S.assign(id, vid, user); else if (!vid && b.vehicle_id !== undefined && cur.vehicle_id) await S.release(id, user);
    return S.driver(id);
  },
  async assign(driverId, vehicleId, user) {
    await tx(async (t) => {
      const d = await one('SELECT * FROM drivers WHERE id=:id AND deleted_at IS NULL', { id: driverId }, t); if (!d) bad('Driver not found.', 404);
      const v = await one('SELECT * FROM vehicles WHERE id=:id AND deleted_at IS NULL', { id: vehicleId }, t); if (!v) bad('Vehicle not found.', 404);
      if (Number(v.transporter_id) !== Number(d.transporter_id)) bad('The driver and the vehicle belong to different transporters.', 409);
      if (['Maintenance', 'Inactive'].includes(v.status)) bad(`Vehicle ${v.plate} is ${v.status} and cannot be assigned.`, 409);
      if (['Inactive', 'Suspended'].includes(d.status)) bad(`Driver ${d.name} is ${d.status} and cannot be assigned.`, 409);
      const other = await one('SELECT id,name FROM drivers WHERE vehicle_id=:v AND id<>:d AND deleted_at IS NULL', { v: vehicleId, d: driverId }, t); if (other) bad(`Vehicle ${v.plate} is already assigned to ${other.name}.`, 409);
      if (Number(d.vehicle_id) === Number(vehicleId)) return;
      if (d.vehicle_id) await run('UPDATE driver_vehicle_assignments SET released_at=:n, updated_at=:n WHERE driver_id=:d AND released_at IS NULL', { n: ts(), d: driverId }, t);
      await update('drivers', driverId, { vehicle_id: vehicleId, updated_at: ts() }, t);
      await insert('driver_vehicle_assignments', { driver_id: driverId, vehicle_id: vehicleId, assigned_at: ts(), assigned_by: user ? user.id : null, created_at: ts(), updated_at: ts() }, t);
      await audit(user, 'driver', driverId, d.vehicle_id ? 'reassigned' : 'assigned', `${d.name} → ${v.plate}`, t);
    });
    return S.driver(driverId);
  },
  async release(driverId, user) {
    const d = await one('SELECT * FROM drivers WHERE id=:id AND deleted_at IS NULL', { id: driverId }); if (!d) bad('Driver not found.', 404); if (!d.vehicle_id) bad('Driver has no vehicle assigned.', 409);
    if (d.status === 'On Trip') bad('Driver is on a trip. Complete the trip before releasing the vehicle.', 409);
    await update('drivers', driverId, { vehicle_id: null, updated_at: ts() }); await run('UPDATE driver_vehicle_assignments SET released_at=:n, updated_at=:n WHERE driver_id=:d AND released_at IS NULL', { n: ts(), d: driverId }); await audit(user, 'driver', driverId, 'released', d.name); return S.driver(driverId);
  },
  async setDriverStatus(id, status, user) { if (!S.DRV_STATUS.includes(status)) bad('Invalid status.'); const d = await S.driver(id); if (['Inactive', 'Suspended'].includes(status) && d.vehicle_id) await S.release(id, user); await update('drivers', id, { status, updated_at: ts() }); await audit(user, 'driver', id, 'status_' + status.toLowerCase().replace(/ /g, '_')); return S.driver(id); },
  async driverVerify(id, status, user) { if (!['Verified', 'Pending', 'Rejected'].includes(status)) bad('Invalid verification status.'); await S.driver(id); await update('drivers', id, { verification_status: status, updated_at: ts() }); await audit(user, 'driver', id, 'verification_' + status.toLowerCase()); return S.driver(id); },
  async deleteDriver(id, user) { const d = await S.driver(id); if (d.vehicle_id) bad(`Driver ${d.name} is assigned to ${d.vehicle_plate}. Release the vehicle first.`, 409); if (await cnt("SELECT COUNT(*) AS n FROM dispatches WHERE driver_id=:id AND status NOT IN ('Completed','Delivered','Cancelled')", { id })) bad('Driver has an active dispatch.', 409); await update('drivers', id, { deleted_at: ts() }); await audit(user, 'driver', id, 'deleted', d.name); return { id }; },

  // ───────────── Contracts & commission
  async contracts(qs) {
    await S.expiryScan(); const w = ['c.deleted_at IS NULL']; const r = {};
    if (qs.status) { w.push('c.status=:st'); r.st = qs.status; } if (qs.transporter_id) { w.push('c.transporter_id=:t'); r.t = qs.transporter_id; }
    if (qs.q) { w.push(L(['c.number', 't.name'])); r.s = like(qs.q); }
    const p = paged(qs); const total = await cnt(`SELECT COUNT(*) AS n FROM transporter_contracts c JOIN transporters t ON t.id=c.transporter_id WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT c.*, t.name AS transporter_name, (SELECT COUNT(*) FROM partner_documents d WHERE d.owner_type='contract' AND d.owner_id=c.id AND d.deleted_at IS NULL) AS documents FROM transporter_contracts c JOIN transporters t ON t.id=c.transporter_id WHERE ${w.join(' AND ')} ORDER BY c.id DESC LIMIT ${p.size} OFFSET ${p.off}`, r);
    const k = await one("SELECT SUM(CASE WHEN status='Active' THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN status='Active' AND end_date<=:s THEN 1 ELSE 0 END) AS expiring, AVG(CASE WHEN status='Active' AND commission_type='Percentage' THEN commission_pct END) AS avgpct FROM transporter_contracts WHERE deleted_at IS NULL", { s: inDays(60) });
    return { rows, total, page: p.page, pages: pages(total, p.size), kpis: { active: k.active || 0, expiring: k.expiring || 0, avgCommission: k.avgpct === null ? null : Math.round(k.avgpct * 100) / 100 } };
  },
  async contract(id) {
    const c = await one('SELECT c.*, t.name AS transporter_name, t.kyc_status FROM transporter_contracts c JOIN transporters t ON t.id=c.transporter_id WHERE c.id=:id AND c.deleted_at IS NULL', { id }); if (!c) bad('Contract not found.', 404);
    c.documents = await S.documents('contract', id); c.history = await q('SELECT id,number,status,start_date,end_date FROM transporter_contracts WHERE deleted_at IS NULL AND (parent_id=:id OR id=:p) ORDER BY id', { id, p: c.parent_id || 0 }); return c;
  },
  async saveContract(b, user, id, parentId) {
    const e = {}; if (!num(b.transporter_id)) e.transporter_id = 'Select a transporter.';
    for (const k of ['start_date', 'end_date']) if (!dateOk(b[k])) e[k] = 'Enter a valid date.';
    if (!e.end_date && !e.start_date && b.end_date <= b.start_date) e.end_date = 'End date must be after the start date.';
    const type = b.commission_type || 'Percentage'; if (!['Percentage', 'Fixed'].includes(type)) e.commission_type = 'Commission type must be Percentage or Fixed.';
    if (type === 'Percentage' && !(num(b.commission_pct, -1) > 0 && num(b.commission_pct) <= 100)) e.commission_pct = 'Enter a percentage between 0 and 100.';
    if (type === 'Fixed' && !(num(b.fixed_amount, -1) > 0)) e.fixed_amount = 'Enter a fixed amount greater than 0.';
    if (Object.keys(e).length) throw invalid(e);
    const tr = await one('SELECT id FROM transporters WHERE id=:id AND deleted_at IS NULL', { id: num(b.transporter_id) }); if (!tr) bad('Transporter not found.', 404);
    const row = { transporter_id: tr.id, start_date: b.start_date, end_date: b.end_date, contract_type: nz(b.contract_type) || 'Standard', service_categories: nz(b.service_categories), operational_terms: nz(b.operational_terms), payment_terms: nz(b.payment_terms), commission_type: type, commission_pct: type === 'Fixed' ? 0 : num(b.commission_pct), fixed_amount: type === 'Fixed' ? num(b.fixed_amount) : 0, updated_at: ts() };
    if (id) { const c = await S.contract(id); if (['Terminated', 'Expired', 'Renewed'].includes(c.status)) bad(`A ${c.status} contract cannot be edited.`, 409); await update('transporter_contracts', id, row); await audit(user, 'transporter', tr.id, 'contract_updated', c.number); }
    else { Object.assign(row, { number: 'TMP' + crypto.randomBytes(5).toString('hex'), status: 'Draft', parent_id: parentId || null, created_at: ts() }); id = await insert('transporter_contracts', row); await update('transporter_contracts', id, { number: 'CTR-' + (10000 + id) }); await audit(user, 'transporter', tr.id, 'contract_created', 'CTR-' + (10000 + id)); }
    return S.contract(id);
  },
  async activateContract(id, user) {
    const c = await S.contract(id); if (c.status !== 'Draft') bad(`Only draft contracts can be activated (this one is ${c.status}).`, 409);
    if (c.kyc_status !== 'Approved') bad('The transporter KYC must be Approved before a contract can be activated.', 409);
    if (!c.documents.length) bad('Upload the signed agreement before activating the contract.', 409);
    if (c.end_date < today()) bad('The contract end date has already passed.', 409);
    await tx(async (t) => {
      await run("UPDATE transporter_contracts SET status='Terminated', end_reason=:r, updated_at=:ts WHERE transporter_id=:tid AND status='Active' AND id<>:id AND deleted_at IS NULL", { r: 'Superseded by ' + c.number, ts: ts(), tid: c.transporter_id, id }, t);
      await update('transporter_contracts', id, { status: 'Active', updated_at: ts() }, t);
      await insert('commission_configs', { transporter_id: c.transporter_id, contract_id: id, commission_type: c.commission_type, commission_pct: c.commission_pct, fixed_amount: c.fixed_amount, effective_from: today(), created_by: user.id, created_at: ts(), updated_at: ts() }, t);
      await audit(user, 'transporter', c.transporter_id, 'contract_activated', c.number, t);
    });
    return S.contract(id);
  },
  async terminateContract(id, reason, user) { const c = await S.contract(id); if (c.status !== 'Active') bad('Only active contracts can be terminated.', 409); if (!nz(reason)) bad('A termination reason is required.'); await update('transporter_contracts', id, { status: 'Terminated', end_reason: reason, updated_at: ts() }); await audit(user, 'transporter', c.transporter_id, 'contract_terminated', `${c.number}: ${reason}`); return S.contract(id); },
  async renewContract(id, b, user) {
    const c = await S.contract(id); if (!['Active', 'Expired'].includes(c.status)) bad('Only active or expired contracts can be renewed.', 409);
    if (!b.end_date) bad('Provide the new end date.');
    const start = b.start_date || new Date(new Date(c.end_date).getTime() + 864e5).toISOString().slice(0, 10);
    const n = await S.saveContract({ ...c, ...b, start_date: start, transporter_id: c.transporter_id }, user, null, id);
    await update('transporter_contracts', id, { status: 'Renewed', end_reason: 'Renewed as ' + n.number, updated_at: ts() }); await audit(user, 'transporter', c.transporter_id, 'contract_renewed', `${c.number} → ${n.number}`); return n;
  },
  async deleteContract(id, user) { const c = await S.contract(id); if (c.status === 'Active') bad('Terminate an active contract instead of deleting it.', 409); if (await cnt('SELECT COUNT(*) AS n FROM commission_transactions WHERE contract_id=:id', { id })) bad('This contract has commission transactions and is kept for history.', 409); await update('transporter_contracts', id, { deleted_at: ts() }); await audit(user, 'transporter', c.transporter_id, 'contract_deleted', c.number); return { id }; },

  async commissions(qs) {
    const w = ['1=1']; const r = {}; if (qs.status) { w.push('c.status=:s'); r.s = qs.status; } if (qs.transporter_id) { w.push('c.transporter_id=:t'); r.t = qs.transporter_id; }
    const p = paged(qs); const total = await cnt(`SELECT COUNT(*) AS n FROM commission_transactions c WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT c.*, t.name AS transporter_name, s.number AS shipment_number FROM commission_transactions c JOIN transporters t ON t.id=c.transporter_id LEFT JOIN shipments s ON s.id=c.shipment_id WHERE ${w.join(' AND ')} ORDER BY c.id DESC LIMIT ${p.size} OFFSET ${p.off}`, r);
    return { rows, total, page: p.page, pages: pages(total, p.size), summary: await q('SELECT status, COUNT(*) AS n, COALESCE(SUM(commission_amount),0) AS amount FROM commission_transactions GROUP BY status'), configs: await q('SELECT g.*, t.name AS transporter_name FROM commission_configs g JOIN transporters t ON t.id=g.transporter_id ORDER BY g.id DESC LIMIT 30') };
  },
  /** Creates commission rows for delivered shipments (dispatched via a transporter) that have none, using the contract in force on the delivery date. */
  async calculateCommissions(transporterId, user) {
    const w = transporterId ? 'AND dp.transporter_id=:t' : '';
    const ships = await q(`SELECT s.id AS shipment_id, s.number, s.value, s.delivered_at, dp.transporter_id FROM shipments s JOIN dispatches dp ON dp.shipment_id=s.id WHERE s.status='Delivered' AND s.deleted_at IS NULL AND dp.transporter_id IS NOT NULL ${w} AND NOT EXISTS (SELECT 1 FROM commission_transactions c WHERE c.shipment_id=s.id)`, { t: num(transporterId) });
    let created = 0; const skipped = [];
    for (const s of ships) {
      const day = s.delivered_at ? new Date(s.delivered_at).toISOString().slice(0, 10) : today();
      const c = await one("SELECT * FROM transporter_contracts WHERE transporter_id=:t AND deleted_at IS NULL AND status IN ('Active','Expired','Renewed') AND start_date<=:d AND end_date>=:d ORDER BY id DESC", { t: s.transporter_id, d: day });
      if (!c) { skipped.push(s.number); continue; }
      const amount = c.commission_type === 'Fixed' ? num(c.fixed_amount) : Math.round(num(s.value) * num(c.commission_pct)) / 100;
      const id = await insert('commission_transactions', { number: 'TMP' + crypto.randomBytes(5).toString('hex'), transporter_id: s.transporter_id, contract_id: c.id, shipment_id: s.shipment_id, base_amount: num(s.value), commission_amount: amount, basis: c.commission_type === 'Fixed' ? 'Fixed amount per shipment' : `${num(c.commission_pct)}% of shipment value`, status: 'Pending', created_at: ts(), updated_at: ts() });
      await update('commission_transactions', id, { number: 'COM-' + (50000 + id) }); created++;
    }
    await audit(user, 'commission', null, 'calculated', `${created} created, ${skipped.length} without a covering contract`); return { created, skippedNoContract: skipped };
  },
  async commissionStatus(id, to, user) {
    const c = await one('SELECT * FROM commission_transactions WHERE id=:id', { id }); if (!c) bad('Commission not found.', 404);
    const ok = { Pending: ['Approved'], Approved: ['Paid'] }; if (!(ok[c.status] || []).includes(to)) bad(`A ${c.status} commission cannot be moved to ${to}.`, 409);
    await update('commission_transactions', id, { status: to, paid_on: to === 'Paid' ? today() : null, updated_at: ts() }); await audit(user, 'commission', id, 'commission_' + to.toLowerCase(), c.number); return one('SELECT * FROM commission_transactions WHERE id=:id', { id });
  },

  // ───────────── Performance & ratings (derived from dispatches / shipments / complaints / bids / ratings)
  async performance(id, qs) {
    const r = { t: num(id), f: qs.from || '1900-01-01', to: (qs.to || '2999-12-31') + ' 23:59:59' };
    const ships = await q('SELECT s.status, s.eta, s.created_at, s.delivered_at FROM dispatches dp JOIN shipments s ON s.id=dp.shipment_id WHERE dp.transporter_id=:t AND s.deleted_at IS NULL AND s.created_at BETWEEN :f AND :to', r);
    let completed = 0; let cancelled = 0; let ontime = 0; let delayed = 0; let days = 0; let dn = 0; const months = {};
    for (const s of ships) {
      const m = new Date(s.created_at).toISOString().slice(0, 7); months[m] = months[m] || { month: m, orders: 0, completed: 0 }; months[m].orders++;
      if (s.status === 'Cancelled') cancelled++;
      if (s.status === 'Delivered') {
        completed++; months[m].completed++;
        if (s.delivered_at) { days += (new Date(s.delivered_at) - new Date(s.created_at)) / 864e5; dn++; if (s.eta) { if (new Date(s.delivered_at).toISOString().slice(0, 10) <= String(s.eta).slice(0, 10)) ontime++; else delayed++; } }
      }
    }
    const complaints = await cnt('SELECT COUNT(*) AS n FROM complaints c JOIN dispatches dp ON dp.shipment_id=c.shipment_id WHERE dp.transporter_id=:t AND c.deleted_at IS NULL AND c.created_at BETWEEN :f AND :to', r);
    const bids = await one("SELECT COUNT(*) AS n, SUM(CASE WHEN status IN ('Accepted','Awarded','Won') THEN 1 ELSE 0 END) AS won FROM marketplace_bids WHERE transporter_id=:t", r);
    const rt = await one('SELECT COUNT(*) AS n, AVG(rating) AS avg FROM transporter_ratings WHERE transporter_id=:t AND created_at BETWEEN :f AND :to', r);
    const done = ontime + delayed; const r1 = (x) => Math.round(x * 10) / 10;
    return { orders: ships.length, completed, cancelled, delayed, onTimePct: done ? r1((ontime / done) * 100) : null, avgDeliveryDays: dn ? r1(days / dn) : null, acceptanceRate: bids.n ? r1(((bids.won || 0) / bids.n) * 100) : null, complaints, ratingCount: rt.n, avgRating: rt.avg === null ? null : r1(Number(rt.avg)), trend: Object.values(months).sort((a, b) => a.month.localeCompare(b.month)), distribution: await q('SELECT rating AS label, COUNT(*) AS value FROM transporter_ratings WHERE transporter_id=:t GROUP BY rating ORDER BY rating', r) };
  },
  async leaderboard(qs) {
    const list = await q("SELECT id, code, name, status, kyc_status FROM transporters WHERE deleted_at IS NULL AND onboarding_status='Approved' ORDER BY name LIMIT 200"); const out = [];
    for (const t of list) out.push({ ...t, ...(await S.performance(t.id, qs)) });
    return out.sort((a, b) => (b.avgRating || 0) - (a.avgRating || 0));
  },
  async rate(id, b, user) {
    await S.get(id); const rating = num(b.rating); if (!Number.isInteger(rating) || rating < 1 || rating > 5) bad('Rating must be a whole number between 1 and 5.');
    const sid = num(b.shipment_id);
    if (sid) { if (!(await one('SELECT id FROM dispatches WHERE shipment_id=:s AND transporter_id=:t', { s: sid, t: id }))) bad('That shipment was not handled by this transporter.', 409); if (await one('SELECT id FROM transporter_ratings WHERE shipment_id=:s AND transporter_id=:t', { s: sid, t: id })) bad('This shipment has already been rated.', 409); }
    const rid = await insert('transporter_ratings', { transporter_id: id, shipment_id: sid || null, rating, review: nz(b.review) && String(b.review).slice(0, 500), rated_by: user.id, created_at: ts(), updated_at: ts() });
    const avg = (await one('SELECT AVG(rating) AS avg FROM transporter_ratings WHERE transporter_id=:t', { t: id })).avg; await update('transporters', id, { rating: Math.round(Number(avg) * 10) / 10 }); await audit(user, 'transporter', id, 'rated', `${rating}/5`);
    return one('SELECT * FROM transporter_ratings WHERE id=:id', { id: rid });
  },
  ratings(id) { return q('SELECT r.*, u.name AS rater FROM transporter_ratings r LEFT JOIN users u ON u.id=r.rated_by WHERE r.transporter_id=:t ORDER BY r.id DESC LIMIT 100', { t: id }); },
  shipmentsOf(id) { return q('SELECT s.id, s.number, s.status FROM dispatches dp JOIN shipments s ON s.id=dp.shipment_id WHERE dp.transporter_id=:t AND s.deleted_at IS NULL ORDER BY s.id DESC LIMIT 100', { t: id }); },
};
module.exports = S;
