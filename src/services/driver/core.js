'use strict';
/** Driver Administration core: compliance/eligibility, directory, profile, applications, employment, licences, documents. */
const K = require('./kit');
const { q, one, run, insert, update, tx, nz, num, ts, today, ymd, dateOk, bad, invalid, audit, notifyDriver, driverEvent, mailTo, like } = K;

const CATEGORIES = ['A', 'A1', 'B', 'BE', 'C', 'C1', 'CE', 'C1E', 'D', 'D1', 'DE', 'Heavy Goods (HGV)', 'Light Goods (LGV)'];
const HEAVY = /^(C|CE|C1E|D|DE|E|HGV|HMV|HEAVY)/i;
const EMPLOYMENT_TYPES = ['Full-time', 'Part-time', 'Contract', 'Independent', 'Company-employed'];
const EMP_STATUSES = ['Active', 'On Probation', 'Suspended', 'Terminated', 'Resigned'];
const DRIVER_STATUSES = ['Application Pending', 'Under Review', 'Active', 'Available', 'Assigned', 'On Trip', 'On Leave', 'Off Duty', 'Unavailable', 'Suspended', 'Inactive', 'Rejected'];
const APP_STATUSES = ['Submitted', 'Pending', 'Under Review', 'Additional Information Required', 'Approved', 'Rejected', 'Withdrawn'];
const LIC_STATUSES = ['Not Submitted', 'Pending', 'Under Review', 'Verified', 'Rejected', 'Expired', 'Renewal Required'];
const DOC_CATALOG = {
  Identity: ['Identity Proof', 'Address Proof', 'Passport', 'Tax Identification'],
  Driving: ['Driving Licence', 'International Driving Permit', 'Vehicle Category Authorization'],
  Medical: ['Medical Fitness Certificate', 'Medical Examination Record', 'Other Fitness Certificate'],
  Professional: ['Defensive Driving Certificate', 'Dangerous Goods Training Certificate', 'First Aid Certificate', 'Safety Training Certificate', 'Specialized Vehicle Training Certificate'],
  Employment: ['Employment Agreement', 'Joining Document', 'Background Verification Record'],
};
const DOC_STATUSES = ['Required', 'Pending Upload', 'Uploaded', 'Under Review', 'Verified', 'Rejected', 'Expired', 'Not Applicable'];
const catOf = (type) => Object.keys(DOC_CATALOG).find((c) => DOC_CATALOG[c].includes(type));
const EXPIRING = ['Driving Licence', 'International Driving Permit', 'Medical Fitness Certificate', 'Defensive Driving Certificate', 'Dangerous Goods Training Certificate', 'First Aid Certificate', 'Passport', 'Vehicle Category Authorization'];
const COUNTRIES = ['Cameroon', 'Gabon', 'Chad', 'Central African Republic', 'Republic of the Congo', 'DR Congo', 'Equatorial Guinea', 'Nigeria'];
const BLOCKED_STATUS = ['suspended', 'inactive', 'rejected', 'application pending', 'under review', 'unavailable', 'off duty', 'on leave', 'terminated', 'blocked'];

/** Current driving licence of a driver (the legacy columns on `drivers` are used only until a licence record exists). */
const effLicStatus = (l, s) => { if (!l) return 'Not Submitted'; if (l.status === 'Verified') { if (ymd(l.expiry_date) < today()) return 'Expired'; if (ymd(l.expiry_date) <= K.addDays(s.licence_alert_days)) return 'Renewal Required'; } else if (l.status !== 'Rejected' && ymd(l.expiry_date) < today()) return 'Expired'; return l.status; };
const effDocStatus = (d) => (['Verified', 'Uploaded', 'Under Review'].includes(d.status) && d.expiry_date && ymd(d.expiry_date) < today() ? 'Expired' : d.status);

/** Live eligibility facts for a set of drivers. Everything is derived from licence, document, employment and suspension records. */
async function assess(ids) {
  const out = {}; if (!ids.length) return out; const s = await K.settings(); const list = ids.map(Number);
  const drv = await q(`SELECT * FROM drivers WHERE id IN (${list.join(',')})`);
  const lic = await q(`SELECT * FROM driver_licences WHERE driver_id IN (${list.join(',')}) AND is_current = :t AND deleted_at IS NULL ORDER BY id`, { t: true });
  const docs = await q(`SELECT * FROM driver_document_records WHERE driver_id IN (${list.join(',')}) AND is_current = :t AND deleted_at IS NULL ORDER BY id`, { t: true });
  const emp = await q(`SELECT e.*, t.name transporter_name FROM driver_employment_records e LEFT JOIN transporters t ON t.id = e.transporter_id WHERE e.driver_id IN (${list.join(',')}) AND e.is_current = :t ORDER BY e.id`, { t: true });
  const sus = await q(`SELECT * FROM driver_suspensions WHERE driver_id IN (${list.join(',')}) AND status IN ('Active','Reinstatement Pending') AND deleted_at IS NULL ORDER BY id`);
  const mainIds = [...new Set(drv.map((x) => Number(x.main_driver_id)).filter(Boolean))]; const mains = {}; if (mainIds.length) for (const m of await q(`SELECT id, transporter_id FROM drivers WHERE id IN (${mainIds.join(',')}) AND deleted_at IS NULL`)) mains[m.id] = m;
  for (const d of drv) {
    const reasons = []; const L = lic.filter((x) => x.driver_id === d.id).pop(); const ls = effLicStatus(L, s);
    const legacy = !L && !!d.licence; let licStatus = ls;
    if (legacy) licStatus = d.verification_status === 'Verified' && d.licence_expiry && ymd(d.licence_expiry) >= today() ? 'Verified' : d.licence_expiry && ymd(d.licence_expiry) < today() ? 'Expired' : 'Pending';
    const licOk = licStatus === 'Verified' || licStatus === 'Renewal Required';
    if (!licOk) {
      if (licStatus === 'Not Submitted') reasons.push('No driving licence has been submitted.');
      else {
        const why = []; if (L && !L.front_path) why.push('a front image is required'); if (L && L.expiry_date && ymd(L.expiry_date) < today()) why.push('the licence has expired');
        reasons.push(`Driving licence record is ${licStatus}${why.length ? ': ' + why.join('; ') : ''}.`);
      }
    }
    const D = docs.filter((x) => x.driver_id === d.id).map((x) => ({ ...x, eff: effDocStatus(x) }));
    const expired = D.filter((x) => x.eff === 'Expired'); const rejected = D.filter((x) => x.eff === 'Rejected');
    const missing = s.required_documents.filter((t) => !D.some((x) => x.doc_type === t && (x.eff === 'Verified' || x.eff === 'Not Applicable')));
    let docStatus; if (expired.length) docStatus = 'Expired'; else if (rejected.length) docStatus = 'Rejected'; else if (!D.length && !d.compliance_required) docStatus = 'Not Assessed'; else if (missing.length) docStatus = D.some((x) => ['Uploaded', 'Under Review'].includes(x.eff)) ? 'Under Review' : 'Required'; else docStatus = 'Verified';
    if (expired.length) reasons.push(`Expired document(s): ${expired.map((x) => x.doc_type).join(', ')}.`);
    if (d.compliance_required && missing.length) reasons.push(`Required document(s) not verified: ${missing.join(', ')}.`);
    const E = emp.filter((x) => x.driver_id === d.id).pop(); let employment = E ? E.status : (d.transporter_id ? 'Active' : 'Not Configured');
    if (E && E.status !== 'Active' && E.status !== 'On Probation') reasons.push(`Employment is ${E.status}.`);
    else if (E && E.contract_end && ymd(E.contract_end) < today()) { employment = 'Contract Expired'; reasons.push('Employment contract has ended.'); }
    if (d.compliance_required && !E && !d.transporter_id) reasons.push('Employment details are not completed.');
    if (d.compliance_required && d.driver_type === 'owner_operator' && !d.vehicle_id) reasons.push('An owner-operator needs a vehicle assigned.');
    if (d.driver_type === 'co_driver' && !d.main_driver_id) reasons.push('A co-driver needs a linked main driver.');
    else if (d.driver_type === 'co_driver' && d.transporter_id) { const mm = (mains[d.main_driver_id] || null); if (!mm || mm.transporter_id !== d.transporter_id) reasons.push('The linked main driver must belong to the same transporter.'); }
    const S2 = sus.filter((x) => x.driver_id === d.id).pop(); if (S2) reasons.push(`${S2.action_type === 'Restriction' ? 'Restricted' : 'Suspended'} (${S2.number}).`);
    out[d.id] = { licence_status: licStatus, licence_expiry: L ? ymd(L.expiry_date) : ymd(d.licence_expiry), licence_category: L ? L.category : d.licence_type, licence_legacy: legacy, document_status: docStatus, expired_documents: expired.map((x) => x.doc_type), missing_documents: missing, employment_status: employment, employment: E || null, suspension: S2 || null, reasons, eligible: reasons.length === 0, compliance_required: !!d.compliance_required };
  }
  return out;
}

/** Extra reasons Dispatch & Allocation must apply when allocating a driver (called from Dispatch.driverCheck). */
async function dispatchReasons(t, d, j, win, vehicle) {
  const why = []; const s = await K.settings(); const a = (await assess([d.id]))[d.id]; if (!a) return why;
  for (const r of a.reasons) why.push(r);
  if (a.licence_expiry && win && ymd(a.licence_expiry) < ymd(win.end)) why.push(`Licence expires ${a.licence_expiry}, before the delivery.`);
  if (a.licence_category && vehicle) { const heavy = vehicle.type && /(40|30|28|20|tanker|trailer|flatbed|container|reefer|truck)/i.test(String(vehicle.type)); if (heavy && !HEAVY.test(String(a.licence_category).trim())) why.push(`Licence category ${a.licence_category} does not match vehicle ${vehicle.plate} (${vehicle.type}).`); }
  if (win) {
    const leave = await one("SELECT start_date, end_date FROM driver_leaves WHERE driver_id = :d AND status = 'Approved' AND start_date <= :e AND end_date >= :s", { d: d.id, s: ymd(win.start), e: ymd(win.end) }, t); if (leave) why.push(`Driver is on approved leave (${ymd(leave.start_date)} to ${ymd(leave.end_date)}).`);
    const prev = await q("SELECT a.end_at FROM dispatch_assignments a JOIN dispatch_jobs j ON j.id = a.job_id WHERE a.kind = 'Driver' AND a.ref_id = :d AND a.active = :t AND j.status NOT IN ('Cancelled','Completed') AND j.id <> :j AND a.end_at <= :s ORDER BY a.end_at DESC LIMIT 1", { d: d.id, t: true, j: j.id || 0, s: win.start }, t);
    if (prev[0]) { const gap = (new Date(win.start) - new Date(prev[0].end_at)) / 36e5; if (gap < s.min_rest_hours) why.push(`Rest requirement not met: only ${gap.toFixed(1)}h since the previous assignment (minimum ${s.min_rest_hours}h).`); }
    const day = await q("SELECT a.start_at, a.end_at FROM dispatch_assignments a JOIN dispatch_jobs j ON j.id = a.job_id WHERE a.kind = 'Driver' AND a.ref_id = :d AND a.active = :t AND j.status NOT IN ('Cancelled','Completed') AND j.id <> :j AND a.start_at < :e AND a.end_at > :s", { d: d.id, t: true, j: j.id || 0, s: new Date(new Date(win.start).getTime() - 864e5), e: new Date(new Date(win.end).getTime() + 864e5) }, t);
    const hrs = day.reduce((x, r) => x + (new Date(r.end_at) - new Date(r.start_at)) / 36e5, 0) + (new Date(win.end) - new Date(win.start)) / 36e5; if (day.length && hrs > s.max_daily_hours * Math.max(1, Math.ceil((new Date(win.end) - new Date(win.start)) / 864e5))) why.push(`Working-hour limit exceeded (${hrs.toFixed(1)}h of driving in the surrounding period).`);
  }
  return why;
}

/** Keep the legacy verification flag used by Dispatch in step with the real licence/document/employment state. */
async function sync(driverId, t) {
  const d = await one('SELECT * FROM drivers WHERE id = :id', { id: driverId }, t); if (!d) return null; const a = (await assess([driverId]))[driverId];
  const L = await one('SELECT * FROM driver_licences WHERE driver_id = :d AND is_current = :t AND deleted_at IS NULL ORDER BY id DESC', { d: driverId, t: true }, t);
  const row = {}; if (L) { row.licence = L.licence_no; row.licence_type = L.category; row.licence_expiry = ymd(L.expiry_date); }
  const E = a.employment; if (E) { row.transporter_id = E.transporter_id || null; if (E.status === 'Terminated' || E.status === 'Resigned') row.status = 'Inactive'; }
  if (d.compliance_required) { const blocking = a.reasons.filter((r) => !/Restricted|Suspended/.test(r)); row.verification_status = !blocking.length ? 'Verified' : (a.licence_status === 'Rejected' || a.document_status === 'Rejected' ? 'Rejected' : 'Pending'); }
  if (Object.keys(row).length) await update('drivers', driverId, row, t); return a;
}

const nameOf = (b) => [b.first_name, b.middle_name, b.last_name].map((x) => nz(x)).filter(Boolean).join(' ');
const v = { phone: (x) => /^\+?[0-9 ()-]{7,20}$/.test(x || ''), email: (x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x || '') };

/** Validates personal+licence fields shared by applications and Add Driver. */
function validatePerson(b, req) {
  const e = {};
  if (!nz(b.first_name)) e.first_name = 'First name is required.'; if (!nz(b.last_name)) e.last_name = 'Last name is required.';
  if (!v.phone(b.phone)) e.phone = 'Enter a valid phone number.'; if (nz(b.email) && !v.email(b.email)) e.email = 'Enter a valid email address.';
  if (!dateOk(b.dob)) e.dob = 'Date of birth is required (YYYY-MM-DD).'; else if (new Date(b.dob) > new Date(Date.now() - 18 * 365.25 * 864e5)) e.dob = 'Driver must be at least 18 years old.';
  if (!nz(b.country)) e.country = 'Country is required.'; if (!nz(b.address)) e.address = 'Residential address is required.';
  if (!nz(b.licence_no)) e.licence_no = 'Licence number is required.'; if (!nz(b.licence_category)) e.licence_category = 'Licence category is required.';
  if (nz(b.licence_issue) && !dateOk(b.licence_issue)) e.licence_issue = 'Invalid date.';
  if (!dateOk(b.licence_expiry)) e.licence_expiry = 'Licence expiry date is required.'; else if (nz(b.licence_issue) && dateOk(b.licence_issue) && b.licence_expiry <= b.licence_issue) e.licence_expiry = 'Expiry must be after the issue date.';
  if (num(b.experience_years, 0) < 0 || num(b.experience_years, 0) > 60) e.experience_years = 'Enter 0 to 60 years.';
  if (!nz(b.emergency_contact)) e.emergency_contact = 'Emergency contact is required.';
  if (Object.keys(e).length) invalid(e);
}
async function findDuplicates(b, { excludeApp, excludeDriver } = {}, t) {
  const out = { drivers: [], applications: [] };
  const lic = nz(b.licence_no); const ph = nz(b.phone); const em = nz(b.email);
  const conds = []; const r = { ex: excludeDriver || 0, eapp: excludeApp || 0 };
  if (lic) { conds.push('LOWER(licence) = :lic'); r.lic = lic.toLowerCase(); } if (ph) { conds.push('phone = :ph'); r.ph = ph; } if (em) { conds.push('LOWER(email) = :em'); r.em = em.toLowerCase(); }
  if (!conds.length) return out;
  out.drivers = await q(`SELECT id, code, name, status FROM drivers WHERE deleted_at IS NULL AND id <> :ex AND (${conds.join(' OR ')})`, r, t);
  const ac = conds.map((c) => c.replace('licence', 'licence_no')); out.applications = await q(`SELECT id, application_no, status FROM driver_applications WHERE deleted_at IS NULL AND id <> :eapp AND status IN ('Submitted','Pending','Under Review','Additional Information Required') AND (${ac.join(' OR ')})`, r, t);
  const lc = lic ? await q('SELECT l.driver_id, d.code, d.name, d.status FROM driver_licences l JOIN drivers d ON d.id = l.driver_id WHERE LOWER(l.licence_no) = :l AND l.is_current = :t AND l.deleted_at IS NULL AND l.driver_id <> :ex', { l: lic.toLowerCase(), t: true, ex: excludeDriver || 0 }, t) : [];
  for (const x of lc) if (!out.drivers.some((d) => d.id === x.driver_id)) out.drivers.push({ id: x.driver_id, code: x.code, name: x.name, status: x.status });
  return out;
}

const S = { assess, dispatchReasons, sync, CATEGORIES, EMPLOYMENT_TYPES, EMP_STATUSES, DRIVER_STATUSES, APP_STATUSES, LIC_STATUSES, DOC_CATALOG, DOC_STATUSES, COUNTRIES, EXPIRING, effLicStatus, effDocStatus, BLOCKED_STATUS, HEAVY, catOf };

// ───────────────────────── reference data (every dropdown is fed from the database)
S.reference = async (user) => ({
  transporters: await q("SELECT id, code, name, status, country FROM transporters WHERE deleted_at IS NULL AND onboarding_status <> 'Draft' ORDER BY name"),
  branches: await q("SELECT id, code, name, city, country FROM branches WHERE status = 'Active' ORDER BY name"),
  vehicles: await q('SELECT id, plate, type, status, transporter_id, category FROM vehicles WHERE deleted_at IS NULL ORDER BY plate LIMIT 1000'),
  drivers: await q('SELECT id, code, name, status, transporter_id FROM drivers WHERE deleted_at IS NULL ORDER BY name LIMIT 2000'),
  countries: [...new Set([...COUNTRIES, ...(await q("SELECT DISTINCT country c FROM drivers WHERE country IS NOT NULL")).map((x) => x.c), ...(await q('SELECT DISTINCT country c FROM branches WHERE country IS NOT NULL')).map((x) => x.c)])].sort(),
  geo: await q('SELECT DISTINCT country, state, city FROM transporters WHERE deleted_at IS NULL AND country IS NOT NULL ORDER BY country, state, city'),
  vehicleTypes: (await q('SELECT DISTINCT type t FROM vehicles WHERE deleted_at IS NULL AND type IS NOT NULL ORDER BY type')).map((x) => x.t),
  licenceCategories: CATEGORIES, employmentTypes: EMPLOYMENT_TYPES, employmentStatuses: EMP_STATUSES, driverStatuses: DRIVER_STATUSES, applicationStatuses: APP_STATUSES, licenceStatuses: LIC_STATUSES, docCatalog: DOC_CATALOG, docStatuses: DOC_STATUSES, expiring: EXPIRING,
  availabilityStatuses: ['Available', 'Assigned', 'On Trip', 'On Leave', 'Off Duty', 'Unavailable', 'Suspended'],
  suspensionCategories: ['Licence Violation', 'Safety Violation', 'Traffic Violation', 'Accident Investigation', 'Misconduct', 'Policy Violation', 'Document Compliance Failure', 'Repeated Operational Issues', 'Other'],
  incidentTypes: ['Speeding', 'Harsh braking', 'Harsh acceleration', 'Accident', 'Traffic violation', 'Safety complaint', 'Vehicle inspection', 'Near miss', 'Other'],
  leaveTypes: ['Annual Leave', 'Sick Leave', 'Rest Period', 'Emergency Leave', 'Unpaid Leave', 'Other'],
  settings: await K.settings(), permissions: K.ROLE_PERMS[user.role || 'super_admin'] || [], role: user.role,
});

// ───────────────────────── directory
const driverRow = (d, a) => ({
  id: d.id, code: d.code, name: d.name, photo: d.photo_path ? `/admin/driver-api/drivers/${d.id}/photo` : null, phone: d.phone, email: d.email, country: d.country, transporter_id: d.transporter_id, transporter_name: d.transporter_name || null,
  employment_type: a.employment ? a.employment.employment_type : null, employment_status: a.employment_status, licence_status: a.licence_status, licence_expiry: a.licence_expiry, document_status: a.document_status,
  availability: d.status, status: d.status, vehicle_id: d.vehicle_id, vehicle_plate: d.vehicle_plate || null, verification_status: d.verification_status, driver_type: d.driver_type || (d.transporter_id ? 'partner' : 'ashia_employed'), main_driver_id: d.main_driver_id || null, eligible: a.eligible, reasons: a.reasons, rating: d.rating, branch_id: d.branch_id,
});
S.list = async (qs, user) => {
  const w = ['d.deleted_at IS NULL']; const r = {};
  if (qs.search) { w.push('(LOWER(d.name) LIKE :s OR LOWER(d.code) LIKE :s OR LOWER(d.phone) LIKE :s OR LOWER(d.email) LIKE :s OR LOWER(d.licence) LIKE :s)'); r.s = like(qs.search); }
  if (qs.transporter_id) { w.push('d.transporter_id = :tr'); r.tr = num(qs.transporter_id); } if (qs.country) { w.push('d.country = :c'); r.c = qs.country; }
  if (qs.exclude_type) { w.push('(d.driver_type IS NULL OR d.driver_type <> :xt)'); r.xt = qs.exclude_type; } if (qs.exclude_id) { w.push('d.id <> :xi'); r.xi = num(qs.exclude_id); }
  if (qs.status) { w.push('d.status = :st'); r.st = qs.status; } if (qs.availability) { w.push('d.status = :st2'); r.st2 = qs.availability; }
  const rows = await q(`SELECT d.*, t.name transporter_name, v.plate vehicle_plate FROM drivers d LEFT JOIN transporters t ON t.id = d.transporter_id LEFT JOIN vehicles v ON v.id = d.vehicle_id WHERE ${w.join(' AND ')} ORDER BY d.id DESC LIMIT 5000`, r);
  const A = await assess(rows.map((x) => x.id)); let list = rows.map((d) => driverRow(d, A[d.id]));
  if (qs.employment_status) list = list.filter((x) => x.employment_status === qs.employment_status); if (qs.licence_status) list = list.filter((x) => x.licence_status === qs.licence_status); if (qs.document_status) list = list.filter((x) => x.document_status === qs.document_status);
  K.sortRows(list, qs, ['code', 'name', 'country', 'transporter_name', 'licence_status', 'document_status', 'status', 'employment_status'], 'code'); if (!qs.sort) list.reverse();
  const counts = {}; for (const x of rows) counts[x.status] = (counts[x.status] || 0) + 1;
  return { ...K.pageOf(list, qs, 10), counts, total_all: rows.length, all: qs.all === '1' ? list : undefined };
};

S.get = async (id, user) => {
  await require('./PartnerDriverSync').syncDriver(id);
  const d = await one('SELECT d.*, t.name transporter_name, t.code transporter_code, v.plate vehicle_plate, b.name branch_name FROM drivers d LEFT JOIN transporters t ON t.id = d.transporter_id LEFT JOIN vehicles v ON v.id = d.vehicle_id LEFT JOIN branches b ON b.id = d.branch_id WHERE d.id = :id AND d.deleted_at IS NULL', { id });
  if (!d) bad('Driver not found.', 404); const a = (await assess([d.id]))[d.id]; const showPay = K.can(user, 'compensation.view');
  const emp = await q('SELECT e.*, t.name transporter_name, b.name branch_name FROM driver_employment_records e LEFT JOIN transporters t ON t.id = e.transporter_id LEFT JOIN branches b ON b.id = e.branch_id WHERE e.driver_id = :id ORDER BY e.id DESC', { id });
  if (!showPay) for (const e of emp) { e.salary = null; e.salary_hidden = true; }
  const cur = emp.find((e) => e.is_current) || null;
  const vehicles = await q('SELECT a.*, v.plate, v.type FROM driver_vehicle_assignments a JOIN vehicles v ON v.id = a.vehicle_id WHERE a.driver_id = :id ORDER BY a.id DESC', { id });
  const { photo_path, ...rest } = d;
  const AS = require('./AppSync'); const dt = (await AS.driverType(id)) || (d.driver_type && AS.DRIVER_TYPES[d.driver_type] ? { code: d.driver_type, ...AS.DRIVER_TYPES[d.driver_type] } : null); const noEmp = !cur && !d.transporter_id && d.compliance_required;
  const next_steps = noEmp ? [{ step: 'employment', message: 'Employment details are not completed. Add the employment record (Employment tab > Add employment: POST /admin/driver-api/drivers/' + id + '/employment) so the driver can be activated.', suggested_employment_type: dt ? dt.employment_type : null, needs_transporter: dt ? dt.needs_transporter : null }] : [];
  const main_driver = d.main_driver_id ? await one('SELECT id, code, name FROM drivers WHERE id = :m AND deleted_at IS NULL', { m: d.main_driver_id }) : null;
  const info = await one("SELECT data FROM partner_records WHERE kind = 'driver_info' AND scope = 'driver' AND ref_id = :i AND status <> 'deleted' ORDER BY id DESC", { i: id }).catch(() => null); let availability = null; try { availability = info && (typeof info.data === 'string' ? JSON.parse(info.data) : info.data || {}).availability || null; } catch (_) { /* ignore */ }
  const joined_on = (cur && cur.joining_date) || d.created_at || null; const employment_type = cur ? cur.employment_type : (dt ? dt.employment_type : null);
  const au = d.user_id ? await one('SELECT phone_verified_at, firebase_verified_at FROM app_accounts WHERE id = :u', { u: d.user_id }).catch(() => null) : (d.phone ? await one('SELECT phone_verified_at, firebase_verified_at FROM app_accounts WHERE phone IN (:p1, :p2) ORDER BY id DESC', { p1: String(d.phone), p2: String(d.phone).replace(/^\+/, '') }).catch(() => null) : null);
  return { ...rest, firebase_verified_at: au ? au.firebase_verified_at : null, phone_verified_at: au ? au.phone_verified_at : null, country: d.country || (d.transporter_id ? (await one('SELECT country FROM transporters WHERE id = :t', { t: d.transporter_id }) || {}).country || null : null), joined_on, employment_type, requested_availability: availability, main_driver, app_driver_type: dt, next_steps, photo: photo_path ? `/admin/driver-api/drivers/${id}/photo` : null, assessment: a, employment: cur, employment_history: emp, vehicle_assignments: vehicles, can_activate: a.eligible && !['Available', 'Active', 'Assigned', 'On Trip', 'Suspended'].includes(d.status) };
};

const EDITABLE = ['first_name', 'middle_name', 'last_name', 'dob', 'gender', 'phone', 'email', 'nationality', 'country', 'address', 'emergency_contact', 'experience', 'qualified_vehicle_types', 'driving_restrictions', 'preferred_vehicle_type', 'branch_id'];
S.save = async (b, user, id, files) => {
  const first = nz(b.first_name); let cur = null; if (id) { cur = await one('SELECT * FROM drivers WHERE id = :id AND deleted_at IS NULL', { id }); if (!cur) bad('Driver not found.', 404); }
  const m = { ...(cur || {}), ...b }; if (!first && cur && !b.first_name) { const p = String(cur.name).split(' '); m.first_name = cur.first_name || p[0]; m.last_name = cur.last_name || p.slice(1).join(' ') || p[0]; }
  const e = {}; if (!nz(m.first_name)) e.first_name = 'First name is required.'; if (!nz(m.last_name)) e.last_name = 'Last name is required.'; if (!v.phone(m.phone)) e.phone = 'Enter a valid phone number.';
  if (nz(m.email) && !v.email(m.email)) e.email = 'Enter a valid email address.'; if (nz(m.dob) && (!dateOk(String(m.dob).slice(0, 10)) || new Date(m.dob) > new Date(Date.now() - 18 * 365.25 * 864e5))) e.dob = 'Driver must be at least 18 years old.';
  if (!id) { if (!nz(b.licence_no)) e.licence_no = 'Licence number is required.'; if (!nz(b.licence_category)) e.licence_category = 'Licence category is required.'; if (!dateOk(b.licence_expiry)) e.licence_expiry = 'Licence expiry date is required.'; }
  if (nz(b.branch_id) && !(await one('SELECT id FROM branches WHERE id = :i', { i: num(b.branch_id) }))) e.branch_id = 'Select an existing branch.';
  if (Object.keys(e).length) invalid(e);
  const dup = await findDuplicates({ phone: m.phone, licence_no: id ? null : b.licence_no, email: null }, { excludeDriver: id }); if (dup.drivers.length) bad(`A driver with the same ${dup.drivers[0].code && b.licence_no && !id ? 'licence number or phone' : 'phone number'} already exists (${dup.drivers[0].code} · ${dup.drivers[0].name}).`, 409, { phone: 'Already registered.' });
  const row = {}; for (const k of EDITABLE) if (b[k] !== undefined) row[k] = nz(b[k]); if (row.experience !== undefined) row.experience = num(row.experience); if (row.branch_id !== undefined) row.branch_id = row.branch_id ? num(row.branch_id) : null;
  if (b.driver_type !== undefined && nz(b.driver_type)) { const dt = String(b.driver_type).toLowerCase().replace(/[\s-]+/g, '_'); if (!['ashia_employed', 'partner', 'owner_operator', 'co_driver'].includes(dt)) bad('The driver type must be one of: ashia_employed, partner, owner_operator, co_driver.', 422, { driver_type: 'Invalid driver type.' }); row.driver_type = dt; row.driver_type_locked = true; }
  if (b.main_driver_id !== undefined) {
    row.main_driver_id = nz(b.main_driver_id) ? num(b.main_driver_id) : null;
    if (row.main_driver_id) {
      const mm = await one('SELECT id, driver_type, transporter_id FROM drivers WHERE id = :m AND deleted_at IS NULL', { m: row.main_driver_id }); const me = id ? await one('SELECT transporter_id FROM drivers WHERE id = :i', { i: id }) : null;
      if (!mm || mm.id === id) invalid({ main_driver_id: 'Select another existing driver as the main driver.' });
      if (mm.driver_type === 'co_driver') invalid({ main_driver_id: 'A co-driver cannot be the main driver.' });
      if (me && me.transporter_id && mm.transporter_id !== me.transporter_id) invalid({ main_driver_id: 'The main driver must belong to the same transporter.' });
    }
  }
  row.first_name = nz(m.first_name); row.last_name = nz(m.last_name); row.name = nameOf({ first_name: m.first_name, middle_name: b.middle_name !== undefined ? b.middle_name : m.middle_name, last_name: m.last_name });
  const photo = K.pick(files, 'photo'); if (photo) { if (!/^image\//.test(photo.mimetype)) bad('Profile photo must be a JPG or PNG image.', 422, { photo: 'Image required.' }); row.photo_path = K.saveFile(photo, 'Photo').path; }
  let newId = id;
  await tx(async (t) => {
    if (id) { const d = K.diff(cur, { ...cur, ...row }, Object.keys(row)); await update('drivers', id, row, t); if (d.changed) await audit(user, id, 'driver', id, 'profile_updated', row.name, d, t); }
    else {
      Object.assign(row, { code: 'TMP' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), status: 'Under Review', verification_status: 'Pending', compliance_required: true, country: row.country || null, experience: row.experience || 0 });
      newId = await insert('drivers', row, t); await update('drivers', newId, { code: 'DRV-' + (30000 + newId) }, t);
      await insert('driver_licences', { driver_id: newId, licence_no: nz(b.licence_no), holder_name: row.name, licence_type: nz(b.licence_type), category: nz(b.licence_category), country: nz(b.licence_country) || row.country, state: nz(b.licence_state), authority: nz(b.licence_authority), issue_date: nz(b.licence_issue), expiry_date: b.licence_expiry, status: 'Pending', is_current: true, created_by: user.id }, t);
      await insert('driver_availability_log', { driver_id: newId, to_status: 'Under Review', reason: 'Driver created', user_id: user.id }, t);
      await audit(user, newId, 'driver', newId, 'created', row.name, {}, t); await sync(newId, t);
      if (nz(b.transporter_id)) await S.addEmployment(newId, { transporter_id: b.transporter_id, employment_type: b.employment_type || 'Full-time', joining_date: b.joining_date || today() }, user, null, t);
    }
  });
  return S.get(newId, user);
};

S.photo = async (id) => { const d = await one('SELECT photo_path FROM drivers WHERE id = :id AND deleted_at IS NULL', { id }); if (!d || !d.photo_path) bad('No photo.', 404); return K.filePath(d.photo_path); };

/** Activation is explicit and only allowed once every requirement is satisfied. */
S.activate = async (id, user) => {
  K.need(user, 'driver.edit'); const d = await one('SELECT * FROM drivers WHERE id = :id AND deleted_at IS NULL', { id }); if (!d) bad('Driver not found.', 404);
  if (['Available', 'Active', 'Assigned', 'On Trip'].includes(d.status)) bad(`Driver is already ${d.status}.`, 409);
  if (d.status === 'Suspended') bad('A suspended driver can only return through the reinstatement workflow.', 409);
  const a = (await assess([id]))[id]; if (!a.eligible) bad('Driver cannot be activated yet: ' + a.reasons[0], 422, { reasons: a.reasons });
  await tx(async (t) => { await update('drivers', id, { status: 'Available', verification_status: 'Verified' }, t); await insert('driver_availability_log', { driver_id: id, from_status: d.status, to_status: 'Available', reason: 'Activated after verification', user_id: user.id }, t); await audit(user, id, 'driver', id, 'activated', `${d.status} → Available`, {}, t); });
  await driverEvent(id, 'driver', id, 'activated', 'Account activated', 'Your driver profile is active and you can now receive assignments.'); return S.get(id, user);
};
S.deactivate = async (id, b, user) => {
  K.need(user, 'driver.edit'); const d = await one('SELECT * FROM drivers WHERE id = :id AND deleted_at IS NULL', { id }); if (!d) bad('Driver not found.', 404); if (!nz(b.reason)) invalid({ reason: 'A reason is required.' });
  if (['On Trip', 'Assigned'].includes(d.status)) bad('Driver has an active assignment. Cancel or complete it first.', 409);
  await tx(async (t) => { await update('drivers', id, { status: 'Inactive' }, t); await insert('driver_availability_log', { driver_id: id, from_status: d.status, to_status: 'Inactive', reason: b.reason, user_id: user.id }, t); await audit(user, id, 'driver', id, 'deactivated', b.reason, {}, t); }); return S.get(id, user);
};
S.history = async (id, qs) => { const d = await one('SELECT id FROM drivers WHERE id = :id', { id }); if (!d) bad('Driver not found.', 404); return { audit: await q('SELECT * FROM driver_audit_logs WHERE driver_id = :id ORDER BY id DESC LIMIT 500', { id }), status_log: await q('SELECT l.*, u.name user_name FROM driver_availability_log l LEFT JOIN users u ON u.id = l.user_id WHERE l.driver_id = :id ORDER BY l.id DESC LIMIT 200', { id }) }; };
S.auditLogs = async (id, qs) => { const w = ['1=1']; const r = {}; if (id) { w.push('driver_id = :d'); r.d = id; } if (qs.entity) { w.push('entity = :e'); r.e = qs.entity; } const all = await q(`SELECT * FROM driver_audit_logs WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT 2000`, r); return K.pageOf(all, qs, 25); };

// ───────────────────────── applications
const TRANS = { review: [['Submitted', 'Pending', 'Additional Information Required'], 'Under Review'], 'request-info': [['Submitted', 'Pending', 'Under Review'], 'Additional Information Required'], approve: [['Submitted', 'Pending', 'Under Review'], 'Approved'], reject: [['Submitted', 'Pending', 'Under Review', 'Additional Information Required'], 'Rejected'], withdraw: [['Submitted', 'Pending', 'Under Review', 'Additional Information Required'], 'Withdrawn'] };
S.appCreate = async (b, files, user, source) => {
  validatePerson(b); if (b.medical_fit !== true && String(b.medical_fit) !== 'true' && String(b.medical_fit) !== '1' && String(b.medical_fit) !== 'on') invalid({ medical_fit: 'The medical fitness declaration must be confirmed.' });
  if (nz(b.transporter_id) && !(await one('SELECT id FROM transporters WHERE id = :i AND deleted_at IS NULL', { i: num(b.transporter_id) }))) invalid({ transporter_id: 'Select an existing transporter.' });
  const dup = await findDuplicates(b); if (dup.drivers.length) bad(`A driver already exists with the same licence, phone or email (${dup.drivers[0].code} · ${dup.drivers[0].name}).`, 409, { duplicate_driver: dup.drivers[0] });
  if (dup.applications.length) bad(`An open application already exists (${dup.applications[0].application_no}).`, 409, { duplicate_application: dup.applications[0] });
  const photo = K.pick(files, 'photo'); if (photo && !/^image\//.test(photo.mimetype)) invalid({ photo: 'Profile photograph must be an image.' });
  const lf = K.pick(files, 'licence_document'); if (!lf) invalid({ licence_document: 'Upload a copy of the driving licence.' });
  let id; await tx(async (t) => {
    const no = await K.nextNo('APP', 'driver_applications', 'application_no', t);
    id = await insert('driver_applications', { application_no: no, status: 'Submitted', source: source || 'Web Portal', first_name: nz(b.first_name), middle_name: nz(b.middle_name), last_name: nz(b.last_name), dob: b.dob, gender: nz(b.gender), phone: nz(b.phone), email: nz(b.email), nationality: nz(b.nationality), country: nz(b.country), address: nz(b.address), photo_path: photo ? K.saveFile(photo, 'Photo').path : null, experience_years: num(b.experience_years), previous_experience: nz(b.previous_experience), previous_employer: nz(b.previous_employer), previous_transporter: nz(b.previous_transporter), preferred_vehicle_type: nz(b.preferred_vehicle_type), preferred_employment_type: nz(b.preferred_employment_type), preferred_location: nz(b.preferred_location), licence_no: nz(b.licence_no), licence_type: nz(b.licence_type), licence_category: nz(b.licence_category), licence_authority: nz(b.licence_authority), licence_issue: nz(b.licence_issue), licence_expiry: b.licence_expiry, emergency_contact: nz(b.emergency_contact), medical_fit: true, certificates: nz(b.certificates), transporter_id: nz(b.transporter_id) ? num(b.transporter_id) : null, submitted_by: user ? user.id : null }, t);
    await insert('driver_application_reviews', { application_id: id, action: 'submitted', to_status: 'Submitted', remarks: `Application received via ${source || 'Web Portal'}`, user_id: user ? user.id : null, user_name: user ? user.name : 'Applicant' }, t);
    await S.attach({ application_id: id }, 'Driving Licence', lf, { doc_number: b.licence_no, authority: b.licence_authority, issue_date: b.licence_issue, expiry_date: b.licence_expiry }, user, t);
    for (const f of (files || []).filter((x) => /^(document|certificate|supporting)/.test(x.fieldname))) await S.attach({ application_id: id }, f.fieldname.startsWith('certificate') ? 'Safety Training Certificate' : (nz(b[f.fieldname + '_type']) || 'Identity Proof'), f, {}, user, t);
    await audit(user, null, 'application', id, 'application_submitted', no, {}, t);
  });
  mailTo(nz(b.email), 'Driver application received', `Your driver application has been received. Reference: ${(await one('SELECT application_no n FROM driver_applications WHERE id = :id', { id })).n}.`);
  return S.appGet(id, user);
};
S.appList = async (qs) => {
  const w = ['a.deleted_at IS NULL']; const r = {}; if (qs.status) { w.push('a.status = :st'); r.st = qs.status; } if (qs.transporter_id) { w.push('a.transporter_id = :t'); r.t = num(qs.transporter_id); }
  if (qs.search) { w.push('(LOWER(a.application_no) LIKE :s OR LOWER(a.first_name) LIKE :s OR LOWER(a.last_name) LIKE :s OR LOWER(a.phone) LIKE :s OR LOWER(a.licence_no) LIKE :s)'); r.s = like(qs.search); }
  const all = await q(`SELECT a.id, a.application_no, a.status, a.source, a.first_name, a.last_name, a.phone, a.email, a.country, a.licence_no, a.licence_category, a.licence_expiry, a.experience_years, a.driver_id, a.created_at, t.name transporter_name, d.code driver_code FROM driver_applications a LEFT JOIN transporters t ON t.id = a.transporter_id LEFT JOIN drivers d ON d.id = a.driver_id WHERE ${w.join(' AND ')} ORDER BY a.id DESC LIMIT 3000`, r);
  const counts = {}; for (const x of await q('SELECT status, COUNT(*) AS n FROM driver_applications WHERE deleted_at IS NULL GROUP BY status')) counts[x.status] = x.n;
  all.forEach((x) => { x.name = `${x.first_name} ${x.last_name}`; }); K.sortRows(all, qs, ['application_no', 'name', 'status', 'country', 'created_at'], 'created_at'); if (!qs.sort) all.reverse();
  return { ...K.pageOf(all, qs, 10), counts };
};
S.appGet = async (id, user) => {
  const a = await one('SELECT a.*, t.name transporter_name, d.code driver_code FROM driver_applications a LEFT JOIN transporters t ON t.id = a.transporter_id LEFT JOIN drivers d ON d.id = a.driver_id WHERE a.id = :id AND a.deleted_at IS NULL', { id }); if (!a) bad('Application not found.', 404);
  const open = !['Approved', 'Rejected', 'Withdrawn'].includes(a.status); const dup = a.driver_id ? { drivers: [], applications: [] } : await findDuplicates({ licence_no: a.licence_no, phone: a.phone, email: a.email }, { excludeApp: id });
  const { photo_path, ...rest } = a;
  return { ...rest, photo: photo_path ? `/admin/driver-api/applications/${id}/photo` : null, reviews: await q('SELECT * FROM driver_application_reviews WHERE application_id = :id ORDER BY id DESC', { id }), documents: (await docRows('application_id = :id AND is_current = :t', { id, t: true }, user)), duplicates: dup, actions: open ? ['review', 'request-info', 'approve', 'reject', 'withdraw'].filter((x) => TRANS[x][0].includes(a.status)) : [] };
};
S.appPhoto = async (id) => { const a = await one('SELECT photo_path FROM driver_applications WHERE id = :id', { id }); if (!a || !a.photo_path) bad('No photo.', 404); return K.filePath(a.photo_path); };
S.appAction = async (id, action, b, user, files) => {
  const map = { review: 'applications.review', 'request-info': 'applications.review', approve: 'applications.approve', reject: 'applications.reject', withdraw: 'applications.review', remark: 'applications.review' }; if (!map[action]) bad('Unknown action.', 404); K.need(user, map[action]);
  if (action === 'remark') { if (!nz(b.remarks)) invalid({ remarks: 'Enter a remark.' }); const a = await one('SELECT status FROM driver_applications WHERE id = :id', { id }); if (!a) bad('Application not found.', 404); await insert('driver_application_reviews', { application_id: id, action: 'remark', from_status: a.status, to_status: a.status, remarks: b.remarks, user_id: user.id, user_name: user.name }); await audit(user, null, 'application', id, 'remark', b.remarks); return S.appGet(id, user); }
  let result; await tx(async (t) => {
    const a = await one('SELECT * FROM driver_applications WHERE id = :id AND deleted_at IS NULL', { id }, t); if (!a) bad('Application not found.', 404);
    if (action === 'approve' && a.status === 'Approved' && a.driver_id) { result = 'noop'; return; }   // idempotent: never a second driver
    const [from, to] = TRANS[action]; if (!from.includes(a.status)) bad(`An application that is ${a.status} cannot be ${to === 'Under Review' ? 'moved to review' : action === 'request-info' ? 'sent back for information' : action + (action.endsWith('e') ? 'd' : 'ed')}.`, 409);
    if ((action === 'reject' || action === 'request-info') && !nz(b.remarks)) invalid({ remarks: action === 'reject' ? 'A rejection reason is required.' : 'Describe the information required.' });
    const upd = { status: to, reviewed_by: user.id }; let driverId = a.driver_id;
    if (action === 'approve') {
      const dup = await findDuplicates({ licence_no: a.licence_no, phone: a.phone, email: a.email }, { excludeApp: id }, t);
      const link = nz(b.link_driver_id) ? num(b.link_driver_id) : null;
      if (dup.drivers.length && !(link && dup.drivers.some((x) => x.id === link))) bad(`A driver record already exists (${dup.drivers[0].code} · ${dup.drivers[0].name}). Link the application to that driver instead of creating a duplicate.`, 409, { duplicate_driver: dup.drivers[0] });
      if (nz(b.transporter_id) && !(await one('SELECT id FROM transporters WHERE id = :i AND deleted_at IS NULL', { i: num(b.transporter_id) }, t))) invalid({ transporter_id: 'Select an existing transporter.' });
      driverId = link || await S.createFromApplication(a, b, user, t); if (link) await linkApplication(a, link, user, t);
      upd.driver_id = driverId; upd.decided_at = ts(); upd.decision_reason = nz(b.remarks);
    }
    if (action === 'reject') { upd.decided_at = ts(); upd.decision_reason = b.remarks; } if (action === 'request-info') upd.info_requested = b.remarks;
    await update('driver_applications', id, upd, t);
    await insert('driver_application_reviews', { application_id: id, action, from_status: a.status, to_status: to, remarks: nz(b.remarks), user_id: user.id, user_name: user.name }, t);
    await audit(user, driverId, 'application', id, 'application_' + action.replace('-', '_'), `${a.application_no}: ${a.status} → ${to}`, {}, t);
    result = { a, to, driverId };
  });
  if (result && result !== 'noop') { const { a, to, driverId } = result; const msg = { Approved: ['Application approved', 'Your driver application has been approved. Complete licence and document verification to be activated.'], Rejected: ['Application rejected', `Your driver application was not approved. Reason: ${b.remarks}`], 'Additional Information Required': ['Additional information required', b.remarks || ''] }[to]; if (msg) { mailTo(a.email, msg[0], msg[1]); if (driverId) await notifyDriver(driverId, 'account', msg[0], msg[1]); } }
  return S.appGet(id, user);
};
async function linkApplication(a, driverId, user, t) { await run('UPDATE driver_document_records SET driver_id = :d WHERE application_id = :a', { d: driverId, a: a.id }, t); await update('drivers', driverId, { application_id: a.id }, t); await audit(user, driverId, 'driver', driverId, 'application_linked', a.application_no, {}, t); }
/** Approved application → exactly one driver profile (+ pending licence record, employment record, transferred documents). Not activated. */
S.createFromApplication = async (a, b, user, t) => {
  const name = nameOf(a); const trId = nz(b.transporter_id) ? num(b.transporter_id) : a.transporter_id;
  const id = await insert('drivers', { code: 'TMP' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, first_name: a.first_name, middle_name: a.middle_name, last_name: a.last_name, phone: a.phone, email: a.email, dob: ymd(a.dob), gender: a.gender, nationality: a.nationality, country: a.country, address: a.address, photo_path: a.photo_path, licence: a.licence_no, licence_type: a.licence_category, licence_expiry: ymd(a.licence_expiry), experience: a.experience_years, emergency_contact: a.emergency_contact, preferred_vehicle_type: a.preferred_vehicle_type, status: 'Under Review', verification_status: 'Pending', compliance_required: true, application_id: a.id, rating: 0 }, t);
  await update('drivers', id, { code: 'DRV-' + (30000 + id) }, t);
  await insert('driver_licences', { driver_id: id, licence_no: a.licence_no, holder_name: name, licence_type: a.licence_type, category: a.licence_category, authority: a.licence_authority, issue_date: ymd(a.licence_issue), expiry_date: ymd(a.licence_expiry), status: 'Pending', is_current: true, created_by: user.id, country: a.country }, t);
  const lic = (await q('SELECT id FROM driver_licences WHERE driver_id = :d', { d: id }, t))[0];
  await run('UPDATE driver_document_records SET driver_id = :d WHERE application_id = :a', { d: id, a: a.id }, t);
  await insert('driver_availability_log', { driver_id: id, to_status: 'Under Review', reason: `Created from application ${a.application_no}`, user_id: user.id }, t);
  await audit(user, id, 'driver', id, 'created_from_application', a.application_no, {}, t);
  if (trId) await S.addEmployment(id, { transporter_id: trId, employment_type: a.preferred_employment_type || 'Full-time', joining_date: today() }, user, null, t);
  await sync(id, t); return id;
};
S.appDocument = async (id, b, files, user) => {
  const a = await one('SELECT * FROM driver_applications WHERE id = :id AND deleted_at IS NULL', { id }); if (!a) bad('Application not found.', 404);
  if (['Rejected', 'Withdrawn'].includes(a.status)) bad(`Documents cannot be added to a ${a.status.toLowerCase()} application.`, 409);
  const f = K.pick(files, 'file'); if (!f) invalid({ file: 'Choose a file.' }); if (!nz(b.doc_type)) invalid({ doc_type: 'Select a document type.' });
  await tx(async (t) => { await S.attach({ application_id: id, driver_id: a.driver_id }, b.doc_type, f, b, user, t); if (a.status === 'Additional Information Required') { await update('driver_applications', id, { status: 'Pending' }, t); await insert('driver_application_reviews', { application_id: id, action: 'info_provided', from_status: a.status, to_status: 'Pending', remarks: `Uploaded ${b.doc_type}`, user_id: user.id, user_name: user.name }, t); } await audit(user, a.driver_id, 'application', id, 'document_uploaded', b.doc_type, {}, t); });
  return S.appGet(id, user);
};

// ───────────────────────── employment (history is never overwritten)
S.employment = async (id, user) => { await mustDriver(id); const rows = await q('SELECT e.*, t.name transporter_name, b.name branch_name FROM driver_employment_records e LEFT JOIN transporters t ON t.id = e.transporter_id LEFT JOIN branches b ON b.id = e.branch_id WHERE e.driver_id = :id ORDER BY e.id DESC', { id }); if (!K.can(user, 'compensation.view')) rows.forEach((r) => { r.salary = null; r.salary_hidden = true; }); return rows; };
async function mustDriver(id, t) { const d = await one('SELECT * FROM drivers WHERE id = :id AND deleted_at IS NULL', { id }, t); if (!d) bad('Driver not found.', 404); return d; }
function empRow(b, partial) {
  const e = {}; const row = {};
  if (!partial || b.employment_type !== undefined) { if (!EMPLOYMENT_TYPES.includes(b.employment_type)) e.employment_type = 'Select a valid employment type.'; row.employment_type = b.employment_type; }
  if (b.joining_date !== undefined) { if (nz(b.joining_date) && !dateOk(b.joining_date)) e.joining_date = 'Invalid date.'; row.joining_date = nz(b.joining_date); }
  for (const k of ['contract_start', 'contract_end']) if (b[k] !== undefined) { if (nz(b[k]) && !dateOk(b[k])) e[k] = 'Invalid date.'; row[k] = nz(b[k]); }
  if (row.contract_start && row.contract_end && row.contract_end < row.contract_start) e.contract_end = 'Contract end must not precede the start.';
  if (b.status !== undefined) { if (!EMP_STATUSES.includes(b.status)) e.status = 'Select a valid status.'; row.status = b.status; }
  for (const k of ['department', 'designation', 'manager', 'employee_id']) if (b[k] !== undefined) row[k] = nz(b[k]);
  if (b.salary !== undefined) { if (nz(b.salary) && (!Number.isFinite(Number(b.salary)) || Number(b.salary) < 0)) e.salary = 'Enter a valid amount.'; row.salary = nz(b.salary) ? Number(b.salary) : null; } if (b.currency !== undefined) row.currency = nz(b.currency) || 'XAF';
  if (b.branch_id !== undefined) row.branch_id = nz(b.branch_id) ? num(b.branch_id) : null; if (Object.keys(e).length) invalid(e); return row;
}
S.addEmployment = async (id, b, user, files, t0) => {
  if (!t0) K.need(user, 'employment.manage'); const row = empRow({ status: 'Active', ...b }); const doIt = async (t) => {
    const d = await mustDriver(id, t); const trId = nz(b.transporter_id) ? num(b.transporter_id) : null; const type = trId ? 'Transporter' : (b.employment_type === 'Company-employed' ? 'Company' : 'Individual');
    if (b.employment_type !== 'Company-employed' && b.employment_type !== 'Independent' && !trId) invalid({ transporter_id: 'Select a transporter for this employment type.' });
    if (trId) { const tr = await one('SELECT id, status, onboarding_status FROM transporters WHERE id = :i AND deleted_at IS NULL', { i: trId }, t); if (!tr) invalid({ transporter_id: 'Select an existing transporter.' }); if (tr.status === 'Suspended' || tr.onboarding_status === 'Draft') bad('Drivers cannot be employed by a suspended or unregistered transporter.', 409, { transporter_id: 'Transporter is not operational.' }); }
    if (row.branch_id && !(await one('SELECT id FROM branches WHERE id = :i', { i: row.branch_id }, t))) invalid({ branch_id: 'Select an existing branch.' });
    const cur = await one('SELECT * FROM driver_employment_records WHERE driver_id = :d AND is_current = :t', { d: id, t: true }, t);
    if (cur && String(cur.transporter_id || '') !== String(trId || '')) {
      if (d.vehicle_id) bad('Release the assigned vehicle before moving this driver to another employer.', 409);
      const act = await one("SELECT j.number FROM dispatch_assignments a JOIN dispatch_jobs j ON j.id = a.job_id WHERE a.kind = 'Driver' AND a.ref_id = :d AND a.active = :t AND j.status NOT IN ('Cancelled','Completed') LIMIT 1", { d: id, t: true }, t); if (act) bad(`Driver has an active assignment (${act.number}). Cancel or complete it before changing employer.`, 409);
    }
    if (cur) await update('driver_employment_records', cur.id, { is_current: false, ended_on: today(), status: ['Terminated', 'Resigned'].includes(cur.status) ? cur.status : 'Ended', end_reason: nz(b.change_reason) || 'Replaced by new employment record' }, t);
    const cf = K.pick(files, 'contract'); const eid = nz(b.employee_id);
    const rid = await insert('driver_employment_records', { driver_id: id, transporter_id: trId, employer_type: type, employee_id: eid, employment_type: row.employment_type, joining_date: row.joining_date || today(), status: row.status || 'Active', department: row.department || null, designation: row.designation || null, branch_id: row.branch_id || null, manager: row.manager || null, salary: row.salary == null ? null : row.salary, currency: row.currency || 'XAF', contract_start: row.contract_start || null, contract_end: row.contract_end || null, contract_path: cf ? K.saveFile(cf, 'Contract').path : null, is_current: true, created_by: user.id }, t);
    if (!eid) await update('driver_employment_records', rid, { employee_id: 'EMP-' + (10000 + rid) }, t);
    await update('drivers', id, { transporter_id: trId, branch_id: row.branch_id || d.branch_id || null }, t); await audit(user, id, 'employment', rid, cur ? 'employment_changed' : 'employment_created', `${trId ? 'Transporter ' + trId : type}`, { old: cur ? { transporter_id: cur.transporter_id, status: cur.status } : {}, new: { transporter_id: trId } }, t); await sync(id, t); return rid;
  };
  if (t0) return doIt(t0); await tx(doIt); return S.employment(id, user);
};
S.updateEmployment = async (id, eid, b, user, files) => {
  K.need(user, 'employment.manage'); const e = await one('SELECT * FROM driver_employment_records WHERE id = :e AND driver_id = :d', { e: eid, d: id }); if (!e) bad('Employment record not found.', 404); if (!e.is_current) bad('Previous employment records are preserved and cannot be edited.', 409);
  const row = empRow(b, true); if (b.transporter_id !== undefined && String(b.transporter_id || '') !== String(e.transporter_id || '')) return S.addEmployment(id, { ...e, ...b, joining_date: b.joining_date || ymd(e.joining_date), employee_id: e.employee_id, employment_type: b.employment_type || e.employment_type }, user, files);
  const cf = K.pick(files, 'contract'); if (cf) row.contract_path = K.saveFile(cf, 'Contract').path;
  await tx(async (t) => {
    if (['Terminated', 'Resigned'].includes(row.status)) { const act = await one("SELECT j.number FROM dispatch_assignments a JOIN dispatch_jobs j ON j.id = a.job_id WHERE a.kind = 'Driver' AND a.ref_id = :d AND a.active = :t AND j.status NOT IN ('Cancelled','Completed') LIMIT 1", { d: id, t: true }, t); if (act) bad(`Driver has an active assignment (${act.number}). Cancel or complete it first.`, 409); row.ended_on = today(); if (!nz(b.reason)) invalid({ reason: 'A reason is required to end employment.' }); row.end_reason = b.reason; row.is_current = true; }
    if (!Object.keys(row).length) return; const df = K.diff(e, { ...e, ...row }, Object.keys(row)); await update('driver_employment_records', eid, row, t); if (['Terminated', 'Resigned'].includes(row.status)) await update('drivers', id, { status: 'Inactive' }, t);
    await audit(user, id, 'employment', eid, 'employment_updated', row.status ? `Status → ${row.status}` : 'Updated', { old: { ...df.old, salary: undefined }, new: { ...df.new, salary: undefined } }, t); await sync(id, t);
  }); return S.employment(id, user);
};
S.contractFile = async (id, eid, user) => { K.need(user, 'compensation.view'); const e = await one('SELECT contract_path FROM driver_employment_records WHERE id = :e AND driver_id = :d', { e: eid, d: id }); if (!e || !e.contract_path) bad('No contract file.', 404); return K.filePath(e.contract_path); };

// ───────────────────────── licences
const LIC_FIELDS = ['licence_no', 'holder_name', 'licence_type', 'category', 'country', 'state', 'authority', 'issue_date', 'expiry_date'];
function licRow(b, d) {
  const e = {}; if (!nz(b.licence_no)) e.licence_no = 'Licence number is required.'; if (!nz(b.category) && !nz(b.licence_category)) e.category = 'Licence category is required.';
  if (nz(b.issue_date) && !dateOk(b.issue_date)) e.issue_date = 'Invalid date.'; if (!dateOk(b.expiry_date)) e.expiry_date = 'Expiry date is required.'; else if (nz(b.issue_date) && dateOk(b.issue_date) && b.expiry_date <= b.issue_date) e.expiry_date = 'Expiry must be after the issue date.';
  if (nz(b.issue_date) && b.issue_date > today()) e.issue_date = 'Issue date cannot be in the future.'; if (Object.keys(e).length) invalid(e);
  return { licence_no: nz(b.licence_no), holder_name: nz(b.holder_name) || d.name, licence_type: nz(b.licence_type), category: nz(b.category) || nz(b.licence_category), country: nz(b.country), state: nz(b.state), authority: nz(b.authority), issue_date: nz(b.issue_date), expiry_date: b.expiry_date };
}
async function licLog(t, L, action, from, to, b, user) { await insert('driver_licence_verifications', { licence_id: L.id, driver_id: L.driver_id, action, from_status: from, to_status: to, source: nz(b.source), reference: nz(b.reference), remarks: nz(b.remarks), user_id: user.id, user_name: user.name }, t); }
S.licences = async (id, user) => { await mustDriver(id); await require('./PartnerDriverSync').syncDriver(id); const rows = await q('SELECT l.*, u.name verified_by_name FROM driver_licences l LEFT JOIN users u ON u.id = l.verified_by WHERE l.driver_id = :id AND l.deleted_at IS NULL ORDER BY l.id DESC', { id }); const s = await K.settings(); return rows.map((l) => ({ ...l, effective_status: effLicStatus(l, s), front: l.front_path ? `/admin/driver-api/licences/${l.id}/file/front` : null, back: l.back_path ? `/admin/driver-api/licences/${l.id}/file/back` : null, history_url: `/admin/driver-api/licences/${l.id}/history` })); };
S.licenceList = async (qs) => {
  const w = ['l.deleted_at IS NULL', 'l.is_current = :cur']; const r = { cur: true }; if (qs.search) { w.push('(LOWER(l.licence_no) LIKE :s OR LOWER(d.name) LIKE :s OR LOWER(d.code) LIKE :s)'); r.s = like(qs.search); }
  const s = await K.settings(); let all = (await q(`SELECT l.*, d.code driver_code, d.name driver_name FROM driver_licences l JOIN drivers d ON d.id = l.driver_id WHERE d.deleted_at IS NULL AND ${w.join(' AND ')} ORDER BY l.expiry_date LIMIT 3000`, r)).map((l) => ({ ...l, effective_status: effLicStatus(l, s), days_left: Math.ceil((new Date(ymd(l.expiry_date)) - new Date(today())) / 864e5) }));
  const counts = {}; all.forEach((l) => { counts[l.effective_status] = (counts[l.effective_status] || 0) + 1; }); if (qs.status) all = all.filter((l) => l.effective_status === qs.status); if (qs.expiring) all = all.filter((l) => l.days_left <= num(qs.expiring) && l.days_left >= 0);
  K.sortRows(all, qs, ['driver_name', 'licence_no', 'category', 'expiry_date', 'effective_status'], 'expiry_date'); return { ...K.pageOf(all, qs, 10), counts };
};
S.addLicence = async (id, b, files, user) => {
  K.need(user, 'driver.edit'); const d = await mustDriver(id); const row = licRow(b, d); let lid;
  await tx(async (t) => {
    const clash = await one('SELECT l.id, dr.code FROM driver_licences l JOIN drivers dr ON dr.id = l.driver_id WHERE LOWER(l.licence_no) = :n AND l.driver_id <> :d AND l.is_current = :t AND l.deleted_at IS NULL', { n: row.licence_no.toLowerCase(), d: id, t: true }, t); if (clash) bad(`This licence number is already registered to driver ${clash.code}.`, 409, { licence_no: 'Already registered to another driver.' });
    const cur = await one('SELECT * FROM driver_licences WHERE driver_id = :d AND is_current = :t AND deleted_at IS NULL ORDER BY id DESC', { d: id, t: true }, t);
    if (cur && cur.licence_no.toLowerCase() === row.licence_no.toLowerCase() && ymd(cur.expiry_date) === row.expiry_date && cur.category === row.category) bad('This licence is already on record.', 409);
    const fr = K.pick(files, 'front'); const bk = K.pick(files, 'back'); lid = await insert('driver_licences', { ...row, driver_id: id, front_path: fr ? K.saveFile(fr, 'Licence front').path : null, back_path: bk ? K.saveFile(bk, 'Licence back').path : null, status: 'Pending', is_current: true, created_by: user.id }, t);
    if (cur) { await update('driver_licences', cur.id, { is_current: false, superseded_by: lid }, t); }
    await insert('driver_licence_verifications', { licence_id: lid, driver_id: id, action: cur ? 'renewed' : 'submitted', from_status: cur ? cur.status : null, to_status: 'Pending', remarks: cur ? `Replaces licence ${cur.licence_no} (kept on record)` : 'Licence details added', user_id: user.id, user_name: user.name }, t);
    await audit(user, id, 'licence', lid, cur ? 'licence_renewed' : 'licence_added', row.licence_no, {}, t); await sync(id, t);
  });
  return S.licences(id, user);
};
S.updateLicence = async (lid, b, files, user) => {
  K.need(user, 'driver.edit'); const L = await one('SELECT * FROM driver_licences WHERE id = :id AND deleted_at IS NULL', { id: lid }); if (!L) bad('Licence not found.', 404); if (!L.is_current) bad('Previous licence records are preserved and cannot be edited.', 409);
  const d = await mustDriver(L.driver_id); const row = licRow({ ...L, ...b, issue_date: b.issue_date !== undefined ? b.issue_date : ymd(L.issue_date), expiry_date: b.expiry_date || ymd(L.expiry_date), category: b.category || b.licence_category || L.category }, d);
  await tx(async (t) => {
    const clash = await one('SELECT id FROM driver_licences WHERE LOWER(licence_no) = :n AND driver_id <> :d AND is_current = :t AND deleted_at IS NULL', { n: row.licence_no.toLowerCase(), d: L.driver_id, t: true }, t); if (clash) bad('This licence number is already registered to another driver.', 409, { licence_no: 'Already registered.' });
    const fr = K.pick(files, 'front'); const bk = K.pick(files, 'back'); if (fr) row.front_path = K.saveFile(fr, 'Licence front').path; if (bk) row.back_path = K.saveFile(bk, 'Licence back').path;
    const df = K.diff(L, { ...L, ...row }, Object.keys(row)); const reset = L.status === 'Verified' && df.changed; if (reset) Object.assign(row, { status: 'Pending', verified_by: null, verified_at: null, verification_source: null, verification_ref: null });
    await update('driver_licences', lid, row, t); await licLog(t, L, 'edited', L.status, reset ? 'Pending' : L.status, { remarks: reset ? 'Details changed; verification reset' : 'Details edited' }, user); await audit(user, L.driver_id, 'licence', lid, 'licence_edited', row.licence_no, df, t); await sync(L.driver_id, t);
  }); return S.licences(L.driver_id, user);
};
/** One review, not two: a decision made in the driver module closes the matching open app submissions in Driver Submissions & Reviews. */
async function closeAppReviews(driverId, kindsOrTypes, outcome) {
  try {
    const rows = await q("SELECT id, kind, status, data FROM driver_records WHERE driver_id = :d AND status = 'pending_review'", { d: driverId });
    const AS = require('./AppSync'); const rev = {}; for (const [k, v] of Object.entries(AS.DOC_MAP)) rev[v] = k;
    for (const r of rows) {
      let dd = {}; try { dd = typeof r.data === 'string' ? JSON.parse(r.data) : (r.data || {}); } catch (e) { dd = {}; }
      const hit = kindsOrTypes.licence ? (r.kind === 'licence' || dd.type === 'licence') : (['document', 'verification_document'].includes(r.kind) && dd.type === kindsOrTypes.type);
      let hit2 = hit; if (!hit && r.kind === 'verification_submission') { const A = (await assess([driverId]))[driverId]; hit2 = !!A && A.licence_status === 'Verified' && A.document_status === 'Verified'; }
      if (hit2) await run('UPDATE driver_records SET status = :s, data = :x, updated_at = :t WHERE id = :i', { s: outcome, x: JSON.stringify({ ...dd, closed_by_admin_module: true, closed_at: new Date().toISOString() }), t: ts(), i: r.id });
    }
  } catch (e) { console.warn('[driver-review-link]', e.message); }
}
S.licenceAction = async (lid, action, b, user) => {
  K.need(user, 'licence.verify'); { const pre = await one('SELECT driver_id FROM driver_licences WHERE id = :id', { id: lid }); if (pre) await require('./PartnerDriverSync').syncDriver(pre.driver_id); } const L = await one('SELECT * FROM driver_licences WHERE id = :id AND deleted_at IS NULL', { id: lid }); if (!L) bad('Licence not found.', 404); if (!L.is_current) bad('Only the current licence can be actioned.', 409);
  const to = { verify: 'Verified', reject: 'Rejected', 'request-correction': 'Pending', review: 'Under Review' }[action]; if (!to) bad('Unknown action.', 404);
  if (['Verified'].includes(L.status) && action === 'verify') bad('Licence is already verified.', 409);
  if (action === 'verify') {
    if (ymd(L.expiry_date) < today()) bad('An expired licence cannot be verified.', 422, { expiry_date: 'Licence has expired.' });
    b = { ...(b || {}), source: nz((b || {}).source) || 'Manual Document Review' }; const src = nz(b.source); if (!['Manual Document Review', 'Official Registry', 'Issuing Authority Confirmation'].includes(src)) invalid({ source: 'Select the verification source.' });
    if (src !== 'Manual Document Review' && !nz(b.reference)) invalid({ reference: 'Enter the registry / authority reference as evidence.' });
    if (!L.front_path) L.front_path = ((await one('SELECT front_path FROM driver_licences WHERE id = :id', { id: lid })) || {}).front_path; if (!L.front_path) invalid({ front: 'A licence image (front) must be uploaded before verification. Verify needs: a verification source (default Manual Document Review), an unexpired licence and the front image.' });
  } else if ((action === 'reject' || action === 'request-correction') && !nz(b.remarks)) invalid({ remarks: 'Remarks are required.' });
  await tx(async (t) => {
    const row = { status: to, remarks: nz(b.remarks) }; if (action === 'verify') Object.assign(row, { verified_by: user.id, verified_at: ts(), verification_source: b.source, verification_ref: nz(b.reference) }); else if (action !== 'review') Object.assign(row, { verified_by: user.id, verified_at: ts() });
    await update('driver_licences', lid, row, t); await licLog(t, L, action.replace('-', '_'), L.status, to, b, user); await audit(user, L.driver_id, 'licence', lid, 'licence_' + action.replace('-', '_'), `${L.licence_no}: ${L.status} → ${to}`, {}, t); await sync(L.driver_id, t);
  });
  await driverEvent(L.driver_id, 'driver_licence', L.id, { verify: 'verified', reject: 'rejected', 'request-correction': 'correction_requested', review: 'under_review' }[action] || action, 'Licence verification', { verify: 'Your driving licence has been verified.', reject: `Your driving licence was rejected: ${b.remarks}`, 'request-correction': `Please correct your licence details: ${b.remarks}`, review: 'Your licence is under review.' }[action]);
  if (action === 'verify' || action === 'reject') await closeAppReviews(L.driver_id, { licence: true }, action === 'verify' ? 'approved' : 'rejected');
  return S.licences(L.driver_id, user);
};
S.licenceHistory = async (lid) => { const L = await one('SELECT * FROM driver_licences WHERE id = :id', { id: lid }); if (!L) bad('Licence not found.', 404); return q('SELECT * FROM driver_licence_verifications WHERE licence_id = :id ORDER BY id DESC', { id: lid }); };
S.licenceFile = async (lid, side, user) => { K.need(user, 'documents.identity'); const L = await one('SELECT front_path, back_path FROM driver_licences WHERE id = :id AND deleted_at IS NULL', { id: lid }); const p = L && (side === 'back' ? L.back_path : L.front_path); if (!p) bad('No image uploaded.', 404); return K.filePath(p); };

// ───────────────────────── documents & certificates
async function docRows(where, r, user, extra = '') {
  const rows = await q(`SELECT x.*, u.name verified_by_name FROM driver_document_records x LEFT JOIN users u ON u.id = x.verified_by WHERE x.deleted_at IS NULL AND ${where} ${extra} ORDER BY x.id DESC`, r);
  const idOk = K.can(user, 'documents.identity'); return rows.map((x) => ({ ...x, doc_number: x.category === 'Identity' && !idOk ? require('../../support/Mask').id(x.doc_number) : x.doc_number, effective_status: effDocStatus(x), restricted: x.category === 'Identity' && !idOk, days_left: x.expiry_date ? Math.ceil((new Date(ymd(x.expiry_date)) - new Date(today())) / 864e5) : null, path: undefined, file_url: x.path && !(x.category === 'Identity' && !idOk) ? `/admin/driver-api/documents/${x.id}/file` : null }));
}
function docFields(type, b) {
  const e = {}; if (!catOf(type)) e.doc_type = 'Select a valid document type.'; if (nz(b.issue_date) && !dateOk(b.issue_date)) e.issue_date = 'Invalid date.'; if (nz(b.expiry_date) && !dateOk(b.expiry_date)) e.expiry_date = 'Invalid date.';
  if (nz(b.issue_date) && nz(b.expiry_date) && dateOk(b.issue_date) && dateOk(b.expiry_date) && b.expiry_date < b.issue_date) e.expiry_date = 'Expiry must not precede the issue date.';
  if (EXPIRING.includes(type) && !nz(b.expiry_date) && type !== 'Passport') e.expiry_date = 'Expiry date is required for this document type.'; if (Object.keys(e).length) invalid(e);
}
/** Stores a document file (never duplicates: a same-type current document is superseded as a new version). */
S.attach = async (owner, type, file, b, user, t) => {
  if (b && b.lenient) { if (!catOf(type)) invalid({ doc_type: 'Select a valid document type.' }); } else docFields(type, b || {}); const f = K.saveFile(file, type); const cur = owner.driver_id ? await one('SELECT * FROM driver_document_records WHERE driver_id = :d AND doc_type = :ty AND is_current = :t AND deleted_at IS NULL ORDER BY id DESC', { d: owner.driver_id, ty: type, t: true }, t) : (owner.application_id ? await one('SELECT * FROM driver_document_records WHERE application_id = :a AND doc_type = :ty AND is_current = :t AND deleted_at IS NULL ORDER BY id DESC', { a: owner.application_id, ty: type, t: true }, t) : null);
  const no = await K.nextNo('DOC', 'driver_document_records', 'doc_no', t);
  const id = await insert('driver_document_records', { doc_no: no, driver_id: owner.driver_id || null, application_id: owner.application_id || null, category: catOf(type), doc_type: type, doc_number: nz(b && b.doc_number), authority: nz(b && b.authority), issue_date: nz(b && b.issue_date), expiry_date: nz(b && b.expiry_date), filename: f.filename, mime: f.mime, size: f.size, path: f.path, status: 'Uploaded', remarks: nz(b && b.remarks), version: cur ? cur.version + 1 : 1, replaced_doc_id: cur ? cur.id : null, is_current: true, uploaded_by: user ? user.id : null }, t);
  if (cur) await update('driver_document_records', cur.id, { is_current: false }, t);
  await insert('driver_document_verifications', { document_id: id, driver_id: owner.driver_id || null, action: cur ? 'replaced' : 'uploaded', from_status: cur ? cur.status : null, to_status: 'Uploaded', remarks: cur ? `Replaces ${cur.doc_no} (kept in history)` : null, user_id: user ? user.id : null, user_name: user ? user.name : null }, t); return id;
};
S.documents = async (id, user, qs = {}) => {
  await mustDriver(id); await require('./PartnerDriverSync').syncDriver(id); const s = await K.settings(); const docs = await docRows('x.driver_id = :id', { id }, user); const cur = docs.filter((x) => x.is_current);
  const reqs = []; for (const cat of Object.keys(DOC_CATALOG)) for (const type of DOC_CATALOG[cat]) { const d = cur.find((x) => x.doc_type === type); reqs.push({ category: cat, doc_type: type, required: s.required_documents.includes(type), status: d ? d.effective_status : (s.required_documents.includes(type) ? 'Required' : 'Not Provided'), document_id: d ? d.id : null, expiry_date: d ? d.expiry_date : null }); }
  return { documents: docs, current: cur, requirements: reqs, compliance: (await assess([id]))[id] };
};
S.addDocument = async (id, b, files, user) => {
  K.need(user, 'driver.edit'); const d = await mustDriver(id); const f = K.pick(files, 'file'); if (!nz(b.doc_type)) invalid({ doc_type: 'Select a document type.' });
  if (!f) { invalid({ file: 'Choose a file to upload.' }); } let did;
  await tx(async (t) => { did = await S.attach({ driver_id: id }, b.doc_type, f, b, user, t); await audit(user, id, 'document', did, 'document_uploaded', b.doc_type, {}, t); await sync(id, t); }); return S.documents(id, user);
};
S.requestDocument = async (id, b, user) => { K.need(user, 'documents.approve'); await mustDriver(id); if (!catOf(b.doc_type)) invalid({ doc_type: 'Select a valid document type.' }); await notifyDriver(id, 'account', 'Document required', `Please upload your ${b.doc_type}.${nz(b.remarks) ? ' ' + b.remarks : ''}`); await audit(user, id, 'document', null, 'document_requested', b.doc_type); return { requested: b.doc_type }; };
S.markNotApplicable = async (id, b, user) => { K.need(user, 'documents.approve'); await mustDriver(id); if (!catOf(b.doc_type)) invalid({ doc_type: 'Select a valid document type.' }); if (!nz(b.remarks)) invalid({ remarks: 'Explain why this document is not applicable.' }); await tx(async (t) => { const cur = await one('SELECT id FROM driver_document_records WHERE driver_id = :d AND doc_type = :ty AND is_current = :t AND deleted_at IS NULL', { d: id, ty: b.doc_type, t: true }, t); if (cur) bad('A document of this type is already on record.', 409); const did = await insert('driver_document_records', { doc_no: await K.nextNo('DOC', 'driver_document_records', 'doc_no', t), driver_id: id, category: catOf(b.doc_type), doc_type: b.doc_type, status: 'Not Applicable', remarks: b.remarks, verified_by: user.id, verified_at: ts(), uploaded_by: user.id }, t); await audit(user, id, 'document', did, 'document_not_applicable', b.doc_type, {}, t); await sync(id, t); }); return S.documents(id, user); };
S.getDocument = async (did, user) => { const x = (await docRows('x.id = :id', { id: did }, user))[0]; if (!x) bad('Document not found.', 404); if (x.restricted) bad('You do not have permission to view identity documents.', 403); x.history = await q('SELECT * FROM driver_document_verifications WHERE document_id = :id ORDER BY id DESC', { id: did }); x.versions = await q('SELECT id, doc_no, version, status, filename, created_at FROM driver_document_records WHERE driver_id = :d AND doc_type = :t AND deleted_at IS NULL ORDER BY version DESC', { d: x.driver_id, t: x.doc_type }); return x; };
S.updateDocument = async (did, b, files, user) => {
  K.need(user, 'driver.edit'); const x = await one('SELECT * FROM driver_document_records WHERE id = :id AND deleted_at IS NULL', { id: did }); if (!x) bad('Document not found.', 404); if (!x.is_current) bad('Previous versions are preserved and cannot be edited.', 409);
  if (x.category === 'Identity' && !K.can(user, 'documents.identity')) bad('You do not have permission to change identity documents.', 403);
  const f = K.pick(files, 'file'); const m = { ...x, issue_date: ymd(x.issue_date), expiry_date: ymd(x.expiry_date), ...b }; docFields(x.doc_type, m);
  let newId = did;
  await tx(async (t) => {
    if (f) { newId = await S.attach({ driver_id: x.driver_id, application_id: x.application_id }, x.doc_type, f, m, user, t); } // replacement → new version, old kept
    else { const row = {}; for (const k of ['doc_number', 'authority', 'issue_date', 'expiry_date', 'remarks']) if (b[k] !== undefined) row[k] = nz(b[k]); const df = K.diff(x, { ...x, ...row }, Object.keys(row)); if (df.changed) { if (x.status === 'Verified') { row.status = 'Under Review'; row.verified_by = null; row.verified_at = null; } await update('driver_document_records', did, row, t); await insert('driver_document_verifications', { document_id: did, driver_id: x.driver_id, action: 'edited', from_status: x.status, to_status: row.status || x.status, remarks: 'Details edited', user_id: user.id, user_name: user.name }, t); await audit(user, x.driver_id, 'document', did, 'document_edited', x.doc_type, df, t); } }
    if (x.driver_id) await sync(x.driver_id, t);
  }); return S.getDocument(newId, user);
};
S.documentAction = async (did, action, b, user) => {
  K.need(user, 'documents.approve'); const x = await one('SELECT * FROM driver_document_records WHERE id = :id AND deleted_at IS NULL', { id: did }); if (!x) bad('Document not found.', 404); if (!x.is_current) bad('Only the current version can be actioned.', 409);
  if (x.category === 'Identity' && !K.can(user, 'documents.identity')) bad('You do not have permission to review identity documents.', 403);
  const to = { verify: 'Verified', reject: 'Rejected', 'request-correction': 'Pending Upload', review: 'Under Review' }[action]; if (!to) bad('Unknown action.', 404);
  if (!['Uploaded', 'Under Review', 'Verified', 'Rejected', 'Pending Upload'].includes(x.status) || (x.status === 'Pending Upload' && action !== 'review')) bad(`A document that is ${x.status} cannot be ${action === 'verify' ? 'verified' : action + 'ed'}.`, 409);
  if (action === 'verify') { if (!x.path) bad('No file has been uploaded for this document.', 422); if (x.expiry_date && ymd(x.expiry_date) < today()) bad('An expired document cannot be verified.', 422); if (x.status === 'Verified') bad('Document is already verified.', 409); }
  if (['reject', 'request-correction'].includes(action) && !nz(b.remarks)) invalid({ remarks: 'Remarks are required.' });
  await tx(async (t) => { await update('driver_document_records', did, { status: to, remarks: nz(b.remarks) || x.remarks, verified_by: user.id, verified_at: ts() }, t); await insert('driver_document_verifications', { document_id: did, driver_id: x.driver_id, action: action.replace('-', '_'), from_status: x.status, to_status: to, remarks: nz(b.remarks), user_id: user.id, user_name: user.name }, t); await audit(user, x.driver_id, 'document', did, 'document_' + action.replace('-', '_'), `${x.doc_type}: ${x.status} → ${to}`, {}, t); if (x.driver_id) await sync(x.driver_id, t); });
  if (x.driver_id) {
    const PA = require('../PartnerAppAdmin'); const lbl = PA.humanize(x.doc_type); const st = action === 'verify' ? 'verified' : action === 'reject' ? 'rejected' : 'update'; const ttl = 'Document ' + st; const body = `${lbl}${action === 'verify' ? ' was verified.' : ': ' + (b.remarks || 'under review')}`;
    const evt = { type: 'driver', entity: 'driver_document', id: did, status: st };
    await notifyDriver(x.driver_id, 'account', ttl, body, { event: 'driver', entity: 'driver_document', entity_id: did, entity_status: st, scope: 'driver_document', ref_id: did, ref: `driver_document:${did}` });
    const [dr] = await q('SELECT transporter_id, name FROM drivers WHERE id = :d', { d: x.driver_id }).catch(() => []);
    if (dr && dr.transporter_id) await PA.pushEvent(dr.transporter_id, evt, ttl, `${dr.name || 'Driver'}: ${body}`).catch(() => {});
  }
  if (x.driver_id && (action === 'verify' || action === 'reject')) { const AS = require('./AppSync'); const k = Object.keys(AS.DOC_MAP).find((t) => AS.DOC_MAP[t] === x.doc_type); if (k) await closeAppReviews(x.driver_id, { type: k }, action === 'verify' ? 'approved' : 'rejected'); }
  let licenceNote = null;
  if (x.doc_type === 'Driving Licence' && x.driver_id) {   // one verification: the licence record follows the licence document
    const lq = () => one('SELECT id, status, front_path, expiry_date FROM driver_licences WHERE driver_id = :d AND is_current = :t AND deleted_at IS NULL ORDER BY id DESC', { d: x.driver_id, t: true });
    try {
      const L = await lq();
      if (L && action === 'verify' && L.status !== 'Verified' && !L.front_path) licenceNote = `The licence record is still ${L.status}: a front image is required.`;
      else if (L && L.status !== to && !(action === 'verify' && L.status === 'Verified')) await S.licenceAction(L.id, action, { ...(b || {}), source: (b || {}).source || 'Manual Document Review' }, user);
    } catch (e) {   // licenceAction refused: a verified licence document still verifies a licence record that has its front image
      if (action === 'verify') {
        await K.run("UPDATE driver_licences SET status = 'Verified', verified_by = :u, verified_at = :n, updated_at = :n WHERE driver_id = :d AND is_current = :t AND deleted_at IS NULL AND front_path IS NOT NULL AND status IN ('Pending', 'Under Review', 'Unverified', 'Not Verified')", { u: user.id, n: new Date(), d: x.driver_id, t: true }).catch(() => {});
        const L2 = await lq().catch(() => null);
        if (L2 && L2.status !== 'Verified') licenceNote = `The licence record is still ${L2.status}: ${e.message || 'it could not be verified'}`;
      } else console.warn('[driver] licence follow-up failed:', e.message);
    }
  }
  const outDoc = await S.getDocument(did, user); if (licenceNote) outDoc.licence_note = licenceNote;
  return outDoc;
};
S.documentFile = async (did, user) => { const x = await one('SELECT * FROM driver_document_records WHERE id = :id AND deleted_at IS NULL', { id: did }); if (!x || !x.path) bad('Document not found.', 404); if (x.category === 'Identity' && !K.can(user, 'documents.identity')) bad('You do not have permission to view identity documents.', 403); await audit(user, x.driver_id, 'document', did, 'document_downloaded', x.doc_type); return { x, file: K.filePath(x.path) }; };
S.docList = async (qs, user) => { const w = ['1=1']; const r = {}; if (qs.status) { /* filtered after effective-status calc */ } if (qs.category) { w.push('x.category = :c'); r.c = qs.category; } if (qs.driver_id) { w.push('x.driver_id = :d'); r.d = num(qs.driver_id); } let all = (await docRows(`x.is_current = :cur AND x.driver_id IS NOT NULL AND ${w.join(' AND ')}`, { ...r, cur: true }, user)); const names = Object.fromEntries((await q('SELECT id, code, name FROM drivers')).map((d) => [d.id, d])); all = all.map((x) => ({ ...x, driver_code: (names[x.driver_id] || {}).code, driver_name: (names[x.driver_id] || {}).name })); if (qs.search) { const s = String(qs.search).toLowerCase(); all = all.filter((x) => [x.doc_type, x.driver_name, x.driver_code, x.doc_no].some((v) => String(v || '').toLowerCase().includes(s))); } const counts = {}; all.forEach((x) => { counts[x.effective_status] = (counts[x.effective_status] || 0) + 1; }); if (qs.status) all = all.filter((x) => x.effective_status === qs.status); if (qs.expiring) all = all.filter((x) => x.days_left != null && x.days_left >= 0 && x.days_left <= num(qs.expiring)); K.sortRows(all, qs, ['driver_name', 'doc_type', 'expiry_date', 'effective_status', 'category'], 'expiry_date'); return { ...K.pageOf(all, qs, 10), counts }; };

/** Persist expiries and send expiry notifications (licences & documents). Idempotent per day. */
S.sweep = async (user) => {
  const s = await K.settings(); const out = { licences_expired: 0, licences_expiring: 0, documents_expired: 0, documents_expiring: 0, notified: 0 };
  const lic = await q('SELECT l.*, d.email FROM driver_licences l JOIN drivers d ON d.id = l.driver_id WHERE l.is_current = :t AND l.deleted_at IS NULL AND d.deleted_at IS NULL', { t: true });
  for (const l of lic) { const days = Math.ceil((new Date(ymd(l.expiry_date)) - new Date(today())) / 864e5);
    if (days < 0 && !['Expired', 'Rejected'].includes(l.status)) { await tx(async (t) => { await update('driver_licences', l.id, { status: 'Expired' }, t); await insert('driver_licence_verifications', { licence_id: l.id, driver_id: l.driver_id, action: 'expired', from_status: l.status, to_status: 'Expired', remarks: 'Licence expiry date passed', user_name: 'System' }, t); await audit(null, l.driver_id, 'licence', l.id, 'licence_expired', l.licence_no, {}, t); await sync(l.driver_id, t); }); await notifyDriver(l.driver_id, 'account', 'Licence expired', `Your driving licence ${l.licence_no} has expired. Upload a renewed licence.`); out.licences_expired++; out.notified++; }
    else if (days >= 0 && days <= s.licence_alert_days && l.status === 'Verified') { const sent = await one("SELECT id FROM driver_audit_logs WHERE entity = 'licence' AND entity_id = :i AND action = 'licence_expiry_alert' AND created_at >= :d", { i: l.id, d: K.addDays(-7) }); if (!sent) { await notifyDriver(l.driver_id, 'account', 'Licence expiring soon', `Your driving licence expires in ${days} day(s) (${ymd(l.expiry_date)}).`); await audit(null, l.driver_id, 'licence', l.id, 'licence_expiry_alert', `${days} days left`); out.licences_expiring++; out.notified++; } } }
  const docs = await q('SELECT * FROM driver_document_records WHERE is_current = :t AND deleted_at IS NULL AND driver_id IS NOT NULL AND expiry_date IS NOT NULL', { t: true });
  for (const x of docs) { const days = Math.ceil((new Date(ymd(x.expiry_date)) - new Date(today())) / 864e5);
    if (days < 0 && ['Verified', 'Uploaded', 'Under Review'].includes(x.status)) { await tx(async (t) => { await update('driver_document_records', x.id, { status: 'Expired' }, t); await insert('driver_document_verifications', { document_id: x.id, driver_id: x.driver_id, action: 'expired', from_status: x.status, to_status: 'Expired', remarks: 'Expiry date passed', user_name: 'System' }, t); await audit(null, x.driver_id, 'document', x.id, 'document_expired', x.doc_type, {}, t); await sync(x.driver_id, t); }); await notifyDriver(x.driver_id, 'account', 'Document expired', `Your ${x.doc_type} has expired. Upload a renewed copy.`); out.documents_expired++; out.notified++; }
    else if (days >= 0 && days <= s.document_alert_days && x.status === 'Verified' && !x.expiry_notified_at) { await update('driver_document_records', x.id, { expiry_notified_at: ts() }); await notifyDriver(x.driver_id, 'account', 'Document expiring soon', `Your ${x.doc_type} expires in ${days} day(s).`); await audit(null, x.driver_id, 'document', x.id, 'document_expiry_alert', `${days} days left`); out.documents_expiring++; out.notified++; } }
  out.status_rechecked = await S.reconcileStale().catch(() => 0);
  if (user) await audit(user, null, 'system', null, 'expiry_sweep', JSON.stringify(out)); return out;
};

/** Demotes drivers whose stored status says "working" although the current rules make them ineligible, and takes them offline in the app. Run before eligible-driver and assignment calls so drivers who never open the app do not keep a stale "Available". */
S.reconcileStale = async () => {
  const rows = await q("SELECT id FROM drivers WHERE deleted_at IS NULL AND (status IN ('Available','Off Duty','Active','Unavailable') OR (status = 'Assigned' AND id NOT IN (SELECT ref_id FROM dispatch_assignments WHERE kind = 'Driver' AND active = :t AND ref_id IS NOT NULL)))", { t: true });
  if (!rows.length) return 0; const A = await assess(rows.map((x) => x.id)); let n = 0;
  for (const x of rows) {
    if (A[x.id] && !A[x.id].eligible) { await run("UPDATE drivers SET status = 'Under Review' WHERE id = :i", { i: x.id }); n++; for (const r of await q("SELECT id, data FROM driver_records WHERE driver_id = :i AND kind = 'availability'", { i: x.id }).catch(() => [])) { try { const dd = typeof r.data === 'string' ? JSON.parse(r.data) : (r.data || {}); if (dd.online) await run('UPDATE driver_records SET data = :x, updated_at = :t WHERE id = :i', { x: JSON.stringify({ ...dd, online: false }), t: ts(), i: r.id }); } catch (e) { /* ignore */ } } }
  }
  return n;
};
/** One-time / repeatable: closes open app submissions whose licence or document is already Verified in the driver module. */
S.closeVerifiedReviews = async () => {
  const ids = (await q("SELECT DISTINCT driver_id FROM driver_records WHERE status = 'pending_review' AND driver_id IS NOT NULL")).map((x) => x.driver_id); let n = 0;
  const AS = require('./AppSync');
  for (const id of ids) {
    const A = (await assess([id]))[id]; if (!A) continue;
    const docs = await q("SELECT doc_type FROM driver_document_records WHERE driver_id = :d AND is_current = :t AND status = 'Verified' AND deleted_at IS NULL", { d: id, t: true });
    if (A.licence_status === 'Verified') await closeAppReviews(id, { licence: true }, 'approved');
    for (const x of docs) { const k = Object.keys(AS.DOC_MAP).find((t) => AS.DOC_MAP[t] === x.doc_type); if (k) await closeAppReviews(id, { type: k }, 'approved'); }
    await closeAppReviews(id, { type: '__none__' }, 'approved'); n++;
  }
  return n;
};
module.exports = S;
