'use strict';
/** Exceptions, extra charges, claims, settlement, closure, audited overrides, split shipments, versioned rules and the role-filtered read views. */
const K = require('./AirFreightCore');
const C = require('../support/AirConfig');
const AF = require('./AirFreight');
const Ops = require('./AirFreightOps');
const { q, one, run, insert, update, J, bad, conflict, need, num, money, move, event, audit, act, toCustomer, toPartner, SYSTEM, ApiError, sequelize } = K;

/* ---------------- exceptions ---------------- */
const openException = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  if (actor.role === 'transporter' && s.transporter_id !== actor.transporterId) throw new ApiError(404, 'Shipment not found.');
  need(b, ['category', 'description']);
  const exId = await Ops.raise(t, s, actor, { category: String(b.category).slice(0, 40), severity: ['low', 'medium', 'high'].includes(b.severity) ? b.severity : 'medium', description: b.description, blocking: actor.role === 'admin' && String(b.blocking) === 'true', evidence: b.evidence, owner: b.owner });
  if (actor.role !== 'customer') notify(toCustomer(s, 'Shipment update', b.description));
  return { exception_id: exId };
});
const updateException = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['exception_id']);
  const e = await one('SELECT * FROM af_exceptions WHERE id = :i AND shipment_id = :s', { i: b.exception_id, s: s.id }, t);
  if (!e) throw new ApiError(404, 'Exception not found.');
  if (b.action === 'resolve') {
    need(b, ['resolution']);
    await update('af_exceptions', e.id, { status: 'resolved', resolution: b.resolution }, t);
  } else if (b.action === 'reopen') await update('af_exceptions', e.id, { status: 'open' }, t);
  else await update('af_exceptions', e.id, { owner: b.owner, due_at: b.due_at ? new Date(b.due_at) : undefined, severity: b.severity, blocking: b.blocking === undefined ? undefined : String(b.blocking) === 'true' }, t);
  await audit(t, s, actor, 'exception_' + (b.action || 'assign'), e.status, b.action || b.owner, b.resolution);
  await Ops.evaluateReady(t, s, SYSTEM, notify);
});

/* ---------------- extra charges ---------------- */
const requestCharge = (id, actor, b, files) => act(id, actor, { key: b.idempotency_key, type: 'charge' }, async (t, s) => {
  if (s.transporter_id !== actor.transporterId) throw new ApiError(404, 'Shipment not found.');
  need(b, ['kind', 'amount', 'reason']);
  const ev = files && files[0] ? files[0].ref : b.evidence;
  if (!ev) throw bad('Attach the invoice or evidence.', 'evidence');
  if (!(num(b.amount) > 0)) throw bad('amount must be greater than zero.', 'amount');
  const chargeId = await insert('af_charges', { shipment_id: s.id, transporter_id: s.transporter_id, kind: b.kind, amount: money(b.amount), currency: s.currency, reason: b.reason, evidence: ev, status: 'pending' }, t);
  await event(t, s, actor, 'extra_charge_requested', { note: `${b.kind} ${b.amount}`, visible: false });
  return { charge_id: chargeId };
});
const decideCharge = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['charge_id', 'decision', 'reason']);
  const c = await one('SELECT * FROM af_charges WHERE id = :i AND shipment_id = :s', { i: b.charge_id, s: s.id }, t);
  if (!c) throw new ApiError(404, 'Charge not found.');
  if (c.status !== 'pending') throw conflict(`Charge is already ${c.status}.`);
  if (!['approve', 'reject'].includes(b.decision)) throw bad('decision must be approve or reject.', 'decision');
  const billed = b.decision === 'approve' ? money(b.customer_amount) : 0;
  await update('af_charges', c.id, { status: b.decision === 'approve' ? 'approved' : 'rejected', customer_amount: billed }, t);
  if (billed > 0) { await AF.raiseInvoice(t, s, 'extra', billed, c.currency, c.id); notify(toCustomer(s, 'Additional charge', `${billed} ${c.currency}: ${c.reason}`)); }
  await audit(t, s, actor, 'extra_charge_' + b.decision, c.amount, billed, b.reason);
  notify(toPartner(s, `Extra charge ${b.decision}d`, `${s.number}: ${c.kind} ${c.amount}`));
});

/* ---------------- claims ---------------- */
const openClaim = (id, actor, b, files) => act(id, actor, { key: b.idempotency_key, type: 'claim' }, async (t, s) => {
  need(b, ['type', 'description']);
  if (!['delay', 'damage', 'shortage', 'loss', 'missing_pieces', 'failed_delivery', 'billing_dispute'].includes(b.type)) throw bad('Unknown claim type.', 'type');
  const claimId = await insert('af_claims', { shipment_id: s.id, customer_id: s.customer_id, type: b.type, description: b.description, status: 'open', amount_claimed: b.amount ? money(b.amount) : null, evidence: files && files[0] ? files[0].ref : b.evidence }, t);
  if (b.type === 'billing_dispute') await run("UPDATE af_charges SET disputed = :y WHERE shipment_id = :s AND status = 'approved'", { y: true, s: s.id }, t);
  await event(t, s, actor, 'claim_opened', { note: b.type });
  return { claim_id: claimId };
});
const decideClaim = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['claim_id', 'decision', 'resolution']);
  const c = await one("SELECT * FROM af_claims WHERE id = :i AND shipment_id = :s AND status = 'open'", { i: b.claim_id, s: s.id }, t);
  if (!c) throw new ApiError(404, 'Open claim not found.');
  if (!['approve', 'reject'].includes(b.decision)) throw bad('decision must be approve or reject.', 'decision');
  await update('af_claims', c.id, { status: b.decision === 'approve' ? 'approved' : 'rejected', amount_approved: b.decision === 'approve' ? money(b.amount) : 0, resolution: b.resolution }, t);
  await audit(t, s, actor, 'claim_' + b.decision, c.amount_claimed, b.amount || 0, b.resolution);
  if (b.decision === 'approve' && num(b.amount) > 0) await insert('af_refunds', { shipment_id: s.id, amount: money(b.amount), currency: s.currency, reason: `Claim ${c.type}: ${b.resolution}`, status: 'requested' }, t);
  notify(toCustomer(s, `Claim ${b.decision}d`, b.resolution));
});

/* ---------------- settlement + closure ---------------- */
async function payable(t, s) {
  const c = await AF.liveQuote(t, s);
  const extras = money((await one("SELECT COALESCE(SUM(amount),0) a FROM af_charges WHERE shipment_id = :s AND status = 'approved'", { s: s.id }, t)).a);
  return { payout: money(c && c.payout), extras, currency: (c && c.currency) || s.currency };
}
const transporterInvoice = (id, actor, b) => act(id, actor, {}, async (t, s) => {
  if (s.transporter_id !== actor.transporterId) throw new ApiError(404, 'Shipment not found.');
  need(b, ['invoice_ref', 'amount']);
  const p = await payable(t, s); const total = money(p.payout + p.extras);
  const row = await one('SELECT * FROM af_settlements WHERE shipment_id = :s', { s: s.id }, t);
  if (row && row.status === 'paid') throw conflict('This shipment is already settled.');
  const variance = money(num(b.amount) - total);
  const data = { transporter_id: s.transporter_id, payout: p.payout, extras: p.extras, currency: p.currency, invoice_ref: b.invoice_ref, status: variance ? 'variance' : 'invoiced' };
  if (row) await update('af_settlements', row.id, data, t); else await insert('af_settlements', { shipment_id: s.id, deductions: 0, disputed: 0, paid: 0, ...data }, t);
  return { agreed: total, variance };
});
/** Pays the undisputed part once. A disputed portion stays held. */
const settle = (id, actor, b) => act(id, actor, { key: b.idempotency_key, type: 'settle' }, async (t, s, notify) => {
  if (b.method !== 'wallet') need(b, ['payment_ref']);
  if (!['DELIVERED', 'PARTIALLY_DELIVERED', 'CLOSED', 'CANCELLED'].includes(s.status)) throw conflict('Settle after delivery.');
  const p = await payable(t, s);
  let row = await one('SELECT * FROM af_settlements WHERE shipment_id = :s', { s: s.id }, t);
  if (!row) row = { id: await insert('af_settlements', { shipment_id: s.id, transporter_id: s.transporter_id, currency: p.currency, status: 'invoiced', paid: 0 }, t), paid: 0 };
  const deductions = money(b.deductions); const disputed = money(b.disputed);
  const due = money(p.payout + p.extras - deductions - disputed - num(row.paid));
  if (due <= 0) throw conflict('Nothing is payable: already paid or fully disputed.');
  const ref = b.method === 'wallet' ? await AF.walletCredit(t, 'partner', s.transporter_id, due, p.currency, `AFP-${row.id}-${Math.round(num(row.paid) * 100)}`, s, actor) : b.payment_ref;
  await update('af_settlements', row.id, { payout: p.payout, extras: p.extras, deductions, disputed, paid: money(num(row.paid) + due), status: disputed > 0 ? 'part_paid' : 'paid', payment_ref: ref }, t);
  await audit(t, s, actor, 'settlement', row.paid, money(num(row.paid) + due), ref);
  notify(toPartner(s, 'Payout recorded', `${s.number}: ${due} ${p.currency}`));
  return { paid: due };
});
async function closureBlockers(t, s) {
  const out = [];
  if (!await one("SELECT id FROM af_handovers WHERE shipment_id = :s AND type = 'proof_of_delivery'", { s: s.id }, t)) out.push('proof of delivery');
  if (await one("SELECT id FROM af_claims WHERE shipment_id = :s AND status = 'open'", { s: s.id }, t)) out.push('open claim');
  if (await one("SELECT id FROM af_exceptions WHERE shipment_id = :s AND status = 'open'", { s: s.id }, t)) out.push('open exception');
  if (await one("SELECT id FROM af_charges WHERE shipment_id = :s AND status = 'pending'", { s: s.id }, t)) out.push('pending extra charge');
  if (await one("SELECT id FROM af_refunds WHERE shipment_id = :s AND status IN ('requested','approved')", { s: s.id }, t)) out.push('unpaid refund');
  if (!s.credit_approved && await AF.unpaid(t, s) > 0) out.push('customer balance');
  const p = await payable(t, s);
  if (p.payout + p.extras > 0 && !await one("SELECT id FROM af_settlements WHERE shipment_id = :s AND status = 'paid'", { s: s.id }, t)) out.push('provider settlement');
  return out;
}
const close = (id, actor) => act(id, actor, {}, async (t, s) => {
  if (s.status === 'PARTIALLY_DELIVERED' && !await one("SELECT id FROM af_claims WHERE shipment_id = :s AND status = 'approved'", { s: s.id }, t)) throw conflict('A partly delivered shipment closes only with an approved claim.');
  if (s.status === 'PARTIALLY_DELIVERED') await run("UPDATE af_exceptions SET status = 'resolved', resolution = 'Closed by approved claim' WHERE shipment_id = :s AND category = 'partial_delivery'", { s: s.id }, t);
  const out = await closureBlockers(t, s);
  if (out.length) throw conflict(`Cannot close: ${out.join(', ')}.`);
  await move(t, s, 'CLOSED', actor, { note: 'Reconciliation complete' });
});

/* ---------------- audited override + split ---------------- */
const override = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['status', 'reason']);
  if (!C.STATUSES.includes(b.status)) throw bad('Unknown status.', 'status');
  await audit(t, s, actor, 'override_status', s.status, b.status, b.reason);
  await move(t, s, b.status, actor, { override: true, note: b.reason });
  notify(toCustomer(s, 'Shipment status updated', `${s.number} is now ${b.status.replace(/_/g, ' ')}.`));
});
/** Split pieces into a linked child shipment with its own legs, waybills and tracking. Prices stay on the parent until Admin re-prices. */
const split = (id, actor, b) => act(id, actor, {}, async (t, s) => {
  need(b, ['reason']);
  const nos = AF.list(b.piece_nos).map(Number);
  const pieces = await q('SELECT * FROM af_pieces WHERE shipment_id = :s', { s: s.id }, t);
  const moving = pieces.filter((p) => nos.includes(p.piece_no));
  if (!moving.length || moving.length === pieces.length) throw bad('Choose some, but not all, of the pieces.', 'piece_nos');
  if (C.TERMINAL.includes(s.status) || s.status === 'DELIVERED') throw conflict('This shipment can no longer be split.');
  const n = num((await one('SELECT COUNT(*) n FROM af_shipments WHERE parent_id = :s', { s: s.id }, t)).n) + 1;
  const { id: _id, created_at: _c, updated_at: _u, shipment_id: _sh, number, ...copy } = s;
  const childId = await insert('af_shipments', { ...copy, number: `${number}-${n}`, parent_id: s.id, tender_accepted: false }, t);
  for (const p of moving) await update('af_pieces', p.id, { shipment_id: childId }, t);
  for (const table of ['af_parties', 'af_documents', 'af_customs', 'af_quotes', 'af_flight_legs', 'af_airline_bookings']) {
    for (const r of await q(`SELECT * FROM ${table} WHERE shipment_id = :s`, { s: s.id }, t)) { const { id: _x, created_at: _y, updated_at: _z, ...rest } = r; await insert(table, { ...rest, shipment_id: childId, ...(table === 'af_quotes' ? { payout: 0 } : {}) }, t); }   // the agreed payout stays on the parent only
  }
  await audit(t, s, actor, 'split', null, { child: childId, piece_nos: nos }, b.reason);
  await event(t, s, actor, 'shipment_split', { note: b.reason });
  return { child_id: childId, child_number: `${number}-${n}` };
});

/* ---------------- versioned rules ---------------- */
async function publishRules(actor, b) {
  const patch = J(b.rules, null);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw bad('rules must be an object.', 'rules');
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in C.DEFAULT_RULES)) throw bad(`Unknown rule: ${k}.`, 'rules');
    const d = C.DEFAULT_RULES[k];
    if (Array.isArray(d) ? !Array.isArray(v) : typeof v !== typeof d) throw bad(`${k} has the wrong type.`, 'rules');
    if (typeof d === 'number' && !(v >= 0)) throw bad(`${k} must not be negative.`, 'rules');
  }
  if (patch.volumetric_divisor !== undefined && !(patch.volumetric_divisor > 0)) throw bad('volumetric_divisor must be greater than zero.', 'rules');
  if ((patch.documents || []).some((d) => !d.doc_type || !['all', 'domestic', 'international'].includes(d.scope) || !['sourcing', 'carriage', 'release'].includes(d.stage))) throw bad('Each document rule needs doc_type, scope and stage.', 'rules');
  need(b, ['note']);
  return K.serial('rules', () => sequelize.transaction(async (t) => {
    const cur = await K.currentRules(t);
    const exists = await one('SELECT MAX(version) v FROM af_rules', {}, t);
    const version = (exists.v || 1) + 1;
    const data = { ...cur.data, ...patch };
    await insert('af_rules', { version, data, note: b.note, published_by: actor.name }, t);
    await audit(t, null, actor, 'rules_published', { version: cur.version }, { version, changed: Object.keys(patch) }, b.note);
    return { version };
  }));
}

/* ---------------- read views ---------------- */
const rows = (table, s) => q(`SELECT * FROM ${table} WHERE shipment_id = :s ORDER BY id`, { s });
const parse = (list_, ...keys) => list_.map((r) => ({ ...r, ...Object.fromEntries(keys.map((k) => [k, J(r[k], null)])) }));
/** One shipment, filtered to what this actor may see (object-level authorisation). */
async function detail(id, actor) {
  const s = await one('SELECT * FROM af_shipments WHERE id = :i', { i: parseInt(id, 10) || 0 });
  const nf = () => new ApiError(404, 'Shipment not found.');
  if (!s) throw nf();
  if (actor.role === 'customer' && s.customer_id !== actor.customerId) throw nf();
  let invite = null;
  if (actor.role === 'transporter' && s.transporter_id !== actor.transporterId) {
    invite = await one('SELECT * FROM af_invites WHERE shipment_id = :s AND transporter_id = :t', { s: s.id, t: actor.transporterId });
    if (!invite) throw nf();
  }
  const roads = await rows('af_road_legs', s.id);
  if (actor.role === 'driver' && !roads.some((r) => r.driver_id === actor.driverId && r.status !== 'replaced')) throw nf();
  const { rules, trade_terms, special, special_details, ...base } = s;
  const head = { ...base, special: J(special, []), special_details: J(special_details, {}), trade_terms: J(trade_terms, {}) };
  const pieces = await rows('af_pieces', s.id);
  if (actor.role === 'driver') {
    const mine = roads.filter((r) => r.driver_id === actor.driverId && r.status !== 'replaced');
    const parties = await rows('af_parties', s.id);
    return { id: s.id, number: s.number, status: s.status, pickup_address: s.pickup_address, delivery_address: s.delivery_address, origin_airport: s.origin_airport, destination_airport: s.destination_airport, piece_count: pieces.length, tasks: parse(mine, 'data'), contacts: parties.map((p) => ({ role: p.role, name: p.name, phone: p.phone })) };
  }
  if (invite) {   // invited but not selected: no names, addresses or other providers
    return { id: s.id, number: s.number, status: s.status, kind: s.kind, scope: s.scope, origin_airport: s.origin_airport, destination_airport: s.destination_airport, commodity: s.commodity, special: head.special, special_details: head.special_details, chargeable_kg: s.chargeable_kg, gross_kg: s.gross_kg, ready_date: s.ready_date, deadline: s.deadline, pieces: pieces.map((p) => ({ piece_no: p.piece_no, length_cm: p.length_cm, width_cm: p.width_cm, height_cm: p.height_cm, gross_kg: p.gross_kg })), invite, my_quotes: parse(await q("SELECT * FROM af_quotes WHERE shipment_id = :s AND transporter_id = :t AND side = 'provider' ORDER BY id", { s: s.id, t: actor.transporterId }), 'data') };
  }
  const events = parse(await rows('af_events', s.id), 'data').filter((e) => !e.type.startsWith('request:'));
  const docs = (await rows('af_documents', s.id)).map(({ file_ref, ...d }) => ({ ...d, has_file: !!file_ref, waiver: J(d.waiver, null) }));
  const quotes = parse(await rows('af_quotes', s.id), 'data');
  const out = {
    ...head, pieces, parties: await rows('af_parties', s.id), documents: docs, required_documents: Ops.requiredDocs(s).map((d) => d.doc_type),
    flight_legs: await rows('af_flight_legs', s.id), waybills: await rows('af_waybills', s.id), airline_bookings: await rows('af_airline_bookings', s.id),
    customs: parse(await rows('af_customs', s.id), 'data'), handovers: await rows('af_handovers', s.id), exceptions: await rows('af_exceptions', s.id),
    claims: await rows('af_claims', s.id), events,
    invoices: await q('SELECT l.kind, i.id, i.number, i.amount, i.paid, i.currency, i.due_on FROM af_invoices l JOIN invoices i ON i.id = l.invoice_id WHERE l.shipment_id = :s', { s: s.id }),
    refunds: await rows('af_refunds', s.id), road_legs: parse(roads, 'data'),
    missing_for_carriage: await sequelize.transaction((t) => Ops.readiness(t, s)),
  };
  if (actor.role === 'admin') {
    Object.assign(out, { quotes, invites: await q('SELECT i.*, t.name AS transporter FROM af_invites i JOIN transporters t ON t.id = i.transporter_id WHERE i.shipment_id = :s', { s: s.id }), charges: await rows('af_charges', s.id), settlement: (await rows('af_settlements', s.id))[0] || null, audit: parse(await rows('af_audit', s.id), 'old_value', 'new_value'), rules_version: s.rules_version });
    if (!actor.finance) { delete out.settlement; out.quotes = quotes.map(({ payout, total, tax, rate_per_kg, data, ...x }) => x); }
    return out;
  }
  if (actor.role === 'customer') {
    delete out.transporter_id; delete out.airline_bookings; delete out.waybills; delete out.road_legs; delete out.handovers;
    out.events = events.filter((e) => e.customer_visible === true || e.customer_visible === 1).map((e) => ({ type: e.type, to_status: e.to_status, note: e.type.startsWith('exception') || e.type.startsWith('flight') ? e.note : undefined, at: e.created_at }));
    out.documents = docs.filter((d) => d.customer_visible === true || d.customer_visible === 1).map(({ waiver, reviewer, owner_id, ...d }) => d);
    out.exceptions = out.exceptions.map((e) => ({ id: e.id, category: e.category, description: e.description, status: e.status }));
    out.quotes = quotes.filter((x) => x.side === 'customer').map(({ payout, transporter_id, provider_quote_id, ...x }) => x);
    return out;
  }
  // assigned transporter: own cost figures only, never the ASHIA selling price or margin
  delete out.invoices; delete out.refunds; delete out.claims; delete out.credit_approved; delete out.declared_value;
  const confirmed = quotes.find((x) => x.side === 'customer' && ['accepted', 'confirmed', 'adjustment_approved'].includes(x.status));
  const operational = new Set(Ops.requiredDocs(s).map((d) => d.doc_type));
  out.documents = docs.filter((d) => d.owner_role === 'transporter' || operational.has(d.doc_type));
  return { ...out, agreed_payout: confirmed ? confirmed.payout : null, my_quotes: quotes.filter((x) => x.side === 'provider' && x.transporter_id === actor.transporterId), charges: await rows('af_charges', s.id), settlement: (await rows('af_settlements', s.id))[0] || null };
}

const COLS = 'id, number, status, kind, scope, origin_airport, destination_airport, commodity, chargeable_kg, ready_date, created_at';
async function listFor(actor, query = {}) {
  const where = ['1=1']; const r = {};
  if (actor.role === 'customer') { where.push('customer_id = :c'); r.c = actor.customerId; }
  if (actor.role === 'transporter') { where.push('(transporter_id = :t OR id IN (SELECT shipment_id FROM af_invites WHERE transporter_id = :t))'); r.t = actor.transporterId; }
  if (actor.role === 'admin' && query.queue && C.QUEUES[query.queue]) where.push(`(${C.QUEUES[query.queue][1]})`);
  if (query.status) { where.push('status = :st'); r.st = query.status; }
  if (query.q) { where.push('(number LIKE :q OR commodity LIKE :q OR origin_airport LIKE :q OR destination_airport LIKE :q)'); r.q = `%${query.q}%`; }
  const per = Math.min(100, Math.max(1, num(query.per_page) || 50)); const page = Math.max(1, num(query.page) || 1);
  const total = num((await one(`SELECT COUNT(*) n FROM af_shipments WHERE ${where.join(' AND ')}`, r)).n);
  return { items: await q(`SELECT ${COLS} FROM af_shipments WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT :per OFFSET :off`, { ...r, per, off: (page - 1) * per }), total, page, per_page: per };
}
async function dashboard() {
  const queues = [];
  for (const [key, [label, sql]] of Object.entries(C.QUEUES)) queues.push({ key, label, count: num((await one(`SELECT COUNT(*) n FROM af_shipments WHERE ${sql}`)).n) });
  return { queues, total: num((await one('SELECT COUNT(*) n FROM af_shipments')).n) };
}
const driverTasks = (actor) => q("SELECT r.id AS task_id, r.type, r.status AS task_status, s.id AS shipment_id, s.number, s.status, s.pickup_address, s.delivery_address, s.origin_airport, s.destination_airport FROM af_road_legs r JOIN af_shipments s ON s.id = r.shipment_id WHERE r.driver_id = :d AND r.status NOT IN ('replaced','completed') ORDER BY r.id DESC", { d: actor.driverId });
async function documentFile(shipmentId, docId, actor) {
  const view = await detail(shipmentId, actor);   // authorisation
  if (!(view.documents || []).some((d) => d.id === num(docId))) throw new ApiError(404, 'Document not found.');
  const d = await one('SELECT file_ref, name FROM af_documents WHERE id = :i', { i: docId });
  if (!d || !d.file_ref) throw new ApiError(404, 'No stored file.');
  return d;
}

module.exports = { openException, updateException, requestCharge, decideCharge, openClaim, decideClaim, transporterInvoice, settle, close, closureBlockers, override, split, publishRules, detail, listFor, dashboard, driverTasks, documentFile };
