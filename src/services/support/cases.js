'use strict';
/** Shipment complaints, damage & loss claims, refund & compensation requests, escalations and the SLA monitor. */
const K = require('./kit');
const T = require('./tickets');
const { q, one, ins, upd, tx, err, s, num, money, D, pageOf, pick, can, need, A, log, notifyParty, inList } = K;

const fin = () => require('../../finance/Accounting');
const finU = () => require('../../finance/util');
const R2 = (n) => Math.round(Number(n) * 100) / 100;
const paged = (qs, total, pg) => ({ page: pg.p, per_page: pg.per, total, last_page: Math.max(1, Math.ceil(total / pg.per)) });
const likeQ = (qs) => `%${String(qs.q || '').toLowerCase().trim()}%`;
const dayRange = (qs, col, w, r) => { if (qs.from) { w.push(`${col} >= :from`); r.from = new Date(qs.from + 'T00:00:00Z'); } if (qs.to) { w.push(`${col} < :to`); r.to = new Date(new Date(qs.to + 'T00:00:00Z').getTime() + 86400000); } };
const filt = (qs, map, w, r) => { for (const [k, col] of Object.entries(map)) if (qs[k] !== undefined && qs[k] !== '') { w.push(`${col} = :f_${k}`); r['f_' + k] = qs[k]; } };
const userName = async (id, t) => (id ? ((await one('SELECT name FROM users WHERE id = :i', { i: id }, t)) || {}).name || null : null);
const staffUser = async (id, label = 'user') => { const u = await one('SELECT id, name, role, is_active, branch_id FROM users WHERE id = :i', { i: parseInt(id, 10) || 0 }); if (!u || !Number(u.is_active) || !K.ROLE[u.role]) throw err(422, `Choose an active staff member for the ${label}.`, { [label]: 'Invalid.' }); return u; };
const lock = (table, id, t) => K.U.lockRow(table, parseInt(id, 10), t);

/** shipment by id / number; for customer scope it must belong to that customer. */
async function shipmentFor(b, customerId) {
  const i = parseInt(b.shipment_id, 10) || 0; const n = s(b.shipment_ref || b.shipment_number || b.tracking_number);
  if (!i && !n) throw err(422, 'Please choose the shipment.', { shipment_id: 'Required.' });
  const sh = await one(`SELECT sh.*, bk.number booking_number, bk.service_type, bk.pickup_date bk_pickup, bk.total_packages, bk.currency bk_currency FROM shipments sh LEFT JOIN bookings bk ON bk.id = sh.booking_id WHERE sh.deleted_at IS NULL AND ${i ? 'sh.id = :i' : 'sh.number = :n'}${customerId ? ' AND sh.customer_id = :c' : ''}`, { i, n, c: customerId });
  if (!sh) throw err(422, 'Shipment not found.', { shipment_id: 'Shipment not found.' }); return sh;
}
async function bookingCheck(b, sh) {
  const i = parseInt(b.booking_id, 10) || 0; const n = s(b.booking_ref || b.booking_number); if (!i && !n) return sh.booking_id || null;
  const bk = await one(`SELECT id, customer_id FROM bookings WHERE deleted_at IS NULL AND ${i ? 'id = :i' : 'number = :n'}`, { i, n });
  if (!bk || Number(bk.id) !== Number(sh.booking_id)) throw err(422, 'The booking does not belong to this shipment.', { booking_id: 'Unrelated booking.' }); return bk.id;
}

/* ═══════════════════════ complaints ═══════════════════════ */
const CCAT = ['Shipment Delay', 'Missed Pickup', 'Missed Delivery', 'Incorrect Tracking Information', 'Shipment Not Received', 'Partial Delivery', 'Wrong Delivery', 'Packaging Issue', 'Customs Delay', 'Documentation Issue', 'Handling Issue', 'Shipment Delayed', 'Shipment Not Delivered', 'Missing Package', 'Shipment Tracking Issue', 'Pickup Failure', 'Delivery Failure', 'Service Quality', 'Other'];
const CAT_ALIAS = { delay: 'Shipment Delay', damage: 'Handling Issue', conduct: 'Handling Issue', billing: 'Documentation Issue', 'wrong delivery': 'Wrong Delivery' };
const CSTATUS = ['Open', 'In Progress', 'Info Requested', 'Resolution Proposed', 'Resolved', 'Closed'];
const CNEXT = { Open: ['In Progress', 'Info Requested', 'Resolution Proposed'], 'In Progress': ['Info Requested', 'Resolution Proposed'], Escalated: ['In Progress', 'Info Requested', 'Resolution Proposed'], 'Info Requested': ['In Progress', 'Resolution Proposed'], 'Resolution Proposed': ['In Progress', 'Resolved'], Resolved: ['Closed'], Closed: [] };
const CACTIVE = ['Open', 'In Progress', 'Escalated', 'Info Requested', 'Resolution Proposed'];
const CSEL = `SELECT cp.*, c.name customer_name, c.code customer_code, c.email customer_email, c.phone customer_phone, sh.number shipment_number, sh.status shipment_status, bk.number booking_number, u.name owner_name, br.name branch_name
 FROM complaints cp LEFT JOIN customers c ON c.id = cp.customer_id LEFT JOIN shipments sh ON sh.id = cp.shipment_id LEFT JOIN bookings bk ON bk.id = cp.booking_id LEFT JOIN users u ON u.id = cp.owner_id LEFT JOIN branches br ON br.id = cp.branch_id`;
const cDecor = (r) => ({ ...r, active: CACTIVE.includes(r.status) });
const complaints = {
  CCAT, CSTATUS,
  async create(b, actor, o = {}) {
    const cust = o.customer || null; const sh = await shipmentFor(b, cust ? cust.id : null);
    const customerId = cust ? cust.id : sh.customer_id; if (b.customer_id && Number(b.customer_id) !== Number(sh.customer_id)) throw err(422, 'The shipment belongs to a different customer.', { customer_id: 'Mismatch.' });
    const bookingId = await bookingCheck(b, sh); const description = s(b.description);
    if (!description || description.length < 5) throw err(422, 'Describe the complaint (at least 5 characters).', { description: 'Required.' });
    const raw = s(b.category); const cat = pick(CAT_ALIAS[String(raw).toLowerCase()] || raw, 'Category', CCAT);
    const dup = await one(`SELECT number FROM complaints WHERE shipment_id = :s AND category = :c AND status IN (${inList(CACTIVE)}) AND deleted_at IS NULL`, { s: sh.id, c: cat }); if (dup) throw err(409, `An open ${cat} complaint (${dup.number}) already exists for this shipment.`);
    const owner = b.owner_id || b.investigator_id ? await staffUser(b.owner_id || b.investigator_id, 'investigator') : null;
    const pri = pick(b.priority, 'Priority', T.PRIORITIES, 'Medium'); const cu = await one('SELECT name, branch_id FROM customers WHERE id = :i', { i: customerId });
    const id = await tx(async (t) => {
      const cid = await K.newRow('complaints', 'CMP', { shipment_id: sh.id, customer_id: customerId, category: cat, raised_on: K.today(), owner_id: owner ? owner.id : null, status: 'Open', booking_id: bookingId, branch_id: sh.branch_id || (cu && cu.branch_id) || null, tracking_number: sh.number,
        service_type: sh.service_type || sh.service || null, origin: sh.origin, destination: sh.destination, pickup_date: sh.pickup_date || sh.bk_pickup || null, expected_delivery: sh.expected_delivery_date || sh.delivery_date || null, actual_delivery: sh.delivered_at ? K.D(sh.delivered_at).toISOString().slice(0, 10) : null,
        description, reported_by: String(b.reported_by || (cust ? cust.name : (cu && cu.name)) || '').slice(0, 120), priority: pri, source: o.source || s(b.source) || 'Admin', ticket_id: b.ticket_id || null, created_by: actor.type === 'staff' ? actor.id : null }, t);
      await log('complaint', cid, 'created', { actor, to: 'Open', detail: `${cat} complaint on ${sh.number}`, visibility: 'public' }, t);
      if (o.files && o.files.length) await K.saveFiles(o.files, { entity: 'complaint', id: cid, uploader: actor, visibility: 'public', optional: true }, t);
      if (owner) await log('complaint', cid, 'assigned', { actor, detail: `Investigator: ${owner.name}` }, t);
      return cid;
    });
    if (actor.type === 'staff') await notifyParty({ customer_id: customerId }, 'complaint_created', 'Complaint registered', `We registered your complaint on shipment ${sh.number}.`, { complaint_id: id, shipment_id: sh.id, kind: 'ticket' });
    return o.app ? complaints.appGet(cust, id) : complaints.get(id, actor.user);
  },
  async row(id, u, own) {
    const sc = K.scopeSql(u, 'cp', ['owner_id', 'created_by']); const r = await one(`${CSEL} WHERE cp.id = :i AND cp.deleted_at IS NULL${sc.sql}${own ? ' AND cp.customer_id = :own' : ''}`, { i: parseInt(id, 10) || 0, own: own ? own.id : null, ...sc.r });
    if (!r) throw err(404, 'Complaint not found.'); return cDecor(r);
  },
  async get(id, u) {
    const c = await complaints.row(id, u);
    const timeline = await q("SELECT from_status, to_status, note, created_at FROM status_histories WHERE subject_type LIKE '%hipment' AND subject_id = :i ORDER BY id", { i: c.shipment_id }).catch(() => []);
    return { complaint: c, timeline, attachments: await K.attachmentsOf('complaint', c.id), activities: await K.activities('complaint', c.id),
      claims: await q('SELECT id, number, type, status, claimed FROM claims WHERE (complaint_id = :i) AND deleted_at IS NULL', { i: c.id }), refunds: await q('SELECT id, number, type, status, requested_amount, approved_amount, payment_status FROM support_refund_requests WHERE complaint_id = :i', { i: c.id }),
      tickets: await q('SELECT id, number, status, party_type FROM tickets WHERE complaint_id = :i OR id = :t', { i: c.id, t: c.ticket_id || 0 }), escalations: await q('SELECT id, number, level, status FROM support_escalations WHERE complaint_id = :i ORDER BY id', { i: c.id }),
      actions: ((can(u, 'complaint_manage') && CACTIVE.includes(c.status)) ? ['edit', 'assign', 'investigate', 'request_info', 'evidence', 'propose', 'link', 'resolve', 'escalate'] : []).concat(can(u, 'complaint_manage') && c.status === 'Resolved' ? ['close'] : [], can(u, 'complaint_manage') && ['Resolved', 'Closed'].includes(c.status) ? ['reopen'] : []) };
  },
  async list(qs, u, own) {
    const w = ['cp.deleted_at IS NULL']; const r = {}; const sc = K.scopeSql(u, 'cp', ['owner_id', 'created_by']); w.push('1=1' + sc.sql); Object.assign(r, sc.r);
    if (own) { w.push('cp.customer_id = :own'); r.own = own.id; }
    filt(qs, { status: 'cp.status', category: 'cp.category', priority: 'cp.priority', customer_id: 'cp.customer_id', owner_id: 'cp.owner_id', branch_id: 'cp.branch_id', shipment_id: 'cp.shipment_id' }, w, r);
    if (qs.status_group === 'open') w.push(`cp.status IN (${inList(CACTIVE)})`); dayRange(qs, 'cp.created_at', w, r);
    if (s(qs.q)) { w.push("(LOWER(cp.number) LIKE :q OR LOWER(sh.number) LIKE :q OR LOWER(COALESCE(c.name,'')) LIKE :q OR LOWER(COALESCE(cp.description,'')) LIKE :q)"); r.q = likeQ(qs); }
    const pg = pageOf(qs); const sort = { created_at: 'cp.created_at', status: 'cp.status', priority: 'cp.priority', number: 'cp.number' }[qs.sort] || 'cp.id'; const dir = String(qs.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const total = Number((await one(`SELECT COUNT(*) n FROM complaints cp LEFT JOIN customers c ON c.id = cp.customer_id LEFT JOIN shipments sh ON sh.id = cp.shipment_id WHERE ${w.join(' AND ')}`, r)).n);
    return { items: (await q(`${CSEL} WHERE ${w.join(' AND ')} ORDER BY ${sort} ${dir}, cp.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r)).map(cDecor), meta: paged(qs, total, pg) };
  },
  async mutate(id, u, fn) { await complaints.row(id, u); return tx(async (t) => { const c = await lock('complaints', id, t); if (!c || c.deleted_at) throw err(404, 'Complaint not found.'); await fn(c, t); }); },
  async edit(id, b, u) {
    need(u, 'complaint_manage');
    await complaints.mutate(id, u, async (c, t) => {
      if (!CACTIVE.includes(c.status)) throw err(409, `A ${c.status.toLowerCase()} complaint cannot be edited. Reopen it first.`); const set = {};
      if (b.description !== undefined) { if (!s(b.description) || s(b.description).length < 5) throw err(422, 'Describe the complaint (at least 5 characters).', { description: 'Required.' }); set.description = s(b.description); }
      if (b.category !== undefined) set.category = pick(b.category, 'Category', CCAT); if (b.priority !== undefined) set.priority = pick(b.priority, 'Priority', T.PRIORITIES);
      if (b.ticket_id !== undefined) { if (b.ticket_id && !(await one('SELECT id FROM tickets WHERE id = :i AND customer_id = :c', { i: b.ticket_id, c: c.customer_id }, t))) throw err(422, 'That ticket does not belong to this customer.', { ticket_id: 'Invalid.' }); set.ticket_id = b.ticket_id || null; }
      if (b.shipment_id !== undefined && Number(b.shipment_id) !== Number(c.shipment_id)) throw err(422, 'The shipment of a complaint cannot be changed.', { shipment_id: 'Locked.' });
      if (!Object.keys(set).length) throw err(422, 'Nothing to update.'); await upd('complaints', c.id, set, t); await log('complaint', c.id, 'edited', { actor: A(u), detail: `Updated: ${Object.keys(set).join(', ')}` }, t);
    }); return complaints.get(id, u);
  },
  async assign(id, b, u) {
    need(u, 'complaint_manage'); const ow = await staffUser(b.owner_id || b.investigator_id, 'investigator');
    await complaints.mutate(id, u, async (c, t) => {
      if (!CACTIVE.includes(c.status)) throw err(409, 'This complaint is no longer active.'); const prev = await userName(c.owner_id, t);
      await upd('complaints', c.id, { owner_id: ow.id, status: c.status === 'Open' ? 'In Progress' : c.status }, t); await log('complaint', c.id, prev ? 'reassigned' : 'assigned', { actor: A(u), from: c.status, to: c.status === 'Open' ? 'In Progress' : c.status, detail: `${prev ? `${prev} → ` : ''}${ow.name}` }, t);
    }); return complaints.get(id, u);
  },
  async investigate(id, b, u) {
    need(u, 'complaint_manage'); const inv = s(b.investigation || b.notes); const rc = s(b.root_cause); if (!inv && !rc) throw err(422, 'Record the investigation findings and/or the root cause.', { investigation: 'Required.' });
    await complaints.mutate(id, u, async (c, t) => {
      if (!CACTIVE.includes(c.status)) throw err(409, 'This complaint is no longer active.'); if (!c.owner_id) throw err(422, 'Assign an investigator before recording the investigation.', { owner_id: 'Required.' });
      const stamp = `[${new Date().toISOString().slice(0, 16).replace('T', ' ')} ${u.name}] `; const set = { status: ['Open', 'Info Requested'].includes(c.status) ? 'In Progress' : c.status };
      if (inv) set.investigation = (c.investigation ? c.investigation + '\n' : '') + stamp + inv; if (rc) set.root_cause = rc.slice(0, 255);
      await upd('complaints', c.id, set, t); await log('complaint', c.id, 'investigated', { actor: A(u), from: c.status, to: set.status, detail: [inv, rc && `Root cause: ${rc}`].filter(Boolean).join(' | ').slice(0, 500) }, t);
    }); return complaints.get(id, u);
  },
  async requestInfo(id, b, u) {
    need(u, 'complaint_manage'); const info = s(b.info_request || b.message); if (!info) throw err(422, 'Say what information is needed.', { info_request: 'Required.' }); let cu;
    await complaints.mutate(id, u, async (c, t) => { if (!CACTIVE.includes(c.status)) throw err(409, 'This complaint is no longer active.'); cu = c; await upd('complaints', c.id, { status: 'Info Requested', info_request: info }, t); await log('complaint', c.id, 'info_requested', { actor: A(u), from: c.status, to: 'Info Requested', detail: info, visibility: 'public' }, t); });
    await notifyParty({ customer_id: cu.customer_id }, 'info_requested', 'More information needed', `Complaint ${cu.number}: ${info.slice(0, 140)}`, { complaint_id: cu.id, kind: 'ticket' }); return complaints.get(id, u);
  },
  async evidence(id, files, u) {
    need(u, 'complaint_manage'); await complaints.mutate(id, u, async (c, t) => { const r = await K.saveFiles(files, { entity: 'complaint', id: c.id, kind: 'evidence', uploader: A(u), visibility: 'public' }, t); await log('complaint', c.id, 'evidence_added', { actor: A(u), detail: r.map((f) => f.filename).join(', '), visibility: 'public' }, t); }); return complaints.get(id, u);
  },
  async propose(id, b, u) {
    need(u, 'complaint_manage'); const p = s(b.proposed_resolution || b.resolution); if (!p || p.length < 5) throw err(422, 'Describe the proposed resolution.', { proposed_resolution: 'Required.' }); let cu;
    await complaints.mutate(id, u, async (c, t) => { if (!CACTIVE.includes(c.status)) throw err(409, 'This complaint is no longer active.'); if (!c.root_cause) throw err(422, 'Record the root cause before proposing a resolution.', { root_cause: 'Required.' }); cu = c; await upd('complaints', c.id, { status: 'Resolution Proposed', proposed_resolution: p }, t); await log('complaint', c.id, 'resolution_proposed', { actor: A(u), from: c.status, to: 'Resolution Proposed', detail: p.slice(0, 500), visibility: 'public' }, t); });
    await notifyParty({ customer_id: cu.customer_id }, 'resolution_proposed', 'Resolution proposed', `Complaint ${cu.number}: ${p.slice(0, 140)}`, { complaint_id: cu.id, kind: 'ticket' }); return complaints.get(id, u);
  },
  async resolve(id, b, u) {
    need(u, 'complaint_manage'); const n = s(b.resolution_notes || b.resolution); if (!n || n.length < 3) throw err(422, 'Record the resolution.', { resolution_notes: 'Required.' }); let cu;
    await complaints.mutate(id, u, async (c, t) => {
      if (!CACTIVE.includes(c.status)) throw err(409, `This complaint is already ${c.status.toLowerCase()}.`); if (!c.root_cause) throw err(422, 'Record the root cause before resolving.', { root_cause: 'Required.' }); cu = c;
      const openEsc = await one("SELECT number FROM support_escalations WHERE complaint_id = :i AND status IN ('Open','In Progress','Reopened') LIMIT 1", { i: c.id }, t); if (openEsc && !b.force) throw err(409, `Escalation ${openEsc.number} is still open. Resolve it first (or resolve both from the escalation).`);
      const refund = await one("SELECT number FROM support_refund_requests WHERE complaint_id = :i AND status IN ('Pending Approval','Approved','Processing') LIMIT 1", { i: c.id }, t); if (refund && !b.force) throw err(409, `Refund request ${refund.number} is still in progress. Finish it first or resolve with force.`);
      await upd('complaints', c.id, { status: 'Resolved', resolution_notes: n, resolved_at: new Date() }, t); await log('complaint', c.id, 'resolved', { actor: A(u), from: c.status, to: 'Resolved', detail: n.slice(0, 500), visibility: 'public' }, t);
    });
    await notifyParty({ customer_id: cu.customer_id }, 'complaint_resolved', 'Complaint resolved', `Complaint ${cu.number} was resolved: ${n.slice(0, 140)}`, { complaint_id: cu.id, kind: 'ticket' }); return complaints.get(id, u);
  },
  async close(id, b, u) {
    need(u, 'complaint_manage'); let cu;
    await complaints.mutate(id, u, async (c, t) => { if (c.status !== 'Resolved') throw err(409, 'Only a resolved complaint can be closed.'); cu = c; await upd('complaints', c.id, { status: 'Closed', closed_at: new Date(), closed_by: u.id }, t); await log('complaint', c.id, 'closed', { actor: A(u), from: 'Resolved', to: 'Closed', detail: s(b.note), visibility: 'public' }, t); });
    await notifyParty({ customer_id: cu.customer_id }, 'complaint_closed', 'Complaint closed', `Complaint ${cu.number} has been closed.`, { complaint_id: cu.id, kind: 'ticket' }); return complaints.get(id, u);
  },
  async reopen(id, b, u) {
    need(u, 'complaint_manage'); const why = s(b.reason || b.note); if (!why) throw err(422, 'Explain why the complaint is reopened.', { reason: 'Required.' });
    await complaints.mutate(id, u, async (c, t) => { if (!['Resolved', 'Closed'].includes(c.status)) throw err(409, 'Only a resolved or closed complaint can be reopened.'); await upd('complaints', c.id, { status: 'In Progress', resolved_at: null, closed_at: null, closed_by: null }, t); await log('complaint', c.id, 'reopened', { actor: A(u), from: c.status, to: 'In Progress', detail: why, visibility: 'public' }, t); }); return complaints.get(id, u);
  },
  async linkClaim(id, b, u) {
    need(u, 'complaint_manage'); await complaints.mutate(id, u, async (c, t) => {
      const cl = await one('SELECT id, number, customer_id, shipment_id FROM claims WHERE id = :i AND deleted_at IS NULL', { i: parseInt(b.claim_id, 10) || 0 }, t); if (!cl || Number(cl.shipment_id) !== Number(c.shipment_id)) throw err(422, 'Choose a claim on the same shipment.', { claim_id: 'Invalid.' });
      await upd('claims', cl.id, { complaint_id: c.id }, t); await log('complaint', c.id, 'claim_linked', { actor: A(u), detail: `Linked claim ${cl.number}` }, t); await log('claim', cl.id, 'complaint_linked', { actor: A(u), detail: `Linked complaint ${c.number}` }, t);
    }); return complaints.get(id, u);
  },
  // customer app side (own records only; investigation notes stay internal)
  async appGet(cust, id) {
    const c = await complaints.row(id, null, cust);
    return { id: c.id, number: c.number, shipment_id: c.shipment_id, shipment_number: c.shipment_number, booking_id: c.booking_id, category: c.category, description: c.description, priority: c.priority, status: c.status, info_request: c.status === 'Info Requested' ? c.info_request : null, proposed_resolution: c.proposed_resolution, resolution: c.resolution_notes, created_at: c.created_at, resolved_at: c.resolved_at,
      attachments: await K.attachmentsOf('complaint', c.id, { internal: false }), timeline: await K.activities('complaint', c.id, { internal: false }) };
  },
  async appList(cust, qs) { const r = await complaints.list(qs, null, cust); return { items: r.items.map((c) => ({ id: c.id, number: c.number, shipment_number: c.shipment_number, category: c.category, status: c.status, priority: c.priority, created_at: c.created_at })), meta: r.meta }; },
  async appRespond(cust, id, b, files) {
    const c = await complaints.row(id, null, cust); const msg = s(b.message || b.body); if (!msg && !(files && files.length)) throw err(422, 'Send a message or a file.', { message: 'Required.' }); if (!CACTIVE.includes(c.status)) throw err(409, `This complaint is ${c.status.toLowerCase()}.`);
    await tx(async (t) => { if (files && files.length) await K.saveFiles(files, { entity: 'complaint', id: c.id, kind: 'evidence', uploader: { type: 'customer', id: cust.id, name: cust.name }, visibility: 'public' }, t); if (c.status === 'Info Requested') await upd('complaints', c.id, { status: 'In Progress' }, t); await log('complaint', c.id, 'customer_responded', { actor: { type: 'customer', id: cust.id, name: cust.name }, from: c.status, to: c.status === 'Info Requested' ? 'In Progress' : c.status, detail: msg || 'File added', visibility: 'public' }, t); });
    return complaints.appGet(cust, id);
  },
};

/* ═══════════════════════ claims ═══════════════════════ */
const CTYPES = ['Partial Damage', 'Complete Damage', 'Partial Loss', 'Complete Loss', 'Missing Package', 'Packaging Damage', 'Damage', 'Loss', 'Theft', 'Delay penalty'];
const CLSTATUS = ['Submitted', 'Under Investigation', 'Evidence Required', 'Assessment Pending', 'Assessment Completed', 'Pending Approval', 'Approved', 'Rejected', 'Compensation Processing', 'Settled', 'Closed'];
const ALIAS = { Pending: 'Submitted', 'Under Review': 'Under Investigation' };
const norm = (st) => ALIAS[st] || st;
const CLACTIVE = ['Submitted', 'Under Investigation', 'Evidence Required', 'Assessment Pending', 'Assessment Completed', 'Pending Approval', 'Approved', 'Compensation Processing'];
/** The shipped customer app knows Pending / Under Review; every later stage is new. `stage` always carries the exact claim status. */
const appStatus = (st) => ({ Submitted: 'Pending', 'Under Investigation': 'Under Review' }[st] || st);
const klass = (type) => (/damage/i.test(type) ? 'Damage' : 'Loss');
const CLSEL = `SELECT cl.*, c.name customer_name, c.code customer_code, c.email customer_email, c.phone customer_phone, sh.number shipment_number, sh.value shipment_value, sh.status shipment_status, bk.number booking_number, tr.name transporter_name, d.name driver_name, iu.name investigator_name, br.name branch_name
 FROM claims cl LEFT JOIN customers c ON c.id = cl.customer_id LEFT JOIN shipments sh ON sh.id = cl.shipment_id LEFT JOIN bookings bk ON bk.id = cl.booking_id LEFT JOIN transporters tr ON tr.id = cl.transporter_id LEFT JOIN drivers d ON d.id = cl.driver_id LEFT JOIN users iu ON iu.id = cl.investigator_id LEFT JOIN branches br ON br.id = cl.branch_id`;
const clDecor = (r) => ({ ...r, status: norm(r.status), requested_amount: r.claimed == null ? null : Number(r.claimed), active: CLACTIVE.includes(norm(r.status)) });
const claims = {
  TYPES: CTYPES, STATUSES: CLSTATUS, norm, klass,
  limitOf: (cl) => Number(cl.declared_value || cl.cargo_value || cl.shipment_value || 0),
  /** Estimated damage = cargo value × damaged share. Inputs: damage_percent, or damaged+missing quantity against the booking's package count. */
  estimate(cl, b, pkgs) {
    const value = Number(b.cargo_value || cl.cargo_value || cl.declared_value || 0); if (!(value > 0)) return null;
    if (num(b.damage_percent) > 0) return R2(value * Math.min(100, num(b.damage_percent)) / 100);
    const qty = Number(b.damaged_qty ?? cl.damaged_qty ?? 0) + Number(b.missing_qty ?? cl.missing_qty ?? 0); const total = Number(b.total_qty || pkgs || 0);
    if (qty > 0 && total > 0) return R2(value * Math.min(qty, total) / total); return null;
  },
  async create(b, actor, o = {}) {
    const cust = o.customer || null; const errs = {};
    const shRaw = (b.shipment_id || b.shipment_ref || b.shipment_number) ? await shipmentFor(b, cust ? cust.id : null).catch((e) => { errs.shipment_id = 'Shipment not found.'; return null; }) : (errs.shipment_id = 'Required.', null);
    const type = CTYPES.find((t) => t.toLowerCase() === String(s(b.type || b.claim_type) || '').toLowerCase().replace(/_/g, ' ')); if (!type) errs.type = `The type must be one of: ${CTYPES.join(', ')}.`;
    const requested = num(b.requested_compensation ?? b.requested_amount ?? b.claimed_amount ?? b.claimed); if (!(requested > 0 && requested < 1e12)) errs.claimed_amount = 'The claimed amount must be a positive number.';
    if (Object.keys(errs).length) throw err(422, 'The given data was invalid.', errs);
    const sh = shRaw; if (sh.status === 'Pending') throw err(409, 'A claim can be filed only after the shipment has been dispatched.');
    const customerId = cust ? cust.id : sh.customer_id; if (b.customer_id && Number(b.customer_id) !== Number(sh.customer_id)) throw err(422, 'The shipment belongs to a different customer.', { customer_id: 'Mismatch.' });
    const bookingId = await bookingCheck(b, sh);
    const dup = await one(`SELECT number FROM claims WHERE shipment_id = :s AND deleted_at IS NULL AND status NOT IN ('Rejected','Closed','Settled') AND (type = :t OR (:k = 'Damage' AND type LIKE '%amage%') OR (:k = 'Loss' AND (type LIKE '%oss%' OR type LIKE 'Missing%' OR type = 'Theft')))`, { s: sh.id, t: type, k: klass(type) });
    if (dup && !(b.allow_duplicate && can(actor.user, 'claim_approve'))) throw err(409, cust ? 'A claim of this type is already open for this shipment.' : `An active ${klass(type).toLowerCase()} claim (${dup.number}) already exists for this shipment. Only an approver may register a second one for a separate incident.`);
    const cargoV = num(b.cargo_value); const declV = num(b.declared_value); const estD = num(b.estimated_damage); const dq = num(b.damaged_qty); const mq = num(b.missing_qty);
    for (const [k, v] of Object.entries({ cargo_value: cargoV, declared_value: declV, estimated_damage: estD, damaged_qty: dq, missing_qty: mq })) if (v !== null && (Number.isNaN(v) || v < 0)) throw err(422, `${k.replace(/_/g, ' ')} must be a non-negative number.`, { [k]: 'Invalid.' });
    const limit = Number(declV || cargoV || sh.value || 0); if (limit > 0 && requested > limit) throw err(422, `The claim cannot exceed the declared cargo value (${limit.toLocaleString('en-US')}).`, { claimed_amount: 'Exceeds value.' });
    const inc = b.incident_date ? s(b.incident_date).slice(0, 10) : null; if (inc && !K.isDay(inc)) throw err(422, 'The incident date is not valid.', { incident_date: 'Invalid.' }); if (inc && inc > K.today()) throw err(422, 'The incident date cannot be in the future.', { incident_date: 'In the future.' });
    const inv = b.investigator_id ? await staffUser(b.investigator_id, 'investigator') : null; let transporterId = null; let driverId = null;
    if (b.transporter_id || sh.transporter_id) { transporterId = parseInt(b.transporter_id || sh.transporter_id, 10); if (b.transporter_id && Number(b.transporter_id) !== Number(sh.transporter_id) && !(await one('SELECT id FROM dispatches WHERE shipment_id = :s AND transporter_id = :t', { s: sh.id, t: transporterId }))) throw err(422, 'That transporter did not handle this shipment.', { transporter_id: 'Unrelated.' }); }
    if (b.driver_id || sh.driver_id) { driverId = parseInt(b.driver_id || sh.driver_id, 10); if (b.driver_id && Number(b.driver_id) !== Number(sh.driver_id) && !(await one('SELECT id FROM dispatches WHERE shipment_id = :s AND driver_id = :d', { s: sh.id, d: driverId }))) throw err(422, 'That driver did not handle this shipment.', { driver_id: 'Unrelated.' }); }
    const id = await tx(async (t) => {
      const cid = await K.newRow('claims', 'CLM', { shipment_id: sh.id, customer_id: customerId, type, claimed: requested, assessed: null, insurer: null, status: 'Submitted', description: s(b.description || b.claim_description) && String(s(b.description || b.claim_description)).slice(0, 2000), booking_id: bookingId, transporter_id: transporterId, driver_id: driverId,
        ticket_id: b.ticket_id || null, complaint_id: b.complaint_id || null, branch_id: sh.branch_id || null, incident_date: inc, incident_location: s(b.incident_location) && String(s(b.incident_location)).slice(0, 200), cargo_description: s(b.cargo_description) || sh.cargo_description || null, cargo_value: cargoV, declared_value: declV, damaged_qty: dq, missing_qty: mq,
        estimated_damage: estD, currency: (s(b.currency) || sh.bk_currency || 'XAF').toUpperCase().slice(0, 3), investigator_id: inv ? inv.id : null, allow_duplicate: !!dup, created_by: actor.type === 'staff' ? actor.id : null, source: o.source || 'Admin' }, t);
      await log('claim', cid, 'submitted', { actor, to: 'Submitted', detail: `${type} claim of ${requested} on ${sh.number}`, visibility: 'public' }, t);
      if (inv) await log('claim', cid, 'assigned', { actor, detail: `Investigator: ${inv.name}` }, t);
      if (o.files && o.files.length) await K.saveFiles(o.files, { entity: 'claim', id: cid, uploader: actor, visibility: 'public', optional: true }, t);
      return cid;
    });
    if (actor.type === 'staff') await notifyParty({ customer_id: customerId }, 'claim_submitted', 'Claim submitted', `A ${type} claim was registered for shipment ${sh.number}.`, { claim_id: id, shipment_id: sh.id, kind: 'claim' });
    return o.app ? claims.appGet(cust, id) : claims.get(id, actor.user);
  },
  async row(id, u, own) {
    const sc = K.scopeSql(u, 'cl', ['investigator_id', 'created_by']); const r = await one(`${CLSEL} WHERE cl.id = :i AND cl.deleted_at IS NULL${sc.sql}${own ? ' AND cl.customer_id = :own' : ''}`, { i: parseInt(id, 10) || 0, own: own ? own.id : null, ...sc.r });
    if (!r) throw err(404, 'Claim not found.'); return clDecor(r);
  },
  async get(id, u) {
    const c = await claims.row(id, u); const st = c.status; const m = (p) => can(u, p);
    const acts = []; if (m('claim_manage') && ['Submitted', 'Under Investigation', 'Evidence Required', 'Assessment Pending', 'Assessment Completed'].includes(st)) acts.push('edit');
    if (m('claim_investigate') && c.active && !['Approved', 'Compensation Processing'].includes(st)) acts.push('assign', 'investigate', 'request_evidence', 'evidence', 'verify'); if (m('claim_investigate') && ['Under Investigation', 'Assessment Pending', 'Assessment Completed'].includes(st)) acts.push('assess');
    if (m('claim_manage') && st === 'Assessment Completed') acts.push('submit_approval'); if (m('claim_approve') && st === 'Pending Approval') acts.push('approve', 'reject'); if (m('claim_manage') && ['Settled', 'Rejected'].includes(st)) acts.push('close'); if (m('refund_create') && ['Approved', 'Compensation Processing'].includes(st)) acts.push('refund');
    return { claim: c, attachments: await K.attachmentsOf('claim', c.id), activities: await K.activities('claim', c.id), refunds: await q('SELECT id, number, type, status, requested_amount, approved_amount, payment_status, settlement_ref FROM support_refund_requests WHERE claim_id = :i ORDER BY id', { i: c.id }),
      complaint: c.complaint_id ? await one('SELECT id, number, status FROM complaints WHERE id = :i', { i: c.complaint_id }) : null, tickets: await q('SELECT id, number, status, party_type FROM tickets WHERE claim_id = :i OR id = :t', { i: c.id, t: c.ticket_id || 0 }), escalations: await q('SELECT id, number, level, status FROM support_escalations WHERE claim_id = :i ORDER BY id', { i: c.id }), actions: acts };
  },
  async list(qs, u, own) {
    const w = ['cl.deleted_at IS NULL']; const r = {}; const sc = K.scopeSql(u, 'cl', ['investigator_id', 'created_by']); w.push('1=1' + sc.sql); Object.assign(r, sc.r); if (own) { w.push('cl.customer_id = :own'); r.own = own.id; }
    if (qs.status) { const st = String(qs.status); const names = [st].concat(Object.entries(ALIAS).filter(([, v]) => v === st).map(([k]) => k)); w.push(`cl.status IN (${inList(names)})`); }
    filt(qs, { type: 'cl.type', customer_id: 'cl.customer_id', investigator_id: 'cl.investigator_id', transporter_id: 'cl.transporter_id', driver_id: 'cl.driver_id', branch_id: 'cl.branch_id', shipment_id: 'cl.shipment_id', settlement_status: 'cl.settlement_status' }, w, r);
    if (qs.klass === 'Damage') w.push("cl.type LIKE '%amage%'"); if (qs.klass === 'Loss') w.push("(cl.type LIKE '%oss%' OR cl.type LIKE 'Missing%' OR cl.type = 'Theft')"); if (qs.status_group === 'open') w.push(`cl.status IN (${inList(CLACTIVE.concat(['Pending', 'Under Review']))})`); if (qs.status_group === 'pending') w.push("cl.status IN ('Pending Approval')");
    dayRange(qs, 'cl.created_at', w, r); if (s(qs.q)) { w.push("(LOWER(cl.number) LIKE :q OR LOWER(sh.number) LIKE :q OR LOWER(COALESCE(c.name,'')) LIKE :q)"); r.q = likeQ(qs); }
    const pg = pageOf(qs); const sort = { created_at: 'cl.created_at', status: 'cl.status', claimed: 'cl.claimed', number: 'cl.number' }[qs.sort] || 'cl.id'; const dir = String(qs.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const total = Number((await one(`SELECT COUNT(*) n FROM claims cl LEFT JOIN customers c ON c.id = cl.customer_id LEFT JOIN shipments sh ON sh.id = cl.shipment_id WHERE ${w.join(' AND ')}`, r)).n);
    return { items: (await q(`${CLSEL} WHERE ${w.join(' AND ')} ORDER BY ${sort} ${dir}, cl.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r)).map(clDecor), meta: paged(qs, total, pg) };
  },
  async mutate(id, u, fn) { await claims.row(id, u); return tx(async (t) => { const c = await lock('claims', id, t); if (!c || c.deleted_at) throw err(404, 'Claim not found.'); c.status = norm(c.status); await fn(c, t); }); },
  async edit(id, b, u) {
    need(u, 'claim_manage');
    await claims.mutate(id, u, async (c, t) => {
      if (!['Submitted', 'Under Investigation', 'Evidence Required', 'Assessment Pending', 'Assessment Completed'].includes(c.status)) throw err(409, `A claim that is ${c.status.toLowerCase()} can no longer be edited.`); const set = {};
      for (const f of ['cargo_description', 'incident_location', 'description']) if (b[f] !== undefined) set[f] = s(b[f]) && String(s(b[f])).slice(0, 2000);
      for (const f of ['cargo_value', 'declared_value', 'damaged_qty', 'missing_qty']) if (b[f] !== undefined) { const v = num(b[f]); if (v !== null && (Number.isNaN(v) || v < 0)) throw err(422, `${f.replace(/_/g, ' ')} must be a non-negative number.`, { [f]: 'Invalid.' }); set[f] = v; }
      if (b.incident_date !== undefined) { if (b.incident_date && (!K.isDay(b.incident_date) || b.incident_date > K.today())) throw err(422, 'The incident date is not valid.', { incident_date: 'Invalid.' }); set.incident_date = b.incident_date || null; }
      const rq = b.requested_compensation ?? b.requested_amount ?? b.claimed_amount; if (rq !== undefined) { const v = num(rq); const sh = await one('SELECT value FROM shipments WHERE id = :i', { i: c.shipment_id }, t); const lim = Number((set.declared_value ?? c.declared_value) || (set.cargo_value ?? c.cargo_value) || sh.value || 0); if (!(v > 0)) throw err(422, 'The claimed amount must be a positive number.', { claimed_amount: 'Invalid.' }); if (lim > 0 && v > lim) throw err(422, `The claim cannot exceed the declared cargo value (${lim.toLocaleString('en-US')}).`, { claimed_amount: 'Exceeds value.' }); set.claimed = v; }
      if (b.type !== undefined) set.type = pick(b.type, 'Type', CTYPES); if (b.ticket_id !== undefined) set.ticket_id = b.ticket_id || null;
      if (!Object.keys(set).length) throw err(422, 'Nothing to update.'); await upd('claims', c.id, set, t); await log('claim', c.id, 'edited', { actor: A(u), detail: `Updated: ${Object.keys(set).join(', ')}` }, t);
    }); return claims.get(id, u);
  },
  async assign(id, b, u) {
    need(u, 'claim_investigate'); const inv = await staffUser(b.investigator_id || b.owner_id, 'investigator');
    await claims.mutate(id, u, async (c, t) => {
      if (!c.active && !CLACTIVE.includes(c.status)) throw err(409, 'This claim is no longer active.'); const prev = await userName(c.investigator_id, t); const set = { investigator_id: inv.id }; if (c.status === 'Submitted') set.status = 'Under Investigation';
      await upd('claims', c.id, set, t); await log('claim', c.id, prev ? 'reassigned' : 'assigned', { actor: A(u), from: c.status, to: set.status || c.status, detail: `${prev ? `${prev} → ` : ''}${inv.name}` }, t);
    }); return claims.get(id, u);
  },
  async investigate(id, b, u) {
    need(u, 'claim_investigate'); const notes = s(b.inspection_notes || b.notes || b.investigation); const rc = s(b.root_cause); if (!notes && !rc) throw err(422, 'Record the inspection and/or the root cause.', { inspection_notes: 'Required.' });
    await claims.mutate(id, u, async (c, t) => {
      if (!['Submitted', 'Under Investigation', 'Evidence Required', 'Assessment Pending'].includes(c.status)) throw err(409, `A claim that is ${c.status.toLowerCase()} cannot be investigated.`); if (!c.investigator_id && !b.investigator_id) { /* self-assign */ }
      const stamp = `[${new Date().toISOString().slice(0, 16).replace('T', ' ')} ${u.name}] `; const to = b.complete ? 'Assessment Pending' : 'Under Investigation';
      const set = { status: to, investigator_id: c.investigator_id || u.id }; if (notes) set.inspection_notes = (c.inspection_notes ? c.inspection_notes + '\n' : '') + stamp + notes; if (rc) set.root_cause = rc.slice(0, 255);
      await upd('claims', c.id, set, t); await log('claim', c.id, 'investigated', { actor: A(u), from: c.status, to, detail: [notes, rc && `Root cause: ${rc}`].filter(Boolean).join(' | ').slice(0, 500) }, t);
    }); return claims.get(id, u);
  },
  async requestEvidence(id, b, u) {
    need(u, 'claim_investigate'); const info = s(b.info_request || b.message); if (!info) throw err(422, 'Say which evidence is required.', { info_request: 'Required.' }); let cu;
    await claims.mutate(id, u, async (c, t) => { if (!['Submitted', 'Under Investigation', 'Assessment Pending', 'Assessment Completed'].includes(c.status)) throw err(409, `Evidence cannot be requested while the claim is ${c.status.toLowerCase()}.`); cu = c; await upd('claims', c.id, { status: 'Evidence Required', info_request: info }, t); await log('claim', c.id, 'evidence_requested', { actor: A(u), from: c.status, to: 'Evidence Required', detail: info, visibility: 'public' }, t); });
    await notifyParty({ customer_id: cu.customer_id }, 'evidence_required', 'Evidence required for your claim', `Claim ${cu.number}: ${info.slice(0, 140)}`, { claim_id: cu.id, kind: 'claim' }); return claims.get(id, u);
  },
  async evidence(id, files, kind, u) {
    need(u, 'claim_investigate'); await claims.mutate(id, u, async (c, t) => { if (['Closed', 'Rejected', 'Settled'].includes(c.status)) throw err(409, `This claim is ${c.status.toLowerCase()}.`); const r = await K.saveFiles(files, { entity: 'claim', id: c.id, kind: kind || 'evidence', uploader: A(u), visibility: 'public' }, t); await log('claim', c.id, 'evidence_added', { actor: A(u), detail: r.map((f) => `${f.filename} (${f.kind})`).join(', '), visibility: 'public' }, t); }); return claims.get(id, u);
  },
  async verify(id, b, u) {
    need(u, 'claim_investigate');
    await claims.mutate(id, u, async (c, t) => {
      const sh = await one('SELECT * FROM shipments WHERE id = :i AND customer_id = :c AND deleted_at IS NULL', { i: c.shipment_id, c: c.customer_id }, t); const notes = [];
      if (b.shipment !== false) { if (!sh || sh.status === 'Pending') throw err(422, 'The shipment cannot be verified: it is missing, belongs to another customer or was never dispatched.', { shipment: 'Failed.' }); notes.push('shipment verified'); }
      if (b.cargo !== false) {
        const value = Number(c.cargo_value || 0); const decl = Number(c.declared_value || 0); if (!(value > 0) && !(decl > 0)) throw err(422, 'Enter the cargo value or declared value before verifying the cargo.', { cargo_value: 'Required.' });
        const docs = await one("SELECT COUNT(*) n FROM support_attachments WHERE entity = 'claim' AND entity_id = :i AND kind IN ('proof_of_value','inspection_report','document')", { i: c.id }, t); if (!Number(docs.n) && !b.override) throw err(422, 'Upload a proof of value, inspection report or supporting document before verifying the cargo.', { documents: 'Required.' });
        if (sh && Number(sh.value) > 0 && decl > 0 && Math.abs(decl - Number(sh.value)) / Number(sh.value) > 0.2 && !s(b.note)) throw err(422, `The declared value differs from the shipment value (${sh.value}) by more than 20%. Add a note to confirm.`, { note: 'Required.' });
        notes.push('cargo details verified');
      }
      await upd('claims', c.id, { verified_shipment: b.shipment !== false ? true : c.verified_shipment, verified_cargo: b.cargo !== false ? true : c.verified_cargo }, t); await log('claim', c.id, 'verified', { actor: A(u), detail: `${notes.join(', ')}${s(b.note) ? ` — ${s(b.note)}` : ''}` }, t);
    }); return claims.get(id, u);
  },
  async assess(id, b, u) {
    need(u, 'claim_investigate');
    await claims.mutate(id, u, async (c, t) => {
      if (!['Under Investigation', 'Assessment Pending', 'Assessment Completed'].includes(c.status)) throw err(409, `A claim that is ${c.status.toLowerCase()} cannot be assessed.`);
      const bk = c.booking_id ? await one('SELECT total_packages FROM bookings WHERE id = :i', { i: c.booking_id }, t) : null; const est = num(b.estimated_damage) ?? claims.estimate(c, b, bk && bk.total_packages);
      if (est === null || Number.isNaN(est) || est < 0) throw err(422, 'Provide the estimated damage, a damage percentage, or damaged/missing quantities with the cargo value.', { estimated_damage: 'Required.' });
      const assessed = num(b.assessed ?? b.assessed_amount ?? est); if (!(assessed >= 0) || Number.isNaN(assessed)) throw err(422, 'The assessed amount must be zero or more.', { assessed: 'Invalid.' });
      const notes = s(b.assessment_notes || b.notes); if (!notes) throw err(422, 'Record the assessment notes.', { assessment_notes: 'Required.' });
      const set = { estimated_damage: est, assessed, assessment_notes: notes, status: 'Assessment Completed' }; if (b.damaged_qty !== undefined) set.damaged_qty = num(b.damaged_qty); if (b.missing_qty !== undefined) set.missing_qty = num(b.missing_qty); if (s(b.root_cause)) set.root_cause = String(s(b.root_cause)).slice(0, 255); if (!c.investigator_id) set.investigator_id = u.id;
      await upd('claims', c.id, set, t); await log('claim', c.id, 'assessed', { actor: A(u), from: c.status, to: 'Assessment Completed', detail: `Estimated damage ${est}, assessed ${assessed}. ${notes}`.slice(0, 500), meta: { estimated_damage: est, assessed } }, t);
    }); return claims.get(id, u);
  },
  async submitApproval(id, b, u) {
    need(u, 'claim_manage');
    await claims.mutate(id, u, async (c, t) => {
      if (c.status !== 'Assessment Completed') throw err(409, 'Complete the assessment before submitting for approval.'); if (c.assessed === null || c.assessed === undefined) throw err(422, 'The assessed amount is missing.', { assessed: 'Required.' });
      if (!c.verified_shipment || !c.verified_cargo) throw err(422, 'Verify the shipment and the cargo details before submitting for approval.', { verified: 'Required.' });
      const docs = await one("SELECT COUNT(*) n FROM support_attachments WHERE entity = 'claim' AND entity_id = :i", { i: c.id }, t); if (!Number(docs.n)) throw err(422, 'Attach at least one supporting document or photo before submitting for approval.', { documents: 'Required.' });
      await upd('claims', c.id, { status: 'Pending Approval', submitted_by: u.id, submitted_for_approval_at: new Date() }, t); await log('claim', c.id, 'submitted_for_approval', { actor: A(u), from: c.status, to: 'Pending Approval', detail: s(b.note), sensitive: true }, t);
    }); return claims.get(id, u);
  },
  async approve(id, b, u) {
    need(u, 'claim_approve'); let cu; let rid;
    await claims.mutate(id, u, async (c, t) => {
      if (c.status !== 'Pending Approval') throw err(409, 'Only a claim that is pending approval can be approved.'); if (c.submitted_by && Number(c.submitted_by) === Number(u.id)) throw err(403, 'Separation of duties: the person who submitted the claim for approval cannot approve it.');
      const approved = num(b.approved_amount ?? b.approved); const cap = Math.min(Number(c.claimed), c.assessed !== null && Number(c.assessed) > 0 ? Number(c.assessed) : Number(c.claimed));
      if (!(approved > 0)) throw err(422, 'Enter the approved compensation amount (it is separate from the requested amount).', { approved_amount: 'Required.' }); if (approved > cap) throw err(422, `The approved amount cannot exceed the lower of the requested and assessed amounts (${cap}).`, { approved_amount: 'Too high.' }); cu = c;
      await upd('claims', c.id, { status: 'Approved', approved_amount: approved, decided_by: u.id, decided_at: new Date(), decision_note: s(b.note) }, t);
      await log('claim', c.id, 'approved', { actor: A(u), from: c.status, to: 'Approved', detail: `Approved ${approved} of ${c.claimed} requested${s(b.note) ? ` — ${s(b.note)}` : ''}`, visibility: 'public', sensitive: true, meta: { approved, requested: Number(c.claimed) } }, t);
      // approval is not payment: raise (or link) the compensation request that Finance verifies, approves and pays
      const ex = await one("SELECT id FROM support_refund_requests WHERE claim_id = :i AND status NOT IN ('Rejected','Cancelled') AND kind = 'Compensation' LIMIT 1", { i: c.id }, t);
      if (ex) rid = ex.id; else { rid = await K.newRow('support_refund_requests', 'RFD', { kind: 'Compensation', type: klass(c.type) === 'Damage' ? 'Cargo Damage Compensation' : 'Cargo Loss Compensation', claim_id: c.id, complaint_id: c.complaint_id || null, ticket_id: c.ticket_id || null, customer_id: c.customer_id, booking_id: c.booking_id || null, shipment_id: c.shipment_id, requested_amount: approved, currency: c.currency || 'XAF', reason: `Approved claim ${c.number}: ${c.type}`, requested_by: c.submitted_by || u.id, status: 'Pending Approval', payment_status: 'Unpaid' }, t); await log('refund', rid, 'created', { actor: A(u), to: 'Pending Approval', detail: `Raised automatically from approved claim ${c.number}`, sensitive: true }, t); }
      await upd('claims', c.id, { settlement_status: 'Requested' }, t);
    });
    await notifyParty({ customer_id: cu.customer_id }, 'claim_approved', 'Claim approved', `Claim ${cu.number} was approved. Your compensation request is now with Finance.`, { claim_id: cu.id, kind: 'claim' });
    return claims.get(id, u);
  },
  async reject(id, b, u) {
    need(u, 'claim_approve'); const why = s(b.rejection_reason || b.reason); if (!why || why.length < 3) throw err(422, 'A rejection reason is required.', { rejection_reason: 'Required.' }); let cu;
    await claims.mutate(id, u, async (c, t) => {
      if (!['Submitted', 'Under Investigation', 'Evidence Required', 'Assessment Pending', 'Assessment Completed', 'Pending Approval'].includes(c.status)) throw err(409, `A claim that is ${c.status.toLowerCase()} cannot be rejected.`); cu = c;
      await upd('claims', c.id, { status: 'Rejected', rejection_reason: why.slice(0, 500), decided_by: u.id, decided_at: new Date() }, t); await log('claim', c.id, 'rejected', { actor: A(u), from: c.status, to: 'Rejected', detail: why, visibility: 'public', sensitive: true }, t);
    });
    await notifyParty({ customer_id: cu.customer_id }, 'claim_rejected', 'Claim rejected', `Claim ${cu.number} was not approved: ${why.slice(0, 140)}`, { claim_id: cu.id, kind: 'claim' }); return claims.get(id, u);
  },
  async close(id, b, u) {
    need(u, 'claim_manage'); await claims.mutate(id, u, async (c, t) => { if (!['Settled', 'Rejected'].includes(c.status)) throw err(409, 'Only a settled or rejected claim can be closed.'); await upd('claims', c.id, { status: 'Closed' }, t); await log('claim', c.id, 'closed', { actor: A(u), from: c.status, to: 'Closed', detail: s(b.note), visibility: 'public' }, t); }); return claims.get(id, u);
  },
  // customer app (own claims; internal notes and investigation stay hidden)
  async appGet(cust, id) {
    const c = await claims.row(id, null, cust);
    return { id: c.id, number: c.number, shipment_id: c.shipment_id, shipment_number: c.shipment_number, type: c.type, claimed_amount: Number(c.claimed), requested_amount: Number(c.claimed), assessed_amount: c.assessed == null ? null : Number(c.assessed), approved_amount: c.approved_amount == null ? null : Number(c.approved_amount), currency: c.currency, description: c.description || null, status: appStatus(c.status), stage: c.status,
      evidence_requested: c.status === 'Evidence Required' ? c.info_request : null, rejection_reason: c.status === 'Rejected' ? c.rejection_reason : null, settlement_status: c.settlement_status, incident_date: c.incident_date, created_at: c.created_at, refunds: (await q('SELECT id, number, type, status, approved_amount, payment_status, settlement_ref, paid_at FROM support_refund_requests WHERE claim_id = :i AND status NOT IN (\'Draft\') ORDER BY id', { i: c.id })).map((r) => ({ ...r, approved_amount: r.approved_amount == null ? null : Number(r.approved_amount) })),
      attachments: await K.attachmentsOf('claim', c.id, { internal: false }), timeline: await K.activities('claim', c.id, { internal: false }) };
  },
  async appList(cust, qs) { const r = await claims.list(qs, null, cust); return { items: r.items.map((c) => ({ id: c.id, number: c.number, shipment_number: c.shipment_number, type: c.type, claimed_amount: Number(c.claimed), approved_amount: c.approved_amount == null ? null : Number(c.approved_amount), status: appStatus(c.status), stage: c.status, created_at: c.created_at })), meta: r.meta }; },
  async appEvidence(cust, id, files, kind, note) {
    const c = await claims.row(id, null, cust); if (['Closed', 'Rejected', 'Settled'].includes(c.status)) throw err(409, `This claim is ${c.status.toLowerCase()}.`); const who = { type: 'customer', id: cust.id, name: cust.name };
    await tx(async (t) => { const r = await K.saveFiles(files, { entity: 'claim', id: c.id, kind: kind || 'evidence', uploader: who, visibility: 'public' }, t); if (c.status === 'Evidence Required') await upd('claims', c.id, { status: 'Under Investigation' }, t); await log('claim', c.id, 'customer_evidence', { actor: who, from: c.status, to: c.status === 'Evidence Required' ? 'Under Investigation' : c.status, detail: `${r.map((f) => f.filename).join(', ')}${note ? ` — ${note}` : ''}`, visibility: 'public' }, t); });
    return claims.appGet(cust, id);
  },
};

/* ═══════════════════════ refund & compensation ═══════════════════════ */
const RTYPES = ['Full Refund', 'Partial Refund', 'Shipment Delay Compensation', 'Cargo Damage Compensation', 'Cargo Loss Compensation', 'Service Failure Compensation', 'Other Authorized Adjustments'];
const RSTATUS = ['Draft', 'Pending Approval', 'Approved', 'Rejected', 'Processing', 'Paid', 'Cancelled'];
const METHODS = ['Bank Transfer', 'Mobile Money', 'Cash', 'Cheque', 'Wire Transfer', 'Orange Money', 'MTN MoMo'];
const RLIVE = ['Draft', 'Pending Approval', 'Approved', 'Processing', 'Paid'];
const RSEL = `SELECT r.*, c.name customer_name, c.code customer_code, c.email customer_email, inv.number invoice_number, inv.paid invoice_paid, inv.amount invoice_amount, sh.number shipment_number, bk.number booking_number, cl.number claim_number, cp.number complaint_number, tk.number ticket_number, ru.name requested_by_name, au.name approved_by_name, vu.name verified_by_name, pu.name processed_by_name
 FROM support_refund_requests r LEFT JOIN customers c ON c.id = r.customer_id LEFT JOIN invoices inv ON inv.id = r.invoice_id LEFT JOIN shipments sh ON sh.id = r.shipment_id LEFT JOIN bookings bk ON bk.id = r.booking_id LEFT JOIN claims cl ON cl.id = r.claim_id LEFT JOIN complaints cp ON cp.id = r.complaint_id LEFT JOIN tickets tk ON tk.id = r.ticket_id
 LEFT JOIN users ru ON ru.id = r.requested_by LEFT JOIN users au ON au.id = r.approved_by LEFT JOIN users vu ON vu.id = r.verified_by LEFT JOIN users pu ON pu.id = r.processed_by`;
const rDecor = (r) => ({ ...r, verification: K.parse(r.verification), requested_amount: Number(r.requested_amount), approved_amount: r.approved_amount == null ? null : Number(r.approved_amount) });
const refunds = {
  TYPES: RTYPES, STATUSES: RSTATUS, METHODS,
  async fxToBase(cur) { try { const r = Number(await fin().fxRate((cur || 'XAF').toUpperCase())); return r > 0 ? r : 1; } catch (e) { return 1; } },
  /** refunds already requested (not rejected / cancelled) against an invoice */
  async prior(invoiceId, exceptId, t) { return Number((await one("SELECT COALESCE(SUM(requested_amount),0) n FROM support_refund_requests WHERE invoice_id = :i AND type IN ('Full Refund','Partial Refund') AND status NOT IN ('Rejected','Cancelled') AND id <> :x", { i: invoiceId, x: exceptId || 0 }, t)).n); },
  async create(b, u) {
    need(u, 'refund_create'); const type = pick(b.type || b.refund_type, 'Type', RTYPES); const kind = /Refund/.test(type) ? 'Refund' : 'Compensation';
    let claim = null; let complaint = null; let ticket = null; let inv = null; let sh = null; let bk = null;
    const cid = parseInt(b.claim_id, 10) || 0; if (cid || s(b.claim_ref)) { claim = await one(`SELECT * FROM claims WHERE deleted_at IS NULL AND ${cid ? 'id = :i' : 'number = :n'}`, { i: cid, n: s(b.claim_ref) }); if (!claim) throw err(422, 'Claim not found.', { claim_id: 'Not found.' }); claim.status = norm(claim.status); }
    const pid = parseInt(b.complaint_id, 10) || 0; if (pid || s(b.complaint_ref)) { complaint = await one(`SELECT * FROM complaints WHERE deleted_at IS NULL AND ${pid ? 'id = :i' : 'number = :n'}`, { i: pid, n: s(b.complaint_ref) }); if (!complaint) throw err(422, 'Complaint not found.', { complaint_id: 'Not found.' }); }
    const tid = parseInt(b.ticket_id, 10) || 0; if (tid) { ticket = await one('SELECT * FROM tickets WHERE id = :i AND deleted_at IS NULL', { i: tid }); if (!ticket || ticket.party_type !== 'customer') throw err(422, 'Customer ticket not found.', { ticket_id: 'Not found.' }); }
    const iid = parseInt(b.invoice_id, 10) || 0; if (iid || s(b.invoice_ref)) { inv = await one(`SELECT * FROM invoices WHERE deleted_at IS NULL AND ${iid ? 'id = :i' : 'number = :n'}`, { i: iid, n: s(b.invoice_ref) }); if (!inv) throw err(422, 'Invoice not found.', { invoice_id: 'Not found.' }); }
    if (b.shipment_id || b.shipment_ref) sh = await shipmentFor(b, null); if (!sh && claim) sh = await one('SELECT * FROM shipments WHERE id = :i', { i: claim.shipment_id }); if (!sh && complaint) sh = await one('SELECT * FROM shipments WHERE id = :i', { i: complaint.shipment_id });
    const custs = new Set([claim && claim.customer_id, complaint && complaint.customer_id, ticket && ticket.customer_id, inv && inv.customer_id, sh && sh.customer_id, b.customer_id && parseInt(b.customer_id, 10)].filter(Boolean).map(Number));
    if (custs.size > 1) throw err(422, 'The referenced claim, complaint, invoice and shipment belong to different customers.', { customer_id: 'Mismatch.' }); if (!custs.size) throw err(422, 'Link a claim, complaint, invoice or shipment (or choose the customer).', { claim_id: 'Required.' });
    const customerId = [...custs][0]; if (!(await one('SELECT id FROM customers WHERE id = :i AND deleted_at IS NULL', { i: customerId }))) throw err(422, 'Customer not found.', { customer_id: 'Not found.' });
    if (sh && claim && Number(sh.id) !== Number(claim.shipment_id)) throw err(422, 'The shipment does not match the claim.', { shipment_id: 'Mismatch.' });
    if (inv && sh && inv.shipment_id && Number(inv.shipment_id) !== Number(sh.id) && inv.booking_id && sh.booking_id && Number(inv.booking_id) !== Number(sh.booking_id)) throw err(422, 'The invoice does not belong to this shipment.', { invoice_id: 'Unrelated.' });
    if (!inv && sh) { inv = await one('SELECT * FROM invoices WHERE deleted_at IS NULL AND (shipment_id = :s OR booking_id = :b) ORDER BY id DESC LIMIT 1', { s: sh.id, b: sh.booking_id || 0 }); if (type.includes('Refund') && !inv) inv = null; }
    if (/Refund/.test(type)) {
      if (!inv) throw err(422, 'A refund needs the invoice that was paid.', { invoice_id: 'Required.' }); if (Number(inv.customer_id) !== customerId) throw err(422, 'The invoice belongs to a different customer.', { invoice_id: 'Mismatch.' });
      if (!(Number(inv.paid) > 0)) throw err(422, 'Only an invoice with a recorded payment can be refunded.', { invoice_id: 'Nothing paid.' });
    }
    if (type === 'Cargo Damage Compensation' || type === 'Cargo Loss Compensation') {
      if (!claim) throw err(422, 'Cargo compensation must be raised from a claim.', { claim_id: 'Required.' }); if (['Rejected', 'Closed'].includes(claim.status)) throw err(422, `The claim is ${claim.status.toLowerCase()}.`, { claim_id: 'Invalid.' });
      if ((type === 'Cargo Damage Compensation') !== (klass(claim.type) === 'Damage')) throw err(422, `This is a ${klass(claim.type).toLowerCase()} claim; choose the matching compensation type.`, { type: 'Mismatch.' });
    } else if (kind === 'Compensation' && !claim && !complaint && !ticket) throw err(422, 'Link the claim, complaint or ticket that justifies the compensation.', { complaint_id: 'Required.' });
    const reason = s(b.reason); if (!reason || reason.length < 5) throw err(422, 'Give the reason for the request.', { reason: 'Required.' });
    const cur = (s(b.currency) || (inv && inv.currency) || (claim && claim.currency) || 'XAF').toUpperCase(); if (!/^[A-Z]{3}$/.test(cur)) throw err(422, 'The currency must be a 3-letter code.', { currency: 'Invalid.' });
    return tx(async (t) => {
      let amount = num(b.requested_amount ?? b.amount);
      if (type === 'Full Refund' && (amount === null)) amount = R2(Number(inv.paid) - await refunds.prior(inv.id, 0, t));
      if (!(amount > 0) || Number.isNaN(amount)) throw err(422, 'The requested amount must be greater than zero.', { requested_amount: 'Required.' });
      if (/Refund/.test(type)) { const remaining = R2(Number(inv.paid) - await refunds.prior(inv.id, 0, t)); if (amount > remaining + 0.0001) throw err(422, `The refund cannot exceed what was paid and not yet refunded (${remaining}).`, { requested_amount: 'Exceeds paid amount.' }); if (type === 'Full Refund' && Math.abs(amount - remaining) > 0.01) throw err(422, `A full refund must equal the remaining paid amount (${remaining}). Use Partial Refund for less.`, { requested_amount: 'Not a full refund.' }); }
      const dup = await one("SELECT number FROM support_refund_requests WHERE type = :ty AND status NOT IN ('Rejected','Cancelled') AND ((:c > 0 AND claim_id = :c) OR (:p > 0 AND complaint_id = :p AND :c = 0 AND invoice_id IS NULL) OR (:i > 0 AND invoice_id = :i AND type IN ('Full Refund') ))", { ty: type, c: claim ? claim.id : 0, p: complaint ? complaint.id : 0, i: inv ? inv.id : 0 }, t);
      if (dup) throw err(409, `A ${type} request (${dup.number}) is already active for this record. Edit or cancel it instead of creating a duplicate.`);
      if (claim) { const approvedCap = claim.approved_amount != null ? Number(claim.approved_amount) : Number(claim.claimed); const used = Number((await one("SELECT COALESCE(SUM(requested_amount),0) n FROM support_refund_requests WHERE claim_id = :i AND status NOT IN ('Rejected','Cancelled')", { i: claim.id }, t)).n); if (amount + used > approvedCap + 0.0001) throw err(422, `Requests for this claim cannot exceed ${approvedCap} (already requested: ${used}).`, { requested_amount: 'Exceeds claim.' }); }
      const id = await K.newRow('support_refund_requests', 'RFD', { kind, type, claim_id: claim ? claim.id : null, complaint_id: complaint ? complaint.id : (claim && claim.complaint_id) || null, ticket_id: ticket ? ticket.id : (claim && claim.ticket_id) || null, customer_id: customerId, invoice_id: inv ? inv.id : null, booking_id: (sh && sh.booking_id) || (inv && inv.booking_id) || null, shipment_id: sh ? sh.id : null,
        requested_amount: amount, currency: cur, reason, evidence_notes: s(b.evidence_notes), requested_by: u.id, status: 'Draft', payment_status: 'Unpaid' }, t);
      if (claim) await upd('claims', claim.id, { settlement_status: 'Requested' }, t);
      await log('refund', id, 'created', { actor: A(u), to: 'Draft', detail: `${type} of ${amount} ${cur}`, sensitive: true }, t); return id;
    }).then((id) => refunds.get(id, u));
  },
  async row(id, u) { const r = await one(`${RSEL} WHERE r.id = :i`, { i: parseInt(id, 10) || 0 }); if (!r) throw err(404, 'Request not found.'); return rDecor(r); },
  async get(id, u) {
    const r = await refunds.row(id, u); const m = (p) => can(u, p); const a = [];
    if (m('refund_create') && ['Draft', 'Pending Approval'].includes(r.status)) a.push('edit'); if (m('refund_create') && r.status === 'Draft') a.push('submit'); if (m('refund_verify') && r.status === 'Pending Approval') a.push('verify'); if (m('refund_approve') && r.status === 'Pending Approval') { let ok = true; try { await refunds.authority(r.requested_amount, r.currency, u); } catch (e) { ok = false; } if (ok) a.push('approve', 'reject'); }
    if (m('refund_process') && r.status === 'Approved') a.push('process'); if (m('refund_process') && r.status === 'Processing') a.push('confirm_payment', 'fail_payment'); if (m('refund_create') && ['Draft', 'Pending Approval', 'Approved'].includes(r.status)) a.push('cancel'); if (m('refund_create') && ['Draft', 'Pending Approval'].includes(r.status)) a.push('evidence');
    return { refund: r, attachments: await K.attachmentsOf('refund', r.id), activities: await K.activities('refund', r.id), payment: r.payment_transaction_id ? await one('SELECT id, reference, amount, currency, method, status, paid_on, journal_entry_id FROM payment_transactions WHERE id = :i', { i: r.payment_transaction_id }) : null,
      claim: r.claim_id ? await one('SELECT id, number, status, claimed, approved_amount FROM claims WHERE id = :i', { i: r.claim_id }) : null, actions: a };
  },
  async list(qs, u, own) {
    const w = ['1=1']; const r = {}; if (own) { w.push('r.customer_id = :own'); r.own = own.id; }
    filt(qs, { status: 'r.status', type: 'r.type', kind: 'r.kind', payment_status: 'r.payment_status', customer_id: 'r.customer_id', claim_id: 'r.claim_id', complaint_id: 'r.complaint_id', requested_by: 'r.requested_by', invoice_id: 'r.invoice_id', shipment_id: 'r.shipment_id' }, w, r); dayRange(qs, 'r.created_at', w, r);
    if (s(qs.q)) { w.push("(LOWER(r.number) LIKE :q OR LOWER(COALESCE(c.name,'')) LIKE :q OR LOWER(COALESCE(r.settlement_ref,'')) LIKE :q OR LOWER(COALESCE(cl.number,'')) LIKE :q OR LOWER(COALESCE(inv.number,'')) LIKE :q)"); r.q = likeQ(qs); }
    const pg = pageOf(qs); const sort = { created_at: 'r.created_at', status: 'r.status', requested_amount: 'r.requested_amount', number: 'r.number' }[qs.sort] || 'r.id'; const dir = String(qs.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const total = Number((await one(`SELECT COUNT(*) n FROM support_refund_requests r LEFT JOIN customers c ON c.id = r.customer_id LEFT JOIN claims cl ON cl.id = r.claim_id LEFT JOIN invoices inv ON inv.id = r.invoice_id WHERE ${w.join(' AND ')}`, r)).n);
    return { items: (await q(`${RSEL} WHERE ${w.join(' AND ')} ORDER BY ${sort} ${dir}, r.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r)).map(rDecor), meta: paged(qs, total, pg) };
  },
  async mutate(id, u, fn) { await refunds.row(id, u); return tx(async (t) => { const r = await lock('support_refund_requests', id, t); if (!r) throw err(404, 'Request not found.'); await fn(r, t); }); },
  async edit(id, b, u) {
    need(u, 'refund_create');
    await refunds.mutate(id, u, async (r, t) => {
      if (!['Draft', 'Pending Approval'].includes(r.status)) throw err(409, `A ${r.status.toLowerCase()} request can no longer be edited.`); const set = {};
      if (b.reason !== undefined) { if (!s(b.reason) || s(b.reason).length < 5) throw err(422, 'Give the reason for the request.', { reason: 'Required.' }); set.reason = s(b.reason); } if (b.evidence_notes !== undefined) set.evidence_notes = s(b.evidence_notes);
      const amt = b.requested_amount ?? b.amount; if (amt !== undefined) {
        const v = num(amt); if (!(v > 0)) throw err(422, 'The requested amount must be greater than zero.', { requested_amount: 'Invalid.' });
        if (r.invoice_id && /Refund/.test(r.type)) { const inv = await one('SELECT paid FROM invoices WHERE id = :i', { i: r.invoice_id }, t); const remaining = R2(Number(inv.paid) - await refunds.prior(r.invoice_id, r.id, t)); if (v > remaining + 0.0001) throw err(422, `The refund cannot exceed what was paid and not yet refunded (${remaining}).`, { requested_amount: 'Exceeds paid amount.' }); if (r.type === 'Full Refund' && Math.abs(v - remaining) > 0.01) throw err(422, `A full refund must equal the remaining paid amount (${remaining}).`, { requested_amount: 'Not a full refund.' }); }
        if (r.claim_id) { const cl = await one('SELECT claimed, approved_amount FROM claims WHERE id = :i', { i: r.claim_id }, t); const cap = cl.approved_amount != null ? Number(cl.approved_amount) : Number(cl.claimed); const used = Number((await one("SELECT COALESCE(SUM(requested_amount),0) n FROM support_refund_requests WHERE claim_id = :i AND id <> :x AND status NOT IN ('Rejected','Cancelled')", { i: r.claim_id, x: r.id }, t)).n); if (v + used > cap + 0.0001) throw err(422, `Requests for this claim cannot exceed ${cap}.`, { requested_amount: 'Exceeds claim.' }); }
        set.requested_amount = v;
      }
      if (!Object.keys(set).length) throw err(422, 'Nothing to update.'); if (r.status === 'Pending Approval') { set.status = 'Draft'; set.verified_by = null; set.verified_at = null; set.verification = null; }
      await upd('support_refund_requests', r.id, set, t); await log('refund', r.id, 'edited', { actor: A(u), from: r.status, to: set.status || r.status, detail: `Updated: ${Object.keys(set).filter((k) => !['verified_by', 'verified_at', 'verification'].includes(k)).join(', ')}`, sensitive: true }, t);
    }); return refunds.get(id, u);
  },
  async evidence(id, files, u) { need(u, 'refund_create'); await refunds.mutate(id, u, async (r, t) => { if (!['Draft', 'Pending Approval'].includes(r.status)) throw err(409, 'Evidence can only be added before approval.'); const f = await K.saveFiles(files, { entity: 'refund', id: r.id, kind: 'evidence', uploader: A(u), visibility: 'internal' }, t); await log('refund', r.id, 'evidence_added', { actor: A(u), detail: f.map((x) => x.filename).join(', ') }, t); }); return refunds.get(id, u); },
  async submit(id, b, u) {
    need(u, 'refund_create');
    await refunds.mutate(id, u, async (r, t) => {
      if (r.status !== 'Draft') throw err(409, 'Only a draft request can be submitted.'); const att = await one("SELECT COUNT(*) n FROM support_attachments WHERE entity = 'refund' AND entity_id = :i", { i: r.id }, t);
      if (!Number(att.n) && !s(r.evidence_notes) && !r.claim_id && !r.complaint_id) throw err(422, 'Attach the supporting evidence (or link the claim / complaint) before submitting.', { evidence: 'Required.' });
      if (['Cargo Damage Compensation', 'Cargo Loss Compensation'].includes(r.type)) { const cl = await one('SELECT status FROM claims WHERE id = :i', { i: r.claim_id }, t); if (!cl || !['Approved', 'Compensation Processing'].includes(norm(cl.status))) throw err(422, 'The claim must be approved before cargo compensation can be submitted.', { claim_id: 'Not approved.' }); }
      await upd('support_refund_requests', r.id, { status: 'Pending Approval' }, t); await log('refund', r.id, 'submitted', { actor: A(u), from: 'Draft', to: 'Pending Approval', detail: s(b.note), sensitive: true }, t);
    }); return refunds.get(id, u);
  },
  /** Finance review: recomputes the checks on the server (invoice, previous refunds, evidence, claim) rather than trusting the client. */
  async verify(id, b, u) {
    need(u, 'refund_verify');
    await refunds.mutate(id, u, async (r, t) => {
      if (r.status !== 'Pending Approval') throw err(409, 'Only a request that is pending approval can be verified.'); const checks = {}; const problems = [];
      if (r.invoice_id) { const inv = await one('SELECT number, paid, amount, customer_id FROM invoices WHERE id = :i', { i: r.invoice_id }, t); const prior = await refunds.prior(r.invoice_id, r.id, t); const remaining = R2(Number(inv.paid) - prior); checks.invoice = { number: inv.number, paid: Number(inv.paid), previous_refunds: prior, refundable: remaining, ok: Number(inv.customer_id) === Number(r.customer_id) && (!/Refund/.test(r.type) || Number(r.requested_amount) <= remaining + 0.0001) }; if (!checks.invoice.ok) problems.push('invoice / previous refunds check failed'); }
      else if (/Refund/.test(r.type)) problems.push('no invoice is linked');
      if (r.claim_id) { const cl = await one('SELECT number, status, approved_amount FROM claims WHERE id = :i', { i: r.claim_id }, t); const okc = ['Approved', 'Compensation Processing'].includes(norm(cl.status)) || !['Cargo Damage Compensation', 'Cargo Loss Compensation'].includes(r.type); checks.claim = { number: cl.number, status: norm(cl.status), ok: okc }; if (!okc) problems.push('the claim is not approved'); }
      const att = await one("SELECT COUNT(*) n FROM support_attachments WHERE entity = 'refund' AND entity_id = :i", { i: r.id }, t); checks.evidence = { files: Number(att.n), ok: Number(att.n) > 0 || !!s(r.evidence_notes) || !!r.claim_id || !!r.complaint_id }; if (!checks.evidence.ok) problems.push('no supporting evidence');
      if (problems.length) throw err(422, `Verification failed: ${problems.join('; ')}.`, { verification: problems });
      await upd('support_refund_requests', r.id, { verified_by: u.id, verified_at: new Date(), verification: JSON.stringify({ ...checks, note: s(b.note) }), reviewed_by: u.id }, t); await log('refund', r.id, 'verified', { actor: A(u), detail: `Invoice, previous refunds and evidence verified${s(b.note) ? ` — ${s(b.note)}` : ''}`, sensitive: true, meta: checks }, t);
    }); return refunds.get(id, u);
  },
  async authority(amount, cur, u) {
    const cfg = await K.settings(); const base = Number(amount) * await refunds.fxToBase(cur); const levels = cfg.refundLevels.length ? cfg.refundLevels : [{ up_to: null, roles: ['super_admin'] }];
    const idx = levels.findIndex((l) => l.up_to === null || l.up_to === undefined || base <= Number(l.up_to)); const lv = levels[idx < 0 ? levels.length - 1 : idx];
    if (!lv.roles.includes(K.roleOf(u))) throw err(403, `Approval of ${Math.round(base).toLocaleString('en-US')} (base currency) requires one of: ${lv.roles.join(', ')}.`); return (idx < 0 ? levels.length : idx + 1);
  },
  async approve(id, b, u) {
    need(u, 'refund_approve'); let ru;
    await refunds.mutate(id, u, async (r, t) => {
      if (r.status !== 'Pending Approval') throw err(409, 'Only a request that is pending approval can be approved.'); if (!r.verified_at) throw err(422, 'Finance must verify the invoice, previous refunds and evidence before approval.', { verification: 'Required.' });
      if (r.requested_by && Number(r.requested_by) === Number(u.id)) throw err(403, 'Separation of duties: you cannot approve a request you raised.');
      const amt = num(b.approved_amount ?? b.approved ?? r.requested_amount); if (!(amt > 0) || Number.isNaN(amt)) throw err(422, 'Enter the approved amount.', { approved_amount: 'Required.' }); if (amt > Number(r.requested_amount) + 0.0001) throw err(422, `The approved amount cannot exceed the requested amount (${r.requested_amount}).`, { approved_amount: 'Too high.' });
      const level = await refunds.authority(amt, r.currency, u); ru = r;
      await upd('support_refund_requests', r.id, { status: 'Approved', approved_amount: amt, approved_by: u.id, approved_at: new Date(), reviewed_by: u.id, approval_level: level, payment_status: 'Unpaid', rejection_reason: null }, t);
      await log('refund', r.id, 'approved', { actor: A(u), from: r.status, to: 'Approved', detail: `Approved ${amt} of ${r.requested_amount} ${r.currency} (level ${level}). Payment is a separate step.${s(b.note) ? ` ${s(b.note)}` : ''}`, sensitive: true, meta: { approved: amt, level } }, t);
      await finU().approvalLog(u, 'support_refund', r.id, 'approve', r.status, 'Approved', amt, s(b.note), t); await finU().audit(u, 'support_refund', r.id, 'approved', { number: r.number, approved: amt, requested: Number(r.requested_amount) }, t);
      if (r.claim_id) await log('claim', r.claim_id, 'refund_approved', { actor: A(u), detail: `Compensation request ${r.number} approved for ${amt}`, sensitive: true }, t);
      ru.approved_amount = amt;
    });
    await notifyParty({ customer_id: ru.customer_id }, 'refund_approved', ru.kind === 'Refund' ? 'Refund approved' : 'Compensation approved', `${ru.number}: ${ru.approved_amount} ${ru.currency} approved. Payment will follow once Finance processes it.`, { refund_id: ru.id, kind: 'refund' }); return refunds.get(id, u);
  },
  async reject(id, b, u) {
    need(u, 'refund_approve'); const why = s(b.rejection_reason || b.reason); if (!why || why.length < 3) throw err(422, 'A rejection reason is required.', { rejection_reason: 'Required.' }); let ru;
    await refunds.mutate(id, u, async (r, t) => {
      if (r.status !== 'Pending Approval') throw err(409, 'Only a request that is pending approval can be rejected.'); ru = r; await upd('support_refund_requests', r.id, { status: 'Rejected', rejection_reason: why.slice(0, 500), reviewed_by: u.id, approved_at: new Date() }, t);
      await log('refund', r.id, 'rejected', { actor: A(u), from: r.status, to: 'Rejected', detail: why, sensitive: true }, t); await finU().approvalLog(u, 'support_refund', r.id, 'reject', r.status, 'Rejected', r.requested_amount, why, t);
      if (r.claim_id && !(await one("SELECT id FROM support_refund_requests WHERE claim_id = :c AND id <> :i AND status NOT IN ('Rejected','Cancelled')", { c: r.claim_id, i: r.id }, t))) await upd('claims', r.claim_id, { settlement_status: 'None' }, t);
    });
    await notifyParty({ customer_id: ru.customer_id }, 'refund_rejected', 'Request not approved', `${ru.number} was not approved: ${why.slice(0, 140)}`, { refund_id: ru.id, kind: 'refund' }); return refunds.get(id, u);
  },
  /** Hands an approved request to Finance's payment queue. Nothing is paid here. */
  async process(id, b, u) {
    need(u, 'refund_process'); const method = pick(b.payment_method || b.method, 'Payment method', METHODS);
    await refunds.mutate(id, u, async (r, t) => {
      if (r.status !== 'Approved') throw err(409, 'Only an approved request can be sent for processing.'); if (r.payment_status === 'Paid') throw err(409, 'This request is already paid.');
      await upd('support_refund_requests', r.id, { status: 'Processing', payment_status: 'Processing', payment_method: method, processed_by: u.id, processing_at: new Date() }, t);
      await log('refund', r.id, 'processing', { actor: A(u), from: 'Approved', to: 'Processing', detail: `Queued with Finance via ${method}. Awaiting the actual payment reference.`, sensitive: true }, t);
      if (r.claim_id) { await upd('claims', r.claim_id, { status: 'Compensation Processing', settlement_status: 'Processing' }, t); await log('claim', r.claim_id, 'compensation_processing', { actor: A(u), to: 'Compensation Processing', detail: `Compensation ${r.number} sent to Finance`, sensitive: true }, t); }
      await finU().audit(u, 'support_refund', r.id, 'processing', { number: r.number, amount: r.approved_amount, method }, t); await finU().notify('support_refund_ready', `Refund to pay: ${r.number}`, `${r.approved_amount} ${r.currency} via ${method}`, { audience: 'staff', ref: r.number }, t);
    });
    if (s(b.payment_reference || b.reference)) return refunds.confirmPayment(id, b, u); return refunds.get(id, u);
  },
  /** Records a payment that Finance actually made. Needs the real bank / mobile-money reference; posts through the finance ledger. No transfer is initiated by this system. */
  async confirmPayment(id, b, u) {
    need(u, 'refund_process'); if (!finU() || !require('../../finance/Perms').can(u, 'record_payments')) throw err(403, 'You need the Finance "record payments" permission to confirm a payment.');
    const ref = s(b.payment_reference || b.reference); if (!ref) throw err(422, 'Enter the actual payment reference from the bank / mobile-money transfer.', { payment_reference: 'Required.' }); const paidOn = s(b.paid_on) || K.today(); if (!K.isDay(paidOn) || paidOn > K.today()) throw err(422, 'The payment date must be valid and not in the future.', { paid_on: 'Invalid.' });
    let ru; let cu;
    await fin().init(); await refunds.mutate(id, u, async (r, t) => {
      if (r.status !== 'Processing') throw err(409, 'Only a request that is being processed can be marked paid.'); if (r.payment_transaction_id) throw err(409, 'A payment is already recorded for this request.');
      if (await one('SELECT id FROM payment_transactions WHERE reference = :r', { r: ref.slice(0, 60) }, t)) throw err(409, 'This payment reference has already been used.', { payment_reference: 'Duplicate.' });
      const method = r.payment_method || pick(b.payment_method, 'Payment method', METHODS); const cust = await one('SELECT name FROM customers WHERE id = :i', { i: r.customer_id }, t); const amt = Number(r.approved_amount);
      const cash = await fin().cashAccountFor({ method, bank_account_id: b.bank_account_id || null, currency: r.currency }, t);
      const pid = await ins('payment_transactions', { reference: ref.slice(0, 60), direction: 'out', payee_type: 'customer', payee_id: r.customer_id, payee_name: cust ? cust.name : null, source_type: 'support_refund', source_id: r.id, amount: money(amt), currency: r.currency, method, bank_account_id: b.bank_account_id || null, status: 'Completed', paid_on: paidOn, notes: `${r.kind} ${r.number}`, created_by: u.id }, t);
      const je = await fin().post({ date: paidOn, memo: `${r.kind} ${r.number} – ${cust ? cust.name : r.customer_id}`, source_type: 'support_refund', source_id: r.id, event: 'pay', currency: r.currency, user: u, lines: [{ account: r.kind === 'Refund' ? '4800' : '6900', debit: money(amt), party_type: 'customer', party_id: r.customer_id }, { account: cash, credit: money(amt), memo: ref }] }, t);
      await upd('payment_transactions', pid, { journal_entry_id: je.id }, t);
      await upd('support_refund_requests', r.id, { status: 'Paid', payment_status: 'Paid', settlement_ref: ref.slice(0, 80), payment_transaction_id: pid, paid_at: new Date() }, t);
      await log('refund', r.id, 'paid', { actor: A(u), from: 'Processing', to: 'Paid', detail: `Payment confirmed, reference ${ref}`, sensitive: true, meta: { reference: ref, payment_transaction_id: pid } }, t); await finU().audit(u, 'support_refund', r.id, 'paid', { number: r.number, reference: ref, amount: amt }, t);
      if (r.claim_id) {
        const cl = await one('SELECT id, status, approved_amount FROM claims WHERE id = :i', { i: r.claim_id }, t); const paid = Number((await one("SELECT COALESCE(SUM(approved_amount),0) n FROM support_refund_requests WHERE claim_id = :i AND status = 'Paid'", { i: r.claim_id }, t)).n);
        if (cl.approved_amount != null && paid + 0.0001 >= Number(cl.approved_amount)) { await upd('claims', cl.id, { status: 'Settled', settlement_status: 'Settled' }, t); await log('claim', cl.id, 'settled', { actor: A(u), to: 'Settled', detail: `Settled with payment ${ref}`, visibility: 'public', sensitive: true }, t); }
      }
      if (r.complaint_id) await log('complaint', r.complaint_id, 'refund_paid', { actor: A(u), detail: `${r.number} paid (${ref})`, visibility: 'public' }, t); if (r.ticket_id) await log('ticket', r.ticket_id, 'refund_paid', { actor: A(u), detail: `${r.number} paid`, visibility: 'public' }, t);
      ru = r; cu = r.customer_id; ru.approved = amt;
    });
    await notifyParty({ customer_id: cu }, 'refund_processed', ru.kind === 'Refund' ? 'Refund processed' : 'Compensation paid', `${ru.number}: ${ru.approved} ${ru.currency} was paid. Reference ${ref}.`, { refund_id: ru.id, kind: 'refund' }); return refunds.get(id, u);
  },
  async failPayment(id, b, u) {
    need(u, 'refund_process'); const why = s(b.reason); if (!why) throw err(422, 'Say why the payment failed.', { reason: 'Required.' });
    await refunds.mutate(id, u, async (r, t) => { if (r.status !== 'Processing') throw err(409, 'Only a request being processed can be marked failed.'); await upd('support_refund_requests', r.id, { status: 'Approved', payment_status: 'Failed' }, t); await log('refund', r.id, 'payment_failed', { actor: A(u), from: 'Processing', to: 'Approved', detail: why, sensitive: true }, t); await finU().audit(u, 'support_refund', r.id, 'payment_failed', { reason: why }, t); }); return refunds.get(id, u);
  },
  async cancel(id, b, u) {
    need(u, 'refund_create'); const why = s(b.reason); if (!why) throw err(422, 'Say why the request is cancelled.', { reason: 'Required.' });
    await refunds.mutate(id, u, async (r, t) => {
      if (!['Draft', 'Pending Approval', 'Approved'].includes(r.status)) throw err(409, `A ${r.status.toLowerCase()} request cannot be cancelled.`); await upd('support_refund_requests', r.id, { status: 'Cancelled', rejection_reason: why.slice(0, 500) }, t); await log('refund', r.id, 'cancelled', { actor: A(u), from: r.status, to: 'Cancelled', detail: why, sensitive: true }, t);
      if (r.claim_id && !(await one("SELECT id FROM support_refund_requests WHERE claim_id = :c AND id <> :i AND status NOT IN ('Rejected','Cancelled')", { c: r.claim_id, i: r.id }, t))) await upd('claims', r.claim_id, { settlement_status: 'None' }, t);
    }); return refunds.get(id, u);
  },
  history: (id) => K.activities('refund', parseInt(id, 10) || 0),
  async appList(cust, qs) { const r = await refunds.list(qs, null, cust); return { items: r.items.filter((x) => x.status !== 'Draft').map(refunds.appView), meta: r.meta }; },
  appView: (r) => ({ id: r.id, number: r.number, kind: r.kind, type: r.type, status: r.status, payment_status: r.payment_status, requested_amount: Number(r.requested_amount), approved_amount: r.approved_amount == null ? null : Number(r.approved_amount), currency: r.currency, claim_number: r.claim_number || null, invoice_number: r.invoice_number || null, settlement_ref: r.status === 'Paid' ? r.settlement_ref : null, rejection_reason: r.status === 'Rejected' ? r.rejection_reason : null, paid_at: r.paid_at, created_at: r.created_at }),
  async appGet(cust, id) { const r = await refunds.row(id); if (Number(r.customer_id) !== Number(cust.id) || r.status === 'Draft') throw err(404, 'Request not found.'); return { ...refunds.appView(r), timeline: await K.activities('refund', r.id, { internal: false }) }; },
};

/* ═══════════════════════ escalations ═══════════════════════ */
const ESEL = `SELECT e.*, tu.name to_name, fu.name from_name, tk.number ticket_number, tk.party_type ticket_party, cp.number complaint_number, cl.number claim_number, tk.subject ticket_subject FROM support_escalations e LEFT JOIN users tu ON tu.id = e.to_user_id LEFT JOIN users fu ON fu.id = e.from_user_id LEFT JOIN tickets tk ON tk.id = e.ticket_id LEFT JOIN complaints cp ON cp.id = e.complaint_id LEFT JOIN claims cl ON cl.id = e.claim_id`;
const ESTAT = ['Open', 'In Progress', 'Resolved', 'Closed', 'Reopened']; const EOPEN = ['Open', 'In Progress', 'Reopened'];
const LEVEL_MIN = { 2: { respond: 240, resolve: 1440 }, 3: { respond: 120, resolve: 720 }, 4: { respond: 60, resolve: 240 } };
const ENTITY = { ticket: ['tickets', 'ticket_id'], complaint: ['complaints', 'complaint_id'], claim: ['claims', 'claim_id'] };
const escalations = {
  STATUSES: ESTAT,
  async levels() { const c = await K.settings(); return c.levels; },
  async pickOwner(level, branchId) {
    const lv = (await K.settings()).levels.find((l) => Number(l.level) === level); if (!lv) return null; const roles = lv.roles.filter((r) => r !== 'super_admin').concat(['super_admin']);
    for (const role of roles) { const u = await one(`SELECT id, name FROM users WHERE role = :r AND is_active = :a ${branchId ? 'AND (branch_id = :b OR branch_id IS NULL)' : ''} ORDER BY id LIMIT 1`, { r: role, a: true, b: branchId }); if (u) return u; } return null;
  },
  async create(b, actor, o = {}) {
    if (!o.auto) need(actor.user, 'escalation_manage'); const kinds = Object.keys(ENTITY).filter((k) => b[`${k}_id`]); if (kinds.length !== 1) throw err(422, 'Escalate exactly one ticket, complaint or claim.', { ticket_id: 'Required.' });
    const kind = kinds[0]; const [table, col] = ENTITY[kind]; const rec = await one(`SELECT * FROM ${table} WHERE id = :i AND deleted_at IS NULL`, { i: parseInt(b[`${kind}_id`], 10) || 0 }); if (!rec) throw err(404, `${kind[0].toUpperCase() + kind.slice(1)} not found.`);
    const reason = s(b.reason); if (!reason || reason.length < 3) throw err(422, 'Give the escalation reason.', { reason: 'Required.' });
    const cfg = await K.settings(); const maxL = Math.max(4, ...cfg.levels.map((l) => Number(l.level)));
    const cur = Number((await one(`SELECT COALESCE(MAX(level),1) l FROM support_escalations WHERE ${col} = :i AND status IN ('Open','In Progress','Reopened')`, { i: rec.id })).l) || 1; const base = Math.max(cur, Number(rec.escalation_level || 1)); const level = parseInt(b.level, 10) || base + 1;
    if (level <= base || level > maxL) throw err(422, `The escalation level must be between ${base + 1} and ${maxL}.`, { level: 'Invalid.' });
    if (await one(`SELECT id FROM support_escalations WHERE ${col} = :i AND level = :l AND status IN ('Open','In Progress','Reopened')`, { i: rec.id, l: level })) throw err(409, `This ${kind} is already escalated to level ${level}.`);
    if (kind === 'ticket' && !T.ACTIVE.includes(rec.status)) throw err(409, `The ticket is ${rec.status.toLowerCase()}.`); if (kind === 'complaint' && !CACTIVE.includes(rec.status)) throw err(409, `The complaint is ${rec.status.toLowerCase()}.`); if (kind === 'claim' && !CLACTIVE.includes(norm(rec.status))) throw err(409, `The claim is ${norm(rec.status).toLowerCase()}.`);
    let to = b.to_user_id ? await staffUser(b.to_user_id, 'to_user_id') : null; const lvCfg = cfg.levels.find((l) => Number(l.level) === level); if (to && lvCfg && !lvCfg.roles.includes(to.role)) throw err(422, `A level ${level} (${lvCfg.name}) owner must have one of the roles: ${lvCfg.roles.join(', ')}.`, { to_user_id: 'Wrong role.' });
    if (!to) to = await escalations.pickOwner(level, rec.branch_id); const mins = LEVEL_MIN[level] || LEVEL_MIN[4]; const now = new Date();
    const due = b.due_at ? K.D(b.due_at) : new Date(now.getTime() + mins.respond * 60000); const target = b.resolution_target_at ? K.D(b.resolution_target_at) : new Date(now.getTime() + mins.resolve * 60000); if (!due || !target) throw err(422, 'The due date is not valid.', { due_at: 'Invalid.' });
    const prevOwner = kind === 'ticket' ? rec.assignee_id : kind === 'complaint' ? rec.owner_id : rec.investigator_id; const prio = pick(b.priority, 'Priority', T.PRIORITIES, rec.priority || 'High'); const dept = s(b.department) ? pick(b.department, 'Department', T.DEPARTMENTS) : (lvCfg ? lvCfg.name : null);
    const id = await tx(async (t) => {
      const eid = await K.newRow('support_escalations', 'ES', { [col]: rec.id, level, reason: reason.slice(0, 500), from_user_id: prevOwner || null, to_user_id: to ? to.id : null, department: dept, priority: prio, due_at: due, resolution_target_at: target, notes: s(b.notes), status: 'Open', auto: !!o.auto, created_by: actor.id || null }, t);
      const set = { escalation_level: level }; if (kind === 'ticket') { set.escalated_at = now; if (to) set.assignee_id = to.id; if (prio !== rec.priority && T.PRIORITIES.indexOf(prio) > T.PRIORITIES.indexOf(rec.priority)) set.priority = prio; } else if (kind === 'complaint' && to) set.owner_id = to.id; else if (kind === 'claim' && to) set.investigator_id = to.id;
      if (kind === 'claim') delete set.escalation_level; await upd(table, rec.id, set, t);
      await log('escalation', eid, 'created', { actor, to: 'Open', detail: `Level ${level}${to ? ` → ${to.name}` : ''}: ${reason}`, sensitive: true }, t);
      await log(kind, rec.id, 'escalated', { actor, detail: `Escalated to level ${level}${to ? ` (${to.name})` : ''}: ${reason}`, visibility: 'public', meta: { level, escalation_id: eid } }, t); return eid;
    });
    await notifyParty(kind === 'ticket' ? rec : { customer_id: rec.customer_id }, 'escalated', `${kind[0].toUpperCase() + kind.slice(1)} escalated`, `${rec.number} has been escalated to senior staff and is being prioritised.`, { [`${kind}_id`]: rec.id, kind: kind === 'ticket' ? 'ticket' : kind });
    return escalations.get(id, actor.user);
  },
  /** system-triggered (SLA breach / emergency): same rules, no user permission, never throws into the caller's flow when already escalated */
  autoEscalate: async (kind, id, reason, level) => { try { return await escalations.create({ [`${kind}_id`]: id, reason, level: level || undefined }, K.SYSTEM, { auto: true }); } catch (e) { if (e.status === 409 || e.status === 422) return null; throw e; } },
  async row(id) { const r = await one(`${ESEL} WHERE e.id = :i`, { i: parseInt(id, 10) || 0 }); if (!r) throw err(404, 'Escalation not found.'); return { ...r, auto: !!Number(r.auto), sla_breached: !!Number(r.sla_breached), overdue: EOPEN.includes(r.status) && !!K.D(r.resolution_target_at) && K.D(r.resolution_target_at).getTime() < Date.now() }; },
  async get(id, u) {
    const e = await escalations.row(id); const m = (p) => can(u, p); const a = [];
    if (m('escalation_manage') && EOPEN.includes(e.status)) a.push('assign', 'update', 'request_evidence', 'resolve'); if (m('resolution_approve') && e.status === 'Resolved') a.push('close'); if (m('escalation_manage') && ['Resolved', 'Closed'].includes(e.status)) a.push('reopen');
    const kind = e.ticket_id ? 'ticket' : e.complaint_id ? 'complaint' : 'claim';
    return { escalation: e, kind, case_id: e.ticket_id || e.complaint_id || e.claim_id, activities: await K.activities('escalation', e.id), levels: (await K.settings()).levels, actions: a };
  },
  async list(qs, u) {
    const w = ['1=1']; const r = {}; filt(qs, { status: 'e.status', level: 'e.level', priority: 'e.priority', to_user_id: 'e.to_user_id', department: 'e.department', ticket_id: 'e.ticket_id', complaint_id: 'e.complaint_id', claim_id: 'e.claim_id' }, w, r); dayRange(qs, 'e.created_at', w, r);
    if (qs.status_group === 'open') w.push(`e.status IN (${inList(EOPEN)})`); if (qs.overdue === '1') { w.push(`e.status IN (${inList(EOPEN)}) AND e.resolution_target_at < :now`); r.now = new Date(); } if (qs.mine === '1') { w.push('e.to_user_id = :me'); r.me = u.id; }
    if (s(qs.q)) { w.push("(LOWER(e.number) LIKE :q OR LOWER(COALESCE(tk.number,'')) LIKE :q OR LOWER(COALESCE(cp.number,'')) LIKE :q OR LOWER(COALESCE(cl.number,'')) LIKE :q OR LOWER(e.reason) LIKE :q)"); r.q = likeQ(qs); }
    const pg = pageOf(qs); const sort = { created_at: 'e.created_at', level: 'e.level', due_at: 'e.due_at', status: 'e.status' }[qs.sort] || 'e.id'; const dir = String(qs.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const total = Number((await one(`SELECT COUNT(*) n FROM support_escalations e LEFT JOIN tickets tk ON tk.id = e.ticket_id LEFT JOIN complaints cp ON cp.id = e.complaint_id LEFT JOIN claims cl ON cl.id = e.claim_id WHERE ${w.join(' AND ')}`, r)).n);
    const items = (await q(`${ESEL} WHERE ${w.join(' AND ')} ORDER BY ${sort} ${dir}, e.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r)).map((x) => ({ ...x, overdue: EOPEN.includes(x.status) && !!K.D(x.resolution_target_at) && K.D(x.resolution_target_at).getTime() < Date.now() })); return { items, meta: paged(qs, total, pg) };
  },
  async mutate(id, u, fn) { await escalations.row(id); return tx(async (t) => { const e = await lock('support_escalations', id, t); await fn(e, t); }); },
  async assign(id, b, u) {
    need(u, 'escalation_manage'); const to = await staffUser(b.to_user_id, 'to_user_id');
    await escalations.mutate(id, u, async (e, t) => {
      if (!EOPEN.includes(e.status)) throw err(409, 'This escalation is no longer open.'); const lv = (await K.settings()).levels.find((l) => Number(l.level) === Number(e.level)); if (lv && !lv.roles.includes(to.role)) throw err(422, `A level ${e.level} (${lv.name}) owner must have one of the roles: ${lv.roles.join(', ')}.`, { to_user_id: 'Wrong role.' });
      const prev = await userName(e.to_user_id, t); await upd('support_escalations', e.id, { to_user_id: to.id, from_user_id: e.to_user_id || e.from_user_id, status: 'In Progress' }, t);
      if (e.ticket_id) await upd('tickets', e.ticket_id, { assignee_id: to.id }, t); else if (e.complaint_id) await upd('complaints', e.complaint_id, { owner_id: to.id }, t); else if (e.claim_id) await upd('claims', e.claim_id, { investigator_id: to.id }, t);
      await log('escalation', e.id, prev ? 'reassigned' : 'assigned', { actor: A(u), from: e.status, to: 'In Progress', detail: `${prev ? `${prev} → ` : ''}${to.name}`, sensitive: true }, t);
    }); return escalations.get(id, u);
  },
  async update(id, b, u) {
    need(u, 'escalation_manage');
    await escalations.mutate(id, u, async (e, t) => {
      if (!EOPEN.includes(e.status)) throw err(409, 'This escalation is no longer open.'); const set = {};
      if (b.priority !== undefined) set.priority = pick(b.priority, 'Priority', T.PRIORITIES); if (b.notes !== undefined) set.notes = s(b.notes); if (b.department !== undefined) set.department = s(b.department) ? pick(b.department, 'Department', T.DEPARTMENTS) : null; if (b.root_cause !== undefined) set.root_cause = s(b.root_cause) && String(s(b.root_cause)).slice(0, 255);
      for (const f of ['due_at', 'resolution_target_at']) if (b[f] !== undefined) { const d = K.D(b[f]); if (!d) throw err(422, `The ${f.replace(/_/g, ' ')} is not valid.`, { [f]: 'Invalid.' }); set[f] = d; }
      if (!Object.keys(set).length) throw err(422, 'Nothing to update.'); await upd('support_escalations', e.id, set, t); if (set.priority && e.ticket_id) await upd('tickets', e.ticket_id, { priority: set.priority }, t);
      await log('escalation', e.id, 'updated', { actor: A(u), detail: `Updated: ${Object.keys(set).join(', ')}`, sensitive: true }, t);
    }); return escalations.get(id, u);
  },
  async requestEvidence(id, b, u) {
    need(u, 'escalation_manage'); const info = s(b.info_request || b.message); if (!info) throw err(422, 'Say what additional evidence is needed.', { info_request: 'Required.' }); let eu;
    await escalations.mutate(id, u, async (e, t) => { if (!EOPEN.includes(e.status)) throw err(409, 'This escalation is no longer open.'); eu = e; await upd('support_escalations', e.id, { info_request: info }, t); if (e.ticket_id) { const tk = await lock('tickets', e.ticket_id, t); if (['Open', 'Assigned', 'In Progress', 'Reopened', 'New'].includes(tk.status)) await upd('tickets', tk.id, { status: 'Pending Customer Response' }, t); } await log('escalation', e.id, 'evidence_requested', { actor: A(u), detail: info }, t); });
    const rec = eu.ticket_id ? await one('SELECT * FROM tickets WHERE id = :i', { i: eu.ticket_id }) : { customer_id: (await one(`SELECT customer_id FROM ${eu.complaint_id ? 'complaints' : 'claims'} WHERE id = :i`, { i: eu.complaint_id || eu.claim_id })).customer_id };
    await notifyParty(rec, 'info_requested', 'More information needed', info.slice(0, 160), { kind: eu.ticket_id ? 'ticket' : (eu.complaint_id ? 'ticket' : 'claim'), ticket_id: eu.ticket_id || undefined }); return escalations.get(id, u);
  },
  async resolve(id, b, u) {
    need(u, 'escalation_manage'); const res = s(b.resolution || b.resolution_notes); const rc = s(b.root_cause); if (!res || res.length < 3) throw err(422, 'Record the resolution action.', { resolution: 'Required.' }); if (!rc) throw err(422, 'Record the root cause.', { root_cause: 'Required.' }); let eu;
    await escalations.mutate(id, u, async (e, t) => {
      if (!EOPEN.includes(e.status)) throw err(409, 'This escalation is no longer open.'); eu = e; const at = new Date(); const late = !!K.D(e.resolution_target_at) && K.D(e.resolution_target_at).getTime() < at.getTime();
      await upd('support_escalations', e.id, { status: 'Resolved', resolution: res, root_cause: rc.slice(0, 255), resolved_by: u.id, resolved_at: at, sla_breached: late || !!Number(e.sla_breached) }, t); await log('escalation', e.id, 'resolved', { actor: A(u), from: e.status, to: 'Resolved', detail: `${res} (root cause: ${rc})`.slice(0, 500), sensitive: true }, t);
    });
    if (b.resolve_case && eu.ticket_id) await T.resolve(eu.ticket_id, { resolution_notes: res, root_cause: rc, force: true }, u).catch(() => {});
    const rec = eu.ticket_id ? await one('SELECT * FROM tickets WHERE id = :i', { i: eu.ticket_id }) : { customer_id: (await one(`SELECT customer_id FROM ${eu.complaint_id ? 'complaints' : 'claims'} WHERE id = :i`, { i: eu.complaint_id || eu.claim_id })).customer_id };
    await notifyParty(rec, 'escalation_resolved', 'Escalation resolved', `The escalation on ${eu.ticket_number || eu.number} was resolved: ${res.slice(0, 140)}`, { kind: eu.ticket_id ? 'ticket' : 'claim', ticket_id: eu.ticket_id || undefined }); return escalations.get(id, u);
  },
  async close(id, b, u) {
    need(u, 'resolution_approve');
    await escalations.mutate(id, u, async (e, t) => {
      if (e.status !== 'Resolved') throw err(409, 'Only a resolved escalation can be closed.'); if (e.resolved_by && Number(e.resolved_by) === Number(u.id) && K.roleOf(u) !== 'super_admin') throw err(403, 'Separation of duties: the person who resolved the escalation cannot approve its closure.');
      await upd('support_escalations', e.id, { status: 'Closed', closed_by: u.id, closed_at: new Date() }, t); await log('escalation', e.id, 'closed', { actor: A(u), from: 'Resolved', to: 'Closed', detail: s(b.note), sensitive: true }, t);
      const col = e.ticket_id ? ['tickets', e.ticket_id, 'ticket_id'] : e.complaint_id ? ['complaints', e.complaint_id, 'complaint_id'] : null; if (col && !(await one(`SELECT id FROM support_escalations WHERE ${col[2]} = :i AND id <> :x AND status IN ('Open','In Progress','Reopened')`, { i: col[1], x: e.id }, t))) await upd(col[0], col[1], { escalation_level: 1 }, t);
    }); return escalations.get(id, u);
  },
  async reopen(id, b, u) {
    need(u, 'escalation_manage'); const why = s(b.reason || b.note); if (!why) throw err(422, 'Explain why the escalation is reopened.', { reason: 'Required.' });
    await escalations.mutate(id, u, async (e, t) => { if (!['Resolved', 'Closed'].includes(e.status)) throw err(409, 'Only a resolved or closed escalation can be reopened.'); await upd('support_escalations', e.id, { status: 'Reopened', resolved_at: null, resolved_by: null, closed_at: null, closed_by: null }, t); if (e.ticket_id) await upd('tickets', e.ticket_id, { escalation_level: e.level }, t); await log('escalation', e.id, 'reopened', { actor: A(u), from: e.status, to: 'Reopened', detail: why, sensitive: true }, t); }); return escalations.get(id, u);
  },
  history: (id) => K.activities('escalation', parseInt(id, 10) || 0),
};

/* ═══════════════════════ SLA monitor ═══════════════════════ */
/** Idempotent: each ticket moves ok → warned → breached at most once; auto-escalation never duplicates an open level. */
async function sweep(now = new Date()) {
  const cfg = await K.settings(); const out = { warned: 0, breached: 0, escalated: 0, followups: 0 };
  const rows = await q(`SELECT t.id, t.number, t.status, t.created_at, t.first_response_at, t.first_response_due_at, t.due_at, t.sla_state, t.sla_policy_id, t.escalation_level, t.assignee_id, t.followup_at, t.party_type, t.customer_id, t.driver_id, t.transporter_id FROM tickets t WHERE t.deleted_at IS NULL AND t.status IN (${inList(T.ACTIVE)})`);
  for (const r of rows) {
    const due = K.D(r.due_at); const frDue = K.D(r.first_response_due_at); const created = K.D(r.created_at) || now;
    if (r.sla_state !== 'breached') {
      const frBreach = !r.first_response_at && frDue && frDue.getTime() < now.getTime(); const resBreach = due && due.getTime() < now.getTime();
      if (frBreach || resBreach) {
        await tx(async (t) => { await upd('tickets', r.id, { sla_state: 'breached', sla_breached_at: now }, t); await log('ticket', r.id, 'sla_breached', { detail: resBreach ? 'Resolution SLA breached' : 'First-response SLA breached', meta: { first_response: !resBreach } }, t); }); out.breached++;
        const pol = r.sla_policy_id ? await one('SELECT auto_escalate FROM support_sla_policies WHERE id = :i', { i: r.sla_policy_id }) : { auto_escalate: true };
        if (pol && Number(pol.auto_escalate) && Number(r.escalation_level) < 4) { const e = await escalations.autoEscalate('ticket', r.id, `SLA breached on ${r.number}`, Number(r.escalation_level) + 1); if (e) out.escalated++; }
      } else if (r.sla_state === 'ok' && due && (now.getTime() - created.getTime()) / Math.max(1, due.getTime() - created.getTime()) >= cfg.warn) {
        await tx(async (t) => { await upd('tickets', r.id, { sla_state: 'warned', sla_warned_at: now }, t); await log('ticket', r.id, 'sla_warning', { detail: `${Math.round(cfg.warn * 100)}% of the resolution window used` }, t); }); out.warned++;
      }
    }
    if (r.followup_at && K.D(r.followup_at).getTime() <= now.getTime()) { await tx(async (t) => { await upd('tickets', r.id, { followup_at: null }, t); await log('ticket', r.id, 'followup_due', { detail: `Follow-up due (${K.D(r.followup_at).toISOString()})` }, t); }); out.followups++; }
  }
  return out;
}
let timer = null; const startSweeper = () => { if (timer || process.env.DISABLE_HEARTBEAT === '1' || process.env.APP_ENV === 'test') return; timer = setInterval(() => sweep().catch((e) => console.error('[support-sla]', e.message)), 5 * 60000); timer.unref(); };

/** Staff bell: what needs this user's attention (computed live, no separate notification store). */
async function bellItems(u) {
  if (!u || !can(u, 'view')) return []; const out = []; const now = new Date(); const n = async (sql, r) => Number((await one(sql, r)).n);
  try {
    const mine = await n(`SELECT COUNT(*) n FROM tickets WHERE deleted_at IS NULL AND assignee_id = :u AND sla_state = 'breached' AND status IN (${inList(T.ACTIVE)})`, { u: u.id }); if (mine) out.push([`${mine} SLA-breached ticket${mine > 1 ? 's' : ''}`, 'Assigned to you', '', 'pink', 'alert-triangle', ['support', 'customer-tickets']]);
    const esc = await n("SELECT COUNT(*) n FROM support_escalations WHERE to_user_id = :u AND status IN ('Open','In Progress','Reopened')", { u: u.id }); if (esc) out.push([`${esc} escalation${esc > 1 ? 's' : ''} assigned to you`, 'Review and resolve', '', 'yellow', 'siren', ['support', 'escalations']]);
    if (can(u, 'ticket_assign')) { const un = await n("SELECT COUNT(*) n FROM tickets WHERE deleted_at IS NULL AND assignee_id IS NULL AND status IN ('New','Open')"); if (un) out.push([`${un} unassigned ticket${un > 1 ? 's' : ''}`, 'Waiting for an agent', '', 'blue', 'inbox', ['support', 'customer-tickets']]); }
    if (can(u, 'claim_approve')) { const c = await n("SELECT COUNT(*) n FROM claims WHERE deleted_at IS NULL AND status = 'Pending Approval'"); if (c) out.push([`${c} claim${c > 1 ? 's' : ''} awaiting approval`, 'Damage & loss claims', '', 'purple', 'shield-alert', ['support', 'claims']]); }
    if (can(u, 'refund_approve') || can(u, 'refund_verify')) { const c = await n("SELECT COUNT(*) n FROM support_refund_requests WHERE status = 'Pending Approval'"); if (c) out.push([`${c} refund / compensation request${c > 1 ? 's' : ''} to review`, 'Refund & Compensation Approval', '', 'green', 'check-square', ['support', 'refund-compensation']]); }
    if (can(u, 'refund_process')) { const c = await n("SELECT COUNT(*) n FROM support_refund_requests WHERE status IN ('Approved','Processing')"); if (c) out.push([`${c} approved refund${c > 1 ? 's' : ''} awaiting payment`, 'Finance queue', '', 'sky', 'wallet', ['support', 'refund-compensation']]); }
  } catch (e) { /* the bell must never break a page */ }
  return out;
}

module.exports = { complaints, claims, refunds, escalations, sweep, startSweeper, bellItems, autoEscalate: escalations.autoEscalate, shipmentFor, norm, klass, CLACTIVE, CACTIVE };
