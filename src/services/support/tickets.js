'use strict';
/** Customer / transporter / driver support tickets in one table (tickets, party_type). Messages, internal notes, SLA, assignment, escalation hooks, resolution, reopen, feedback. */
const K = require('./kit');
const { q, one, ins, upd, tx, err, s, D, pageOf, pick, can, need, A, log, notifyParty } = K;

const CATS = {
  customer: ['Booking Issues', 'Quotation Issues', 'Payment Issues', 'Invoice Issues', 'Shipment Tracking', 'Pickup Delays', 'Delivery Delays', 'Missing Shipment', 'Damaged Shipment', 'Customs Issues', 'Documentation Issues', 'Account Issues', 'General Enquiry', 'Other'],
  transporter: ['Vehicle Allocation Issues', 'Driver Allocation Issues', 'Booking Assignment Issues', 'Payment and Settlement Issues', 'Contract Issues', 'Commission Issues', 'Route Problems', 'Pickup Delays', 'Delivery Delays', 'Documentation Issues', 'Operational Disputes', 'General Enquiry', 'Booking Issues', 'Shipment Assignment', 'Pickup Problems', 'Delivery Problems', 'Payment Issues', 'Invoice Issues', 'Operational Issues', 'Service Disputes'],
  driver: ['App Login Issues', 'GPS and Location Issues', 'Vehicle Issues', 'Trip Assignment Issues', 'Payment Issues', 'Allowance Issues', 'Fuel Issues', 'Route Issues', 'Accident Reporting', 'Emergency Assistance', 'Delivery Issues', 'General Support', 'App/Login Issues', 'Pickup Problems', 'Delivery Problems', 'Vehicle Problems', 'Route Problems', 'Shipment Documentation', 'Accident/Incident Reporting', 'Other Issues'],
};
/** Short codes the mobile apps already send, mapped onto the unified categories. */
const CODES = {
  customer: { booking: 'Booking Issues', quotation: 'Quotation Issues', payment: 'Payment Issues', invoice: 'Invoice Issues', tracking: 'Shipment Tracking', pickup: 'Pickup Delays', delivery: 'Delivery Delays', missing: 'Missing Shipment', damaged: 'Damaged Shipment', customs: 'Customs Issues', documentation: 'Documentation Issues', account: 'Account Issues', general: 'General Enquiry', other: 'Other' },
  transporter: { trip: 'Route Problems', payment: 'Payment and Settlement Issues', vehicle: 'Vehicle Allocation Issues', driver: 'Driver Allocation Issues', booking: 'Booking Assignment Issues', contract: 'Contract Issues', commission: 'Commission Issues', route: 'Route Problems', pickup: 'Pickup Delays', delivery: 'Delivery Delays', documents: 'Documentation Issues', dispute: 'Operational Disputes', app: 'General Enquiry', account: 'General Enquiry', other: 'General Enquiry', general: 'General Enquiry' },
  driver: { trip: 'Trip Assignment Issues', payment: 'Payment Issues', vehicle: 'Vehicle Issues', app: 'App Login Issues', login: 'App Login Issues', gps: 'GPS and Location Issues', allowance: 'Allowance Issues', fuel: 'Fuel Issues', route: 'Route Issues', accident: 'Accident Reporting', emergency: 'Emergency Assistance', delivery: 'Delivery Issues', account: 'General Support', other: 'General Support', general: 'General Support' },
};
const EMERGENCY = ['Emergency Assistance', 'Accident Reporting', 'Accident/Incident Reporting'];
const STATUSES = ['New', 'Open', 'Assigned', 'In Progress', 'Pending Customer Response', 'Pending Internal Response', 'Resolved', 'Closed', 'Reopened'];
const PRIORITIES = ['Low', 'Medium', 'High', 'Urgent'];
const SOURCES = ['App', 'Phone', 'Email', 'WhatsApp', 'Walk-in', 'Web', 'Admin'];
const CONTACT = ['Phone', 'Email', 'SMS', 'WhatsApp', 'App'];
const DEPARTMENTS = ['Customer Support', 'Operations', 'Fleet', 'Finance', 'Customs & Documentation', 'Emergency Response', 'Management'];
const PENDING = ['Pending Customer Response', 'Pending Internal Response'];
const ACTIVE = ['New', 'Open', 'Assigned', 'In Progress', 'Pending Customer Response', 'Pending Internal Response', 'Reopened'];
const NEXT = {
  New: ['Open', 'Assigned', 'In Progress', ...PENDING], Open: ['Assigned', 'In Progress', ...PENDING], Assigned: ['Open', 'In Progress', ...PENDING], 'In Progress': ['Assigned', 'Open', ...PENDING],
  'Pending Customer Response': ['Open', 'Assigned', 'In Progress', 'Pending Internal Response'], 'Pending Internal Response': ['Open', 'Assigned', 'In Progress', 'Pending Customer Response'], Reopened: ['Open', 'Assigned', 'In Progress', ...PENDING], Resolved: [], Closed: [],
};
const PREFIX = { customer: 'CT', transporter: 'TT', driver: 'DT' };
const PARTY_COL = { customer: 'customer_id', transporter: 'transporter_id', driver: 'driver_id' };
const PARTY_TABLE = { customer: 'customers', transporter: 'transporters', driver: 'drivers' };

function category(party, v) {
  const t = s(v); if (!t) throw err(422, 'The category is required.', { category: 'Required.' });
  const hit = CATS[party].find((c) => c.toLowerCase() === t.toLowerCase()) || CODES[party][t.toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_|_$/g, '')] || CODES[party][t.toLowerCase()];
  if (!hit) throw err(422, 'Unknown ticket category.', { category: `Choose one of: ${CATS[party].join(', ')}.` });
  return hit;
}

const SEL = `SELECT t.*, c.name customer_name, c.code customer_code, c.customer_type, c.email customer_email, c.phone customer_phone, c.country customer_country, c.state customer_state, c.city customer_city,
 tr.name transporter_name, tr.contact_person transporter_contact, tr.email transporter_email, tr.phone transporter_phone, d.name driver_name, d.phone driver_phone, u.name assignee_name, br.name branch_name,
 sh.number shipment_number, bk.number booking_number, inv.number invoice_number, v.plate vehicle_plate
 FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id LEFT JOIN transporters tr ON tr.id = t.transporter_id LEFT JOIN drivers d ON d.id = t.driver_id LEFT JOIN users u ON u.id = t.assignee_id
 LEFT JOIN branches br ON br.id = t.branch_id LEFT JOIN shipments sh ON sh.id = t.shipment_id LEFT JOIN bookings bk ON bk.id = t.booking_id LEFT JOIN invoices inv ON inv.id = t.invoice_id LEFT JOIN vehicles v ON v.id = t.vehicle_id`;

const decorate = (r) => { const due = D(r.due_at); const active = ACTIVE.includes(r.status); return { ...r, is_emergency: !!Number(r.is_emergency), active, overdue: !!(active && due && due.getTime() < Date.now()), party_name: r.party_type === 'driver' ? r.driver_name : r.party_type === 'transporter' ? r.transporter_name : r.customer_name }; };

/* ── references: every link must belong to the party (no unrelated shipments / bookings) ── */
async function byRef(table, id, ref, where, r) {
  const i = parseInt(id, 10) || 0; const n = s(ref); if (!i && !n) return null;
  const col = table === 'vehicles' ? 'plate' : (table === 'drivers' ? 'code' : 'number');
  const row = await one(`SELECT * FROM ${table} WHERE ${i ? 'id = :i' : `${col} = :n`} AND deleted_at IS NULL ${where || ''}`, { i, n, ...r });
  return row || false;   // false = given but not found / not yours
}
async function links(party, P, b) {
  const o = {}; const bad = (f, m) => { throw err(422, m, { [f]: m }); };
  const mine = { customer: { bk: ' AND customer_id = :p', sh: ' AND customer_id = :p', inv: ' AND customer_id = :p' },
    transporter: { sh: ' AND (transporter_id = :p OR id IN (SELECT shipment_id FROM dispatches WHERE transporter_id = :p))', bk: ' AND id IN (SELECT booking_id FROM shipments WHERE booking_id IS NOT NULL AND (transporter_id = :p OR id IN (SELECT shipment_id FROM dispatches WHERE transporter_id = :p)))', veh: ' AND transporter_id = :p', drv: ' AND transporter_id = :p' },
    driver: { sh: ' AND (driver_id = :p OR id IN (SELECT shipment_id FROM dispatches WHERE driver_id = :p))', bk: ' AND id IN (SELECT booking_id FROM shipments WHERE booking_id IS NOT NULL AND (driver_id = :p OR id IN (SELECT shipment_id FROM dispatches WHERE driver_id = :p)))', veh: ' AND (id IN (SELECT vehicle_id FROM dispatches WHERE driver_id = :p) OR id IN (SELECT vehicle_id FROM drivers WHERE id = :p AND vehicle_id IS NOT NULL))' } }[party];
  const r = { p: P.id };
  let sh = await byRef('shipments', b.shipment_id, b.shipment_ref || b.shipment_number, mine.sh, r); if (sh === false) bad('shipment_id', 'That shipment was not found or is not linked to this account.');
  let bk = await byRef('bookings', b.booking_id, b.booking_ref || b.booking_number, mine.bk, r); if (bk === false) bad('booking_id', 'That booking was not found or is not linked to this account.');
  if (sh && bk && sh.booking_id && Number(sh.booking_id) !== Number(bk.id)) bad('booking_id', 'The booking and shipment do not belong together.');
  if (sh && !bk && sh.booking_id) bk = await one('SELECT * FROM bookings WHERE id = :i', { i: sh.booking_id });
  if (party === 'customer') { const inv = await byRef('invoices', b.invoice_id, b.invoice_ref || b.invoice_number, mine.inv, r); if (inv === false) bad('invoice_id', 'That invoice was not found for this customer.'); if (inv) o.invoice_id = inv.id; }
  if (party !== 'customer') {
    const v = await byRef('vehicles', b.vehicle_id, b.vehicle_ref || b.vehicle_plate, mine.veh, r); if (v === false) bad('vehicle_id', 'That vehicle is not linked to this account.'); if (v) o.vehicle_id = v.id;
  }
  if (party === 'transporter') { const d = await byRef('drivers', b.driver_ref_id || b.linked_driver_id, b.driver_ref, mine.drv, r); if (d === false) bad('driver_ref_id', 'That driver does not belong to this transporter.'); if (d) o.driver_ref = d.id; }
  if (party === 'driver' && (b.dispatch_id || b.trip_id || b.assignment_id)) {
    const dp = await one('SELECT * FROM dispatches WHERE id = :i AND driver_id = :p', { i: parseInt(b.dispatch_id || b.trip_id || b.assignment_id, 10) || 0, p: P.id }); if (!dp) bad('dispatch_id', 'That trip does not belong to this driver.');
    o.dispatch_id = dp.id; if (!sh) sh = await one('SELECT * FROM shipments WHERE id = :i', { i: dp.shipment_id }); if (!o.vehicle_id && dp.vehicle_id) o.vehicle_id = dp.vehicle_id; if (sh && !bk && sh.booking_id) bk = await one('SELECT * FROM bookings WHERE id = :i', { i: sh.booking_id });
  }
  if (sh) o.shipment_id = sh.id; if (bk) o.booking_id = bk.id;
  if (party === 'customer' && sh) o.customer_id = sh.customer_id;
  return o;
}
async function loadParty(party, b, o) {
  if (o.partyRow) return o.partyRow;
  const key = PARTY_COL[party]; const id = parseInt(b[key], 10);
  if (!id) throw err(422, `Select the ${party}.`, { [key]: 'Required.' });
  const row = await one(`SELECT * FROM ${PARTY_TABLE[party]} WHERE id = :i AND deleted_at IS NULL`, { i: id });
  if (!row) throw err(422, `The selected ${party} was not found.`, { [key]: 'Not found.' }); return row;
}
async function agent(id) {
  const u = await one('SELECT id, name, role, is_active FROM users WHERE id = :i', { i: parseInt(id, 10) || 0 });
  if (!u || !Number(u.is_active) || !K.ROLE[u.role]) throw err(422, 'Choose an active staff member who has a support, operations or finance role.', { assignee_id: 'Invalid.' });
  return u;
}

/* ── create ── */
async function create(party, b, actor, o = {}) {
  if (!CATS[party]) throw err(404, 'Unknown ticket type.');
  const P = await loadParty(party, b, o); const subject = s(b.subject); const description = s(b.description || b.message);
  const errs = {};
  if (!subject || subject.length < 3) errs.subject = 'The subject must be at least 3 characters.'; if (!description) errs.description = 'The description is required.';
  if (Object.keys(errs).length) throw err(422, 'The given data was invalid.', errs);
  const cat = category(party, b.category || (party === 'customer' ? 'General Enquiry' : null));
  const emergency = !!(b.is_emergency === true || b.is_emergency === 'true' || b.is_emergency === 1 || (party === 'driver' && EMERGENCY.includes(cat)));
  const priority = emergency ? 'Urgent' : pick(b.priority, 'Priority', PRIORITIES, 'Medium');
  const lk = await links(party, P, b);
  if (party === 'customer' && !lk.customer_id) lk.customer_id = P.id;
  if (lk.customer_id && party === 'customer' && Number(lk.customer_id) !== Number(P.id)) throw err(422, 'The shipment belongs to a different customer.', { shipment_id: 'Mismatch.' });
  const assignee = b.assignee_id && !o.app ? await agent(b.assignee_id) : null;
  if (assignee) need(actor.user || {}, 'ticket_assign');
  const branch = parseInt(b.branch_id, 10) || P.branch_id || (actor.user && actor.user.branch_id) || null;
  if (b.branch_id && !(await one('SELECT id FROM branches WHERE id = :i', { i: branch }))) throw err(422, 'Branch not found.', { branch_id: 'Not found.' });
  const incident = b.incident_at || b.incident_date ? D(b.incident_at || b.incident_date) : null; if ((b.incident_at || b.incident_date) && !incident) throw err(422, 'The incident date is not valid.', { incident_at: 'Invalid.' });
  if (incident && incident.getTime() > Date.now() + 60000) throw err(422, 'The incident date cannot be in the future.', { incident_at: 'In the future.' });
  const created = new Date(); const sla = await K.slaFor({ party_type: party, category: cat, priority, branch_id: branch }, created);
  const channel = o.channel || pick(b.source || b.channel, 'Source', SOURCES, 'Admin');
  const contact = pick(b.contact_method || b.preferred_contact_method, 'Contact method', CONTACT, null);
  const name = party === 'transporter' ? (P.company_name || P.name) : P.name;
  const rid = await tx(async (t) => {
    const id = await K.newRow('tickets', PREFIX[party], {
      subject: subject.slice(0, 255), requester: String(b.contact_person || name || '').slice(0, 120), priority, assignee_id: assignee ? assignee.id : null, status: o.status || (assignee ? 'Assigned' : 'New'), customer_id: party === 'customer' ? P.id : (lk.customer_id || null),
      shipment_id: lk.shipment_id || null, channel, party_type: party, transporter_id: party === 'transporter' ? P.id : null, driver_id: party === 'driver' ? P.id : null, vehicle_id: lk.vehicle_id || null, booking_id: lk.booking_id || null, invoice_id: lk.invoice_id || null, dispatch_id: lk.dispatch_id || null, branch_id: branch,
      category: cat, subcategory: s(b.subcategory || b.code) && String(s(b.subcategory || b.code)).slice(0, 80), description, department: emergency ? 'Emergency Response' : (s(b.department) && pick(b.department, 'Department', DEPARTMENTS)), contact_person: s(b.contact_person) && String(s(b.contact_person)).slice(0, 120),
      requester_email: P.email || null, requester_phone: P.phone || null, contact_method: contact, contract_ref: s(b.contract_ref) && String(s(b.contract_ref)).slice(0, 60), incident_at: incident, incident_location: s(b.incident_location) && String(s(b.incident_location)).slice(0, 200), is_emergency: emergency,
      sla_policy_id: sla.policy ? sla.policy.id : null, first_response_due_at: sla.first_response_due_at, due_at: sla.due_at, escalation_level: 1, created_by: actor.id || null,
    }, t);
    if (o.firstMessage) await ins('ticket_messages', { ticket_id: id, sender: party === 'customer' ? 'customer' : party, body: String(o.firstMessage).slice(0, 4000), visibility: 'public', party_type: party, author_name: name }, t);
    await log('ticket', id, 'created', { actor, to: o.status || (assignee ? 'Assigned' : 'New'), detail: `${party} ticket opened via ${channel}${emergency ? ' (EMERGENCY)' : ''}`, visibility: 'public' }, t);
    if (assignee) await log('ticket', id, 'assigned', { actor, detail: `Assigned to ${assignee.name}`, meta: { to: assignee.id } }, t);
    if (o.files && o.files.length) { await K.saveFiles(o.files, { entity: 'ticket', id, uploader: actor, visibility: 'public', optional: true }, t); await log('ticket', id, 'attachment_added', { actor, detail: `${o.files.length} file(s) attached`, visibility: 'public' }, t); }
    return id;
  });
  if (emergency) await require('./cases').autoEscalate('ticket', rid, `Emergency reported by ${party}: ${cat}`, (await K.settings()).emergencyLevel).catch(() => {});
  if (actor.type === 'staff') await notifyParty({ party_type: party, customer_id: party === 'customer' ? P.id : null, driver_id: party === 'driver' ? P.id : null, transporter_id: party === 'transporter' ? P.id : null }, 'ticket_created', 'Support ticket opened', `Ticket ${(await one('SELECT number FROM tickets WHERE id = :i', { i: rid })).number}: ${subject}`, { ticket_id: rid, kind: 'ticket' });
  return get(rid, actor.user);
}

/* ── read ── */
async function row(id, u) {
  const sc = K.scopeSql(u, 't', ['assignee_id', 'created_by']);
  const r = await one(`${SEL} WHERE t.id = :i AND t.deleted_at IS NULL${sc.sql}`, { i: parseInt(id, 10) || 0, ...sc.r });
  if (!r) throw err(404, 'Ticket not found.'); return decorate(r);
}
async function get(id, u, { party } = {}) {
  const t = await row(id, u); if (party && t.party_type !== party) throw err(404, 'Ticket not found.');
  const messages = await q('SELECT id, sender, party_type, body, visibility, user_id, author_name, created_at FROM ticket_messages WHERE ticket_id = :i ORDER BY id', { i: t.id });
  const esc = await q('SELECT e.*, tu.name to_name, fu.name from_name FROM support_escalations e LEFT JOIN users tu ON tu.id = e.to_user_id LEFT JOIN users fu ON fu.id = e.from_user_id WHERE e.ticket_id = :i ORDER BY e.id', { i: t.id });
  const sla = { policy: t.sla_policy_id ? await one('SELECT id, name, first_response_minutes, resolution_minutes, business_hours FROM support_sla_policies WHERE id = :i', { i: t.sla_policy_id }) : null, first_response_due_at: t.first_response_due_at, due_at: t.due_at, first_response_at: t.first_response_at, state: t.sla_state, overdue: t.overdue };
  return { ticket: t, messages, attachments: await K.attachmentsOf('ticket', t.id), activities: await K.activities('ticket', t.id), escalations: esc, sla, complaint: t.complaint_id ? await one('SELECT id, number, status FROM complaints WHERE id = :i', { i: t.complaint_id }) : null, claim: t.claim_id ? await one('SELECT id, number, status FROM claims WHERE id = :i', { i: t.claim_id }) : null, actions: actionsFor(t, u) };
}
/** What the current user may do next (drives the buttons in the admin UI). */
function actionsFor(t, u) {
  const a = []; const act = ACTIVE.includes(t.status);
  if (can(u, 'ticket_edit') && act) a.push('edit', 'priority', 'status', 'link', 'followup'); if (can(u, 'ticket_assign') && act) a.push('assign');
  if (can(u, 'ticket_reply') && act) a.push('reply', 'note', 'evidence'); if (can(u, 'escalation_manage') && act && t.escalation_level < 4) a.push('escalate');
  if (can(u, 'ticket_edit') && act) a.push('resolve'); if (can(u, 'ticket_close') && t.status === 'Resolved') a.push('close'); if (can(u, 'ticket_edit') && ['Resolved', 'Closed'].includes(t.status)) a.push('reopen');
  return a;
}
const FILTERS = { party_type: 't.party_type', status: 't.status', priority: 't.priority', category: 't.category', branch_id: 't.branch_id', assignee_id: 't.assignee_id', customer_id: 't.customer_id', transporter_id: 't.transporter_id', driver_id: 't.driver_id', shipment_id: 't.shipment_id', booking_id: 't.booking_id', sla_state: 't.sla_state', channel: 't.channel', department: 't.department' };
function where(qs, u, party) {
  const w = ['t.deleted_at IS NULL']; const r = {}; const sc = K.scopeSql(u, 't', ['assignee_id', 'created_by']); w.push('1=1' + sc.sql); Object.assign(r, sc.r);
  if (party) { w.push('t.party_type = :pt'); r.pt = party; }
  for (const [k, col] of Object.entries(FILTERS)) if (qs[k] !== undefined && qs[k] !== '' && !(k === 'party_type' && party)) { w.push(`${col} = :f_${k}`); r['f_' + k] = qs[k]; }
  if (qs.status_group === 'active') w.push(`t.status IN (${K.inList(ACTIVE)})`); if (qs.status_group === 'new') w.push("(t.status = 'New' OR (t.status = 'Open' AND t.assignee_id IS NULL AND t.first_response_at IS NULL))");
  if (qs.overdue === '1') { w.push(`t.status IN (${K.inList(ACTIVE)}) AND t.due_at < :now`); r.now = new Date(); }
  if (qs.escalated === '1') w.push('t.escalation_level > 1'); if (qs.unassigned === '1') w.push('t.assignee_id IS NULL'); if (qs.emergency === '1') w.push('t.is_emergency = :em') && (r.em = true);
  if (qs.from) { w.push('t.created_at >= :from'); r.from = new Date(qs.from + 'T00:00:00Z'); } if (qs.to) { w.push('t.created_at < :to'); r.to = new Date(new Date(qs.to + 'T00:00:00Z').getTime() + 86400000); }
  if (s(qs.q)) { w.push("(LOWER(t.number) LIKE :q OR LOWER(t.subject) LIKE :q OR LOWER(COALESCE(c.name,'')) LIKE :q OR LOWER(COALESCE(tr.name,'')) LIKE :q OR LOWER(COALESCE(d.name,'')) LIKE :q OR LOWER(COALESCE(sh.number,'')) LIKE :q OR LOWER(COALESCE(bk.number,'')) LIKE :q)"); r.q = `%${String(qs.q).toLowerCase().trim()}%`; }
  return { sql: w.join(' AND '), r };
}
const SORTS = { created_at: 't.created_at', due_at: 't.due_at', priority: "CASE t.priority WHEN 'Urgent' THEN 4 WHEN 'High' THEN 3 WHEN 'Medium' THEN 2 ELSE 1 END", status: 't.status', number: 't.number', updated_at: 't.updated_at' };
async function list(party, qs, u) {
  const { sql, r } = where(qs, u, party); const pg = pageOf(qs); const sort = SORTS[qs.sort] || 't.id'; const dir = String(qs.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const base = SEL.replace(/^SELECT t\.\*,/, 'SELECT t.*,'); const total = Number((await one(`SELECT COUNT(*) n FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id LEFT JOIN transporters tr ON tr.id = t.transporter_id LEFT JOIN drivers d ON d.id = t.driver_id LEFT JOIN shipments sh ON sh.id = t.shipment_id LEFT JOIN bookings bk ON bk.id = t.booking_id WHERE ${sql}`, r)).n);
  const items = (await q(`${base} WHERE ${sql} ORDER BY ${sort} ${dir}, t.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r)).map(decorate);
  return { items, meta: { page: pg.p, per_page: pg.per, total, last_page: Math.max(1, Math.ceil(total / pg.per)) } };
}

/* ── mutations ── */
async function mutate(id, u, fn, { party } = {}) {
  await row(id, u);   // scope + existence
  return tx(async (t) => {
    const cur = await K.U.lockRow('tickets', parseInt(id, 10), t); if (!cur || cur.deleted_at) throw err(404, 'Ticket not found.'); if (party && cur.party_type !== party) throw err(404, 'Ticket not found.');
    await fn(cur, t);
  });
}
const activeOnly = (t) => { if (!ACTIVE.includes(t.status)) throw err(409, `This ticket is ${t.status.toLowerCase()}. Reopen it before making changes.`); };

async function edit(id, b, u) {
  need(u, 'ticket_edit');
  await mutate(id, u, async (t0, t) => {
    activeOnly(t0); const set = {}; const party = t0.party_type; const ch = [];
    if (b.subject !== undefined) { const v = s(b.subject); if (!v || v.length < 3) throw err(422, 'The subject must be at least 3 characters.', { subject: 'Too short.' }); set.subject = v.slice(0, 255); }
    if (b.description !== undefined) { const v = s(b.description); if (!v) throw err(422, 'The description is required.', { description: 'Required.' }); set.description = v; }
    if (b.category !== undefined) set.category = category(party, b.category); if (b.subcategory !== undefined) set.subcategory = s(b.subcategory) && String(s(b.subcategory)).slice(0, 80);
    if (b.department !== undefined) set.department = s(b.department) ? pick(b.department, 'Department', DEPARTMENTS) : null; if (b.contact_method !== undefined) set.contact_method = s(b.contact_method) ? pick(b.contact_method, 'Contact method', CONTACT) : null;
    for (const f of ['contact_person', 'contract_ref', 'incident_location']) if (b[f] !== undefined) set[f] = s(b[f]) && String(s(b[f])).slice(0, 200);
    if (b.branch_id !== undefined) { if (b.branch_id && !(await one('SELECT id FROM branches WHERE id = :i', { i: b.branch_id }, t))) throw err(422, 'Branch not found.', { branch_id: 'Not found.' }); set.branch_id = b.branch_id || null; }
    if (['shipment_id', 'shipment_ref', 'booking_id', 'booking_ref', 'invoice_id', 'invoice_ref', 'vehicle_id', 'vehicle_ref', 'dispatch_id'].some((k) => b[k] !== undefined && b[k] !== '')) {
      const P = await one(`SELECT * FROM ${PARTY_TABLE[party]} WHERE id = :i`, { i: t0[PARTY_COL[party]] }, t); const lk = await links(party, P, { ...b });
      for (const k of ['shipment_id', 'booking_id', 'invoice_id', 'vehicle_id', 'dispatch_id']) if (lk[k] && Number(lk[k]) !== Number(t0[k])) { set[k] = lk[k]; ch.push(k); }
    }
    if (b.followup_at !== undefined) set.followup_at = b.followup_at ? K.D(b.followup_at) : null;
    if (!Object.keys(set).length) throw err(422, 'Nothing to update.');
    await upd('tickets', t0.id, set, t); await log('ticket', t0.id, 'edited', { actor: A(u), detail: `Updated: ${Object.keys(set).join(', ')}`, meta: { fields: Object.keys(set) } }, t);
  });
  return get(id, u);
}
async function setPriority(id, b, u) {
  need(u, 'ticket_edit'); const p = pick(b.priority, 'Priority', PRIORITIES);
  await mutate(id, u, async (t0, t) => {
    activeOnly(t0); if (p === t0.priority) return;
    const sla = await K.slaFor({ party_type: t0.party_type, category: t0.category, priority: p, branch_id: t0.branch_id }, D(t0.created_at) || new Date());
    await upd('tickets', t0.id, { priority: p, sla_policy_id: sla.policy ? sla.policy.id : null, due_at: sla.due_at, first_response_due_at: t0.first_response_at ? t0.first_response_due_at : sla.first_response_due_at }, t);
    await log('ticket', t0.id, 'priority_changed', { actor: A(u), detail: `Priority ${t0.priority} → ${p}; SLA recalculated`, visibility: 'public' }, t);
  }); return get(id, u);
}
async function setStatus(id, b, u) {
  need(u, 'ticket_edit'); const to = pick(b.status, 'Status', STATUSES);
  if (['Resolved', 'Closed', 'Reopened'].includes(to)) throw err(422, `Use the ${to === 'Resolved' ? 'resolve' : to === 'Closed' ? 'close' : 'reopen'} action to set ${to}.`, { status: 'Use the dedicated action.' });
  await mutate(id, u, async (t0, t) => {
    if (to === t0.status) return; activeOnly(t0); if (!(NEXT[t0.status] || []).includes(to)) throw err(409, `A ticket cannot move from ${t0.status} to ${to}.`);
    if (to === 'Assigned' && !t0.assignee_id) throw err(422, 'Assign an agent first.', { status: 'No assignee.' });
    await upd('tickets', t0.id, { status: to }, t); await log('ticket', t0.id, 'status_changed', { actor: A(u), from: t0.status, to, detail: s(b.note), visibility: 'public' }, t);
    await notifyParty(t0, 'ticket_status', 'Ticket status updated', `Ticket ${t0.number} is now ${to}.`, { ticket_id: t0.id, kind: 'ticket' });
  }); return get(id, u);
}
async function assign(id, b, u) {
  need(u, 'ticket_assign'); const ag = await agent(b.assignee_id);
  await mutate(id, u, async (t0, t) => {
    activeOnly(t0); if (Number(t0.assignee_id) === ag.id) throw err(409, 'The ticket is already assigned to that agent.');
    const prev = t0.assignee_id ? await one('SELECT name FROM users WHERE id = :i', { i: t0.assignee_id }, t) : null;
    const set = { assignee_id: ag.id }; if (['New', 'Open', 'Reopened'].includes(t0.status)) set.status = 'Assigned'; if (b.department) set.department = pick(b.department, 'Department', DEPARTMENTS);
    await upd('tickets', t0.id, set, t);
    await log('ticket', t0.id, prev ? 'reassigned' : 'assigned', { actor: A(u), from: t0.status, to: set.status || t0.status, detail: `${prev ? `Reassigned from ${prev.name} to` : 'Assigned to'} ${ag.name}${s(b.note) ? ` — ${s(b.note)}` : ''}`, meta: { from: t0.assignee_id, to: ag.id } }, t);
    await notifyParty(t0, 'ticket_assigned', 'Ticket assigned', `Your ticket ${t0.number} has been assigned to a support agent.`, { ticket_id: t0.id, kind: 'ticket' });
  }); return get(id, u);
}
/** Staff reply (public) or internal note (never shown to customers, drivers or transporters). */
async function reply(id, b, u, { internal = false } = {}) {
  need(u, 'ticket_reply'); const body = s(b.body || b.message); if (!body) throw err(422, 'The message is required.', { body: 'Required.' });
  let files = b._files || [];
  await mutate(id, u, async (t0, t) => {
    if (!internal && !ACTIVE.includes(t0.status)) throw err(409, `This ticket is ${t0.status.toLowerCase()}. Reopen it to reply.`);
    const mid = await ins('ticket_messages', { ticket_id: t0.id, sender: 'agent', body: body.slice(0, 4000), visibility: internal ? 'internal' : 'public', user_id: u.id, author_name: u.name, party_type: 'staff' }, t);
    if (files.length) await K.saveFiles(files, { entity: 'ticket', id: t0.id, uploader: A(u), visibility: internal ? 'internal' : 'public', message_id: mid }, t);
    if (!internal) {
      const set = {}; if (!t0.first_response_at) set.first_response_at = new Date(); if (['New', 'Open', 'Assigned', 'Reopened'].includes(t0.status)) set.status = 'In Progress';
      if (s(b.status)) { const to = pick(b.status, 'Status', PENDING.concat(['In Progress'])); set.status = to; }
      if (!t0.assignee_id && ['agent', 'support_agent', 'support_lead'].includes(K.roleOf(u))) set.assignee_id = u.id;
      await upd('tickets', t0.id, set, t);
      await log('ticket', t0.id, 'reply_sent', { actor: A(u), from: t0.status, to: set.status || t0.status, detail: body.slice(0, 300), visibility: 'public' }, t);
    } else await log('ticket', t0.id, 'note_added', { actor: A(u), detail: body.slice(0, 300) }, t);
    if (!internal) await notifyParty(t0, 'ticket_reply', 'New reply from support', `Ticket ${t0.number}: ${body.slice(0, 120)}`, { ticket_id: t0.id, kind: 'ticket' });
  }); return get(id, u);
}
async function evidence(id, files, kind, u) {
  need(u, 'ticket_reply');
  await mutate(id, u, async (t0, t) => { const r = await K.saveFiles(files, { entity: 'ticket', id: t0.id, kind: kind || 'evidence', uploader: A(u), visibility: 'public' }, t); await log('ticket', t0.id, 'attachment_added', { actor: A(u), detail: r.map((f) => f.filename).join(', '), visibility: 'public' }, t); });
  return get(id, u);
}
async function followup(id, b, u) {
  need(u, 'ticket_edit'); const at = D(b.followup_at); if (!at || at.getTime() < Date.now() - 60000) throw err(422, 'Choose a follow-up date and time in the future.', { followup_at: 'Invalid.' });
  await mutate(id, u, async (t0, t) => { activeOnly(t0); await upd('tickets', t0.id, { followup_at: at }, t); await log('ticket', t0.id, 'followup_scheduled', { actor: A(u), detail: `Follow-up on ${at.toISOString()}${s(b.note) ? ` — ${s(b.note)}` : ''}` }, t); });
  return get(id, u);
}
async function resolve(id, b, u) {
  need(u, 'ticket_edit'); const notes = s(b.resolution_notes || b.resolution); if (!notes || notes.length < 3) throw err(422, 'Record how the issue was resolved.', { resolution_notes: 'Required.' });
  await mutate(id, u, async (t0, t) => {
    if (!ACTIVE.includes(t0.status)) throw err(409, `This ticket is already ${t0.status.toLowerCase()}.`);
    const open = await one("SELECT number FROM support_escalations WHERE ticket_id = :i AND status IN ('Open','In Progress','Reopened') LIMIT 1", { i: t0.id }, t); if (open && !b.force) throw err(409, `Escalation ${open.number} is still open. Resolve it first (or resolve both from the escalation).`);
    const at = new Date(); const set = { status: 'Resolved', resolved_at: at, resolution_notes: notes, root_cause: s(b.root_cause) && String(s(b.root_cause)).slice(0, 255) }; if (!t0.first_response_at) set.first_response_at = at;
    if (D(t0.due_at) && D(t0.due_at).getTime() < at.getTime() && t0.sla_state !== 'breached') { set.sla_state = 'breached'; set.sla_breached_at = at; }
    await upd('tickets', t0.id, set, t); await log('ticket', t0.id, 'resolved', { actor: A(u), from: t0.status, to: 'Resolved', detail: notes.slice(0, 500), visibility: 'public' }, t);
    await notifyParty(t0, 'ticket_resolved', 'Ticket resolved', `Ticket ${t0.number} was resolved: ${notes.slice(0, 140)}`, { ticket_id: t0.id, kind: 'ticket' });
  }); return get(id, u);
}
async function close(id, b, u) {
  need(u, 'ticket_close');
  await mutate(id, u, async (t0, t) => {
    if (t0.status !== 'Resolved') throw err(409, 'Only a resolved ticket can be closed. Resolve it first.');
    await upd('tickets', t0.id, { status: 'Closed', closed_at: new Date(), closed_by: u.id }, t); await log('ticket', t0.id, 'closed', { actor: A(u), from: 'Resolved', to: 'Closed', detail: s(b.note), visibility: 'public' }, t);
    await notifyParty(t0, 'ticket_closed', 'Ticket closed', `Ticket ${t0.number} has been closed. Thank you.`, { ticket_id: t0.id, kind: 'ticket' });
  }); return get(id, u);
}
/** actor: staff user, or a party { type } reopening their own ticket within the configured window. */
async function reopen(id, b, actor, { party, P, u } = {}) {
  const staff = actor.type === 'staff'; if (!staff) await ownRow(party, P, id); if (staff) need(u, 'ticket_edit'); const reason = s(b.reason || b.note); if (!reason) throw err(422, 'Explain why the ticket is being reopened.', { reason: 'Required.' });
  await mutate(id, staff ? u : null, async (t0, t) => {
    if (!['Resolved', 'Closed'].includes(t0.status)) throw err(409, 'Only a resolved or closed ticket can be reopened.');
    const cfg = await K.settings(); const since = D(t0.closed_at || t0.resolved_at);
    if (!staff && since && Date.now() - since.getTime() > cfg.reopenDays * 86400000) throw err(409, `Tickets can only be reopened within ${cfg.reopenDays} days. Please open a new ticket.`);
    const sla = await K.slaFor({ party_type: t0.party_type, category: t0.category, priority: t0.priority, branch_id: t0.branch_id }, new Date());
    await upd('tickets', t0.id, { status: 'Reopened', resolved_at: null, closed_at: null, closed_by: null, reopened_count: Number(t0.reopened_count || 0) + 1, sla_state: 'ok', sla_warned_at: null, sla_breached_at: null, due_at: sla.due_at }, t);
    await log('ticket', t0.id, 'reopened', { actor, from: t0.status, to: 'Reopened', detail: reason, visibility: 'public' }, t);
  }, { party });
  return staff ? get(id, u) : null;
}
async function feedback(id, b, actor, party, P) {
  await ownRow(party, P, id);
  const score = Number(b.rating !== undefined ? b.rating : b.csat); if (!(score >= 1 && score <= 5)) throw err(422, 'The rating must be between 1 and 5.', { rating: 'Invalid.' });
  await mutate(id, null, async (t0, t) => {
    if (!['Resolved', 'Closed'].includes(t0.status)) throw err(409, 'Feedback can be given once the ticket is resolved.');
    await upd('tickets', t0.id, { csat: Math.round(score * 10) / 10, csat_comment: s(b.comment) && String(s(b.comment)).slice(0, 500) }, t); await log('ticket', t0.id, 'feedback', { actor, detail: `Rated ${score}/5${s(b.comment) ? `: ${String(s(b.comment)).slice(0, 200)}` : ''}`, visibility: 'public' }, t);
  }, { party });
}

/* ── party (mobile app) side: strictly own tickets, no internal notes ── */
async function ownRow(party, P, id) {
  const r = await one(`${SEL} WHERE t.id = :i AND t.deleted_at IS NULL AND t.party_type = :pt AND t.${PARTY_COL[party]} = :p`, { i: parseInt(id, 10) || 0, pt: party, p: P.id });
  if (!r) throw err(404, 'Ticket not found.'); return decorate(r);
}
async function appList(party, P, qs) {
  const pg = pageOf(qs, 20); const w = ['t.deleted_at IS NULL', 't.party_type = :pt', `t.${PARTY_COL[party]} = :p`]; const r = { pt: party, p: P.id };
  if (qs.status === 'closed') w.push("t.status IN ('Closed')"); else if (qs.status === 'open') w.push("t.status NOT IN ('Closed')"); else if (s(qs.status)) { w.push('t.status = :st'); r.st = qs.status; }
  const total = Number((await one(`SELECT COUNT(*) n FROM tickets t WHERE ${w.join(' AND ')}`, r)).n);
  const items = (await q(`${SEL} WHERE ${w.join(' AND ')} ORDER BY t.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r)).map(decorate);
  return { items, meta: { page: pg.p, per_page: pg.per, total, last_page: Math.max(1, Math.ceil(total / pg.per)) } };
}
async function appGet(party, P, id) {
  const t = await ownRow(party, P, id);
  return { ticket: t, messages: await q("SELECT id, sender, body, created_at FROM ticket_messages WHERE ticket_id = :i AND visibility = 'public' ORDER BY id", { i: t.id }), attachments: await K.attachmentsOf('ticket', t.id, { internal: false }), activities: await K.activities('ticket', t.id, { internal: false }) };
}
async function appReply(party, P, id, b, files) {
  const t = await ownRow(party, P, id); const body = s(b.body || b.message); if (!body && !(files && files.length)) throw err(422, 'The message field is required.', { message: 'Required.' });
  if (['Closed', 'Resolved'].includes(t.status)) throw err(409, `This ticket is ${t.status.toLowerCase()}; reopen it or open a new ticket.`, {}, 'CONFLICT');
  const who = { type: party, id: P.id, name: P.name };
  return tx(async (tr) => {
    const mid = await ins('ticket_messages', { ticket_id: t.id, sender: party, body: (body || '').slice(0, 4000), visibility: 'public', party_type: party, author_name: P.name }, tr);
    if (files && files.length) await K.saveFiles(files, { entity: 'ticket', id: t.id, uploader: who, visibility: 'public', message_id: mid }, tr);
    const set = {}; if (t.status === 'Pending Customer Response') set.status = t.assignee_id ? 'In Progress' : 'Open'; if (Object.keys(set).length) await upd('tickets', t.id, set, tr);
    await log('ticket', t.id, 'party_replied', { actor: who, from: t.status, to: set.status || t.status, detail: (body || 'Attachment added').slice(0, 300), visibility: 'public' }, tr);
    return { ticket_id: t.id, sender: party, body: (body || '').slice(0, 1000), message_id: mid };
  });
}
async function appAttach(party, P, id, files, kind) {
  const t = await ownRow(party, P, id); if (['Closed'].includes(t.status)) throw err(409, 'This ticket is closed.'); const who = { type: party, id: P.id, name: P.name };
  return tx(async (tr) => { const r = await K.saveFiles(files, { entity: 'ticket', id: t.id, kind: kind || 'evidence', uploader: who, visibility: 'public' }, tr); await log('ticket', t.id, 'attachment_added', { actor: who, detail: r.map((f) => f.filename).join(', '), visibility: 'public' }, tr); return r; });
}

module.exports = { CATS, STATUSES, PRIORITIES, SOURCES, CONTACT, DEPARTMENTS, ACTIVE, NEXT, create, get, list, row, edit, setPriority, setStatus, assign, reply, evidence, followup, resolve, close, reopen, feedback, appList, appGet, appReply, appAttach, ownRow, where, decorate, SEL, category, links, agent, PARTY_COL, PARTY_TABLE };
