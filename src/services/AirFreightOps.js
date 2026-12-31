'use strict';
/** Air Freight operations: documents + KYC, airline booking / AWB / flight legs, origin acceptance, price adjustment, customs, release, road legs, delivery and collection. */
const K = require('./AirFreightCore');
const C = require('../support/AirConfig');
const AF = require('./AirFreight');
const { q, one, run, insert, update, J, bad, conflict, need, num, money, move, event, audit, act, toCustomer, toPartner, SYSTEM, ApiError } = K;
const list = AF.list;

const assigned = (s, actor) => { if (actor.role === 'transporter' && s.transporter_id !== actor.transporterId) throw new ApiError(404, 'Shipment not found.'); };
const inStatus = (s, ...ok) => { if (!ok.includes(s.status)) throw conflict(`This action is not allowed while the shipment is ${s.status}.`); };
const evidence = (b, files) => (files && files[0] ? files[0].ref : b.evidence || b.evidence_ref || null);
const needEvidence = (b, files) => { const e = evidence(b, files); if (!e) throw bad('Evidence (a file or reference) is required.', 'evidence'); return e; };

/** Open an exception; `blocking` ones hold the shipment in its current status until resolved. */
async function raise(t, s, actor, { category, severity = 'medium', description, blocking = false, piece_id, leg_id, owner = 'admin', evidence: ev }) {
  const id = await insert('af_exceptions', { shipment_id: s.id, category, severity, description, blocking, piece_id, leg_id, owner, evidence: ev, status: 'open' }, t);
  await event(t, s, actor, 'exception:' + category, { note: description });
  return id;
}

/* ---------------- documents + KYC ---------------- */
function requiredDocs(s, stage) {
  const special = J(s.special, []);
  return K.rulesOf(s).documents.filter((d) => (!stage || d.stage === stage) && (d.scope === 'all' || d.scope === s.kind)
    && (!d.origin_country || d.origin_country === s.origin_country) && (!d.destination_country || d.destination_country === s.destination_country)
    && (!d.special || special.includes(d.special)) && (!d.road_only || C.doorOrigin(s.scope) || C.doorDestination(s.scope))
    && (!d.min_value_inr || s.currency !== 'INR' || num(s.declared_value) > d.min_value_inr));
}
async function missingDocs(t, s, stage) {
  const have = await q("SELECT doc_type, expires_on FROM af_documents WHERE shipment_id = :s AND status IN ('verified','waived')", { s: s.id }, t);
  const today = new Date().toISOString().slice(0, 10);
  return requiredDocs(s, stage).filter((d) => !have.some((h) => h.doc_type === d.doc_type && (!h.expires_on || h.expires_on >= today))).map((d) => d.doc_type);
}
const uploadDoc = (id, actor, b, files) => act(id, actor, {}, async (t, s) => {
  assigned(s, actor); need(b, ['doc_type']);
  if (!files || !files.length) throw bad('Attach the document file.', 'file');
  const type = String(b.doc_type).slice(0, 60);
  const version = num((await one('SELECT COALESCE(MAX(version),0) v FROM af_documents WHERE shipment_id = :s AND doc_type = :d', { s: s.id, d: type }, t)).v) + 1;
  await run("UPDATE af_documents SET status = 'replaced' WHERE shipment_id = :s AND doc_type = :d AND status IN ('submitted','rejected')", { s: s.id, d: type }, t);
  const docId = await insert('af_documents', { shipment_id: s.id, doc_type: type, version, owner_role: actor.role, owner_id: actor.userId, file_ref: files[0].ref, name: files[0].name, status: 'submitted', expires_on: b.expires_on, customer_visible: actor.role === 'customer' || String(b.customer_visible) !== 'false' }, t);
  await event(t, s, actor, 'document_uploaded', { note: `${type} v${version}` });
  return { document_id: docId, version };
});
const reviewDoc = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['document_id', 'decision']);
  const d = await one('SELECT * FROM af_documents WHERE id = :i AND shipment_id = :s', { i: b.document_id, s: s.id }, t);
  if (!d) throw new ApiError(404, 'Document not found.');
  const status = { approve: 'verified', reject: 'rejected', expire: 'expired' }[b.decision];
  if (!status) throw bad('decision must be approve, reject or expire.', 'decision');
  if (status !== 'verified') need(b, ['reason']);
  await update('af_documents', d.id, { status, reason: b.reason || null, reviewer: actor.name }, t);
  await audit(t, s, actor, 'document_' + status, d.status, status, b.reason);
  await event(t, s, actor, 'document_' + status, { note: `${d.doc_type}${b.reason ? ': ' + b.reason : ''}` });
  if (status === 'rejected') notify(d.owner_role === 'transporter' ? toPartner(s, 'Document rejected', `${d.doc_type}: ${b.reason}`) : toCustomer(s, 'Document rejected', `${d.doc_type}: ${b.reason}`));
  await evaluateReady(t, s, SYSTEM, notify);
});
/** Waiver needs reason, legal authority and evidence; prohibitions are never waivable (they are refused at booking). */
const waiveDoc = (id, actor, b, files) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['doc_type', 'reason', 'authority']); const ev = needEvidence(b, files);
  const waiver = { reason: b.reason, authority: b.authority, evidence: ev, approver: actor.name };
  await insert('af_documents', { shipment_id: s.id, doc_type: b.doc_type, version: 0, owner_role: 'admin', owner_id: actor.userId, status: 'waived', reviewer: actor.name, waiver }, t);
  await audit(t, s, actor, 'document_waived', 'required', waiver, b.reason);
  await evaluateReady(t, s, SYSTEM, notify);
});
const reviewKyc = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['role', 'status']);
  if (!['verified', 'failed', 'pending'].includes(b.status)) throw bad('status must be verified, failed or pending.', 'status');
  const p = await one('SELECT * FROM af_parties WHERE shipment_id = :s AND role = :r', { s: s.id, r: b.role }, t);
  if (!p) throw new ApiError(404, 'Party not found.');
  await update('af_parties', p.id, { kyc_status: b.status, kyc_note: b.note }, t);
  await audit(t, s, actor, `kyc_${b.role}`, p.kyc_status, b.status, b.note);
  if (b.status === 'failed') notify(toCustomer(s, 'Identity check failed', `${b.role}: ${b.note || 'please send updated documents.'}`));
  await evaluateReady(t, s, SYSTEM, notify);
});

/* ---------------- airline booking, AWB, flight legs ---------------- */
async function saveLegs(t, s, legs) {
  if (!legs.length) throw bad('At least one flight leg is required.', 'legs');
  let prev = s.origin_airport;
  for (const l of legs) {
    need(l, ['flight_no', 'from_airport', 'to_airport']);
    if (String(l.from_airport).toUpperCase() !== prev) throw bad(`Flight legs must connect: expected a departure from ${prev}.`, 'legs');
    prev = String(l.to_airport).toUpperCase();
  }
  if (prev !== s.destination_airport) throw bad(`The last leg must arrive at ${s.destination_airport}.`, 'legs');
  const version = num((await one('SELECT COALESCE(MAX(version),0) v FROM af_flight_legs WHERE shipment_id = :s', { s: s.id }, t)).v) + 1;
  await run('UPDATE af_flight_legs SET active = :f WHERE shipment_id = :s AND actual_dep IS NULL', { f: false, s: s.id }, t);   // the prior schedule is kept as history
  let seq = 0;
  for (const l of legs) await insert('af_flight_legs', { shipment_id: s.id, version, seq: ++seq, airline: l.airline, flight_no: l.flight_no, from_airport: String(l.from_airport).toUpperCase(), to_airport: String(l.to_airport).toUpperCase(), sched_dep: l.sched_dep ? new Date(l.sched_dep) : null, sched_arr: l.sched_arr ? new Date(l.sched_arr) : null, status: 'scheduled', source: 'transporter', active: true }, t);
}
const airlineBooking = (id, actor, b) => act(id, actor, { key: b.idempotency_key, type: 'airline_booking' }, async (t, s, notify) => {
  assigned(s, actor); inStatus(s, 'CONFIRMED', 'BOOKED', 'PICKED_UP', 'AT_ORIGIN', 'AWAITING_ADJUSTMENT', 'READY_FOR_CARRIAGE', 'IN_TRANSIT');
  need(b, ['airline', 'reference', 'cutoff_at']);
  const lead = num((K.rulesOf(s).airports.find((a) => a.code === s.origin_airport) || {}).cutoff_hours);
  if (lead && b.handover_by && new Date(b.cutoff_at) - new Date(b.handover_by) < lead * 3600e3) throw bad(`${s.origin_airport} needs handover at least ${lead} hours before the cut-off.`, 'handover_by');
  const version = num((await one('SELECT COALESCE(MAX(version),0) v FROM af_airline_bookings WHERE shipment_id = :s', { s: s.id }, t)).v) + 1;
  await run("UPDATE af_airline_bookings SET status = 'superseded' WHERE shipment_id = :s AND status = 'active'", { s: s.id }, t);
  await insert('af_airline_bookings', { shipment_id: s.id, version, airline: b.airline, agent: b.agent, reference: b.reference, capacity_kg: b.capacity_kg, cutoff_at: new Date(b.cutoff_at), handover_by: b.handover_by ? new Date(b.handover_by) : null, status: 'active' }, t);
  if (list(b.legs).length) await saveLegs(t, s, list(b.legs));
  if (s.status === 'CONFIRMED') { await move(t, s, 'BOOKED', actor, { note: `${b.airline} ${b.reference}` }); notify(toCustomer(s, 'Airline space booked', `${s.number} is booked with ${b.airline}.`)); }
  else await event(t, s, actor, 'rebooked', { note: `${b.airline} ${b.reference}` });
});
const waybill = (id, actor, b) => act(id, actor, {}, async (t, s) => {
  assigned(s, actor); need(b, ['type', 'number']);
  if (!['MAWB', 'HAWB'].includes(b.type)) throw bad('type must be MAWB or HAWB.', 'type');
  if (b.type === 'MAWB' && !/^\d{3}-?\d{8}$/.test(b.number)) throw bad('A MAWB number is 3 digits plus 8 digits.', 'number');
  if (b.type === 'HAWB' && b.master_number && !await one("SELECT id FROM af_waybills WHERE type = 'MAWB' AND number = :n", { n: b.master_number }, t)) throw bad('The master AWB is not recorded yet.', 'master_number');
  if (await one('SELECT id FROM af_waybills WHERE shipment_id = :s AND number = :n', { s: s.id, n: b.number }, t)) throw conflict('That waybill is already recorded.');
  await insert('af_waybills', { shipment_id: s.id, type: b.type, number: b.number, master_number: b.master_number, issuer: b.issuer }, t);
  await event(t, s, actor, 'waybill', { note: `${b.type} ${b.number}` });
});

const activeLegs = (t, s) => q('SELECT * FROM af_flight_legs WHERE shipment_id = :s AND active = :y ORDER BY seq', { s: s.id, y: true }, t);
/** Departure / arrival / disruption for one flight leg. The first departure starts IN_TRANSIT; the last arrival at destination ends it. */
const flightEvent = (id, actor, b, files) => act(id, actor, { key: b.idempotency_key, type: 'flight' }, async (t, s, notify) => {
  assigned(s, actor); need(b, ['leg_id', 'type']);
  const legs = await activeLegs(t, s);
  const leg = legs.find((l) => l.id === num(b.leg_id));
  if (!leg) throw new ApiError(404, 'Flight leg not found.');
  const i = legs.indexOf(leg); const when = b.at ? new Date(b.at) : new Date(); const source = b.source || actor.role;
  if (b.type === 'departed') {
    const ev = needEvidence(b, files);
    if (i > 0 && !legs[i - 1].actual_arr) throw conflict('The previous leg has not arrived yet.');
    if (leg.actual_dep) throw conflict('Departure is already recorded.');
    if (i === 0) {
      inStatus(s, 'READY_FOR_CARRIAGE');
      if (!s.tender_accepted) throw conflict('Record the accepted tender to the airline first.');
      const missing = (await readiness(t, s)).filter((m) => m !== 'open exception');   // holds are enforced by move()
      if (missing.length) throw conflict(`Cargo cannot depart. Missing: ${missing.join(', ')}.`);
    } else inStatus(s, 'IN_TRANSIT');
    await update('af_flight_legs', leg.id, { actual_dep: when, status: 'departed', source, evidence: ev }, t);
    await event(t, s, actor, 'flight_departed', { note: `${leg.flight_no} ${leg.from_airport} to ${leg.to_airport}`, source });
    if (i === 0) await move(t, s, 'IN_TRANSIT', actor);
    notify(toCustomer(s, 'Flight departed', `${leg.flight_no} left ${leg.from_airport}.`));
  } else if (b.type === 'arrived') {
    const ev = needEvidence(b, files); inStatus(s, 'IN_TRANSIT');
    if (!leg.actual_dep) throw conflict('Departure is not recorded for this leg.');
    if (leg.actual_arr) throw conflict('Arrival is already recorded.');
    await update('af_flight_legs', leg.id, { actual_arr: when, status: 'arrived', source, evidence: ev }, t);
    await event(t, s, actor, 'flight_arrived', { note: `${leg.flight_no} at ${leg.to_airport}`, source });
    if (i === legs.length - 1) { await move(t, s, 'ARRIVED', actor); if (s.kind === 'domestic') notify(toPartner(s, 'Record cargo release', `${s.number} arrived.`)); }
    notify(toCustomer(s, 'Flight arrived', `${leg.flight_no} arrived at ${leg.to_airport}.`));
  } else if (['delayed', 'cancelled', 'offloaded', 'diverted', 'missed_connection', 'transit_hold'].includes(b.type)) {
    need(b, ['reason']);
    await update('af_flight_legs', leg.id, { status: b.type, source, sched_dep: b.new_departure ? new Date(b.new_departure) : undefined, sched_arr: b.new_arrival ? new Date(b.new_arrival) : undefined }, t);
    await raise(t, s, actor, { category: 'flight_' + b.type, severity: b.type === 'delayed' ? 'medium' : 'high', description: b.reason, leg_id: leg.id, owner: 'transporter' });
    notify(toCustomer(s, `Flight ${b.type.replace('_', ' ')}`, b.reason));
  } else throw bad('Unknown flight event.', 'type');
});
/** Versioned re-routing: already flown legs stay; the remainder is replaced. */
const reroute = (id, actor, b) => act(id, actor, {}, async (t, s) => {
  assigned(s, actor); inStatus(s, 'BOOKED', 'PICKED_UP', 'AT_ORIGIN', 'READY_FOR_CARRIAGE', 'IN_TRANSIT'); need(b, ['reason']);
  const legs = list(b.legs);
  const flown = (await activeLegs(t, s)).filter((l) => l.actual_dep);
  if (flown.length) {
    const from = flown[flown.length - 1].to_airport;
    await saveLegs(t, { ...s, origin_airport: from }, legs);
    for (const l of flown) await update('af_flight_legs', l.id, { seq: l.seq - flown.length }, t);   // keep flown legs ordered before the new ones
  } else await saveLegs(t, s, legs);
  await audit(t, s, actor, 'route_changed', null, legs, b.reason);
  await event(t, s, actor, 'route_changed', { note: b.reason });
});

/* ---------------- road legs (driver) ---------------- */
const assignDriver = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  assigned(s, actor); need(b, ['type', 'driver_id']);
  if (!['pickup', 'delivery'].includes(b.type)) throw bad('type must be pickup or delivery.', 'type');
  if (b.type === 'pickup' && !C.doorOrigin(s.scope)) throw conflict('This service has no road pickup: the shipper drops off at the terminal.');
  if (b.type === 'delivery' && !C.doorDestination(s.scope)) throw conflict('This service has no road delivery: the consignee collects at the terminal.');
  if (b.type === 'delivery' && s.destination_handler === 'overseas_agent') throw conflict('This shipment is delivered by an overseas agent.');
  if (b.type === 'delivery') inStatus(s, 'RELEASED'); else inStatus(s, 'BOOKED');
  const d = await one('SELECT id, transporter_id, status FROM drivers WHERE id = :i', { i: b.driver_id }, t);
  if (!d || d.transporter_id !== s.transporter_id) throw bad('That driver does not belong to the assigned transporter.', 'driver_id');
  if (/suspend|inactive|block/i.test(d.status || '')) throw bad('That driver is not eligible.', 'driver_id');
  await run("UPDATE af_road_legs SET status = 'replaced' WHERE shipment_id = :s AND type = :y AND status IN ('assigned','arrived','failed')", { s: s.id, y: b.type }, t);
  const legId = await insert('af_road_legs', { shipment_id: s.id, type: b.type, transporter_id: s.transporter_id, driver_id: d.id, vehicle_id: b.vehicle_id, status: 'assigned' }, t);
  await event(t, s, actor, 'driver_assigned', { note: b.type });
  notify({ to: 'driver', id: d.id, title: 'Air freight task', body: `${s.number}: ${b.type}`, s });
  return { road_leg_id: legId };
});
const pieceCount = async (t, s) => num((await one('SELECT COUNT(*) n FROM af_pieces WHERE shipment_id = :s', { s: s.id }, t)).n);

/** Driver task steps. pickup: arrived -> picked_up -> handed_over. delivery: collected -> arrived -> delivered | failed. */
async function driverEvent(legId, actor, b, files) {
  const leg = await one('SELECT * FROM af_road_legs WHERE id = :i AND driver_id = :d', { i: parseInt(legId, 10) || 0, d: actor.driverId });
  if (!leg) throw new ApiError(404, 'Task not found.');
  return act(leg.shipment_id, actor, { key: b.idempotency_key, type: `driver:${leg.id}` }, async (t, s, notify) => {
    const fresh = await one('SELECT * FROM af_road_legs WHERE id = :i', { i: leg.id }, t);
    const step = `${fresh.type}:${b.action}`;
    const from = { 'pickup:arrived': ['assigned'], 'pickup:picked_up': ['assigned', 'arrived'], 'pickup:handed_over': ['picked_up'], 'delivery:collected': ['assigned'], 'delivery:arrived': ['collected'], 'delivery:delivered': ['collected', 'arrived'], 'delivery:failed': ['collected', 'arrived'] }[step];
    if (!from) throw bad('Unknown driver action.', 'action');
    if (!from.includes(fresh.status)) throw conflict(`Task is ${fresh.status}; "${b.action}" is not allowed.`);
    const data = J(fresh.data); const count = num(b.pieces);
    const done = async (status, extra) => update('af_road_legs', fresh.id, { status, data: { ...data, [b.action]: { at: b.at || new Date().toISOString(), ...extra } } }, t);
    if (b.action === 'arrived') return void await done('arrived', {});
    const proof = needEvidence(b, files);
    if (step === 'pickup:picked_up') {
      if (count !== await pieceCount(t, s)) { await raise(t, s, actor, { category: 'piece_count_mismatch', blocking: true, description: `Driver counted ${count} piece(s) at pickup.`, evidence: proof }); return { held: true }; }
      need(b, ['condition']);
      await done('picked_up', { pieces: count, condition: b.condition, evidence: proof });
      await move(t, s, 'PICKED_UP', actor);
      notify(toCustomer(s, 'Cargo picked up', `${count} piece(s) collected.`));
    } else if (step === 'pickup:handed_over') await done('completed', { evidence: proof });
    else if (step === 'delivery:collected') {
      inStatus(s, 'RELEASED');
      if (count !== await pieceCount(t, s)) { await raise(t, s, actor, { category: 'shortage', severity: 'high', blocking: true, description: `Driver counted ${count} piece(s) at the terminal.`, evidence: proof }); return { held: true }; }
      await done('collected', { pieces: count, evidence: proof });
      await move(t, s, 'OUT_FOR_DELIVERY', actor);
      notify(toCustomer(s, 'Out for delivery', s.number));
    } else if (step === 'delivery:failed') {
      need(b, ['reason']);
      await done('failed', { reason: b.reason, evidence: proof });
      await move(t, s, 'RELEASED', actor, { note: b.reason });
      await raise(t, s, actor, { category: 'failed_delivery', description: b.reason, evidence: proof, owner: 'transporter' });
      notify(toCustomer(s, 'Delivery attempt failed', b.reason));
    } else {
      need(b, ['receiver_name']);
      const res = await deliverPieces(t, s, actor, b, proof, notify);
      await done(res.partial ? 'collected' : 'completed', { receiver: b.receiver_name, pieces: res.delivered, evidence: proof });
    }
  });
}
/** Marks pieces delivered and moves to DELIVERED or PARTIALLY_DELIVERED. */
async function deliverPieces(t, s, actor, b, proof, notify) {
  const open = await q("SELECT * FROM af_pieces WHERE shipment_id = :s AND status <> 'delivered' ORDER BY piece_no", { s: s.id }, t);
  const ids = list(b.piece_nos).map(Number);
  const chosen = ids.length ? open.filter((p) => ids.includes(p.piece_no)) : num(b.pieces) ? open.slice(0, num(b.pieces)) : open;
  if (!chosen.length) throw bad('No outstanding pieces to deliver.', 'pieces');
  for (const p of chosen) await update('af_pieces', p.id, { status: 'delivered', condition: b.condition }, t);
  await insert('af_handovers', { shipment_id: s.id, type: 'proof_of_delivery', pieces: chosen.length, person: b.receiver_name, id_type: b.id_type, id_number: b.id_number, evidence: proof, note: b.condition }, t);
  const partial = chosen.length < open.length;
  if (partial) { if (s.status !== 'PARTIALLY_DELIVERED') await move(t, s, 'PARTIALLY_DELIVERED', actor); await raise(t, s, actor, { category: 'partial_delivery', description: `${open.length - chosen.length} piece(s) outstanding.`, owner: 'transporter' }); }
  else { await move(t, s, 'DELIVERED', actor, { patch: { delivered_at: new Date() } }); await run("UPDATE af_exceptions SET status = 'resolved', resolution = 'All pieces delivered' WHERE shipment_id = :s AND category IN ('partial_delivery','failed_delivery') AND status = 'open'", { s: s.id }, t); }
  if (b.damaged === true || b.damaged === 'true') await raise(t, s, actor, { category: 'damage', severity: 'high', description: b.condition || 'Damage at delivery', evidence: proof });
  notify(toCustomer(s, partial ? 'Partially delivered' : 'Delivered', `${chosen.length} piece(s) received by ${b.receiver_name}.`));
  return { partial, delivered: chosen.length };
}
/** Overseas agent delivery and PARTIALLY_DELIVERED remainders are submitted by the Transporter, with the source named. */
const agentUpdate = (id, actor, b, files) => act(id, actor, { key: b.idempotency_key, type: 'agent' }, async (t, s, notify) => {
  assigned(s, actor);
  if (s.destination_handler !== 'overseas_agent') throw conflict('This shipment is not handled by an overseas agent.');
  need(b, ['action']); const proof = needEvidence(b, files); const src = `agent: ${s.agent_name}`;
  if (b.action === 'out_for_delivery') { inStatus(s, 'RELEASED'); await move(t, s, 'OUT_FOR_DELIVERY', actor, { note: src }); }
  else if (b.action === 'delivered') { inStatus(s, 'OUT_FOR_DELIVERY', 'PARTIALLY_DELIVERED'); need(b, ['receiver_name']); await deliverPieces(t, s, actor, b, proof, notify); }
  else if (b.action === 'milestone') { need(b, ['note']); }
  else throw bad('action must be out_for_delivery, delivered or milestone.', 'action');
  await event(t, s, actor, 'agent_update', { note: b.note || b.action, source: src, data: { evidence: proof } });
});
const setHandler = (id, actor, b) => act(id, actor, {}, async (t, s) => {
  if (s.kind !== 'international') throw conflict('Only international shipments record a destination handler.');
  if (!['driver', 'overseas_agent'].includes(b.handler)) throw bad('handler must be driver or overseas_agent.', 'handler');
  if (b.handler === 'overseas_agent') need(b, ['agent_name']);
  await audit(t, s, actor, 'destination_handler', s.destination_handler, b.handler, b.agent_name);
  await update('af_shipments', s.id, { destination_handler: b.handler, agent_name: b.handler === 'overseas_agent' ? b.agent_name : null }, t);
});

/* ---------------- origin: receipt, measurements, screening, tender ---------------- */
/** Terminal receipt: shipper drop-off (airport origin) or driver handover (door origin). */
const terminalReceipt = (id, actor, b, files) => act(id, actor, { key: b.idempotency_key, type: 'receipt' }, async (t, s, notify) => {
  assigned(s, actor); inStatus(s, 'BOOKED', 'PICKED_UP');
  if (C.doorOrigin(s.scope) && s.status !== 'PICKED_UP') throw conflict('The driver pickup has not been recorded.');
  const proof = needEvidence(b, files); const count = num(b.pieces);
  if (count !== await pieceCount(t, s)) { await raise(t, s, actor, { category: 'piece_count_mismatch', blocking: true, description: `Terminal counted ${count} piece(s).`, evidence: proof }); return { held: true }; }
  await insert('af_handovers', { shipment_id: s.id, type: C.doorOrigin(s.scope) ? 'airport_handover' : 'terminal_dropoff', pieces: count, person: b.person, id_type: b.id_type, id_number: b.id_number, evidence: proof }, t);
  await move(t, s, 'AT_ORIGIN', actor);
  if (s.kind === 'international' && !await one("SELECT id FROM af_customs WHERE shipment_id = :s AND direction = 'export'", { s: s.id }, t)) await insert('af_customs', { shipment_id: s.id, direction: 'export', status: 'open' }, t);
  notify(toCustomer(s, 'Cargo received at the airport', s.number));
});
/** Actual weights, screening and KYC result. A heavier verified weight raises a price adjustment for Admin approval. */
const acceptance = (id, actor, b, files) => act(id, actor, { key: b.idempotency_key, type: 'acceptance' }, async (t, s, notify) => {
  assigned(s, actor); inStatus(s, 'AT_ORIGIN', 'AWAITING_ADJUSTMENT', 'READY_FOR_CARRIAGE');
  need(b, ['screening']);
  if (!['passed', 'failed', 'pending'].includes(b.screening)) throw bad('screening must be passed, failed or pending.', 'screening');
  const ev = needEvidence(b, files);
  const actual = list(b.pieces);
  const pieces = await q('SELECT * FROM af_pieces WHERE shipment_id = :s ORDER BY piece_no', { s: s.id }, t);
  for (const a of actual) {
    const p = pieces.find((x) => x.piece_no === num(a.piece_no));
    if (!p) throw bad(`Unknown piece ${a.piece_no}.`, 'pieces');
    const patch = { actual_kg: a.gross_kg, actual_length_cm: a.length_cm, actual_width_cm: a.width_cm, actual_height_cm: a.height_cm };
    await update('af_pieces', p.id, patch, t); Object.assign(p, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
  }
  await update('af_shipments', s.id, { screening: b.screening }, t); s.screening = b.screening;
  await event(t, s, actor, 'screening_' + b.screening, { data: { evidence: ev } });
  if (b.screening === 'failed') await raise(t, s, actor, { category: 'screening_failed', severity: 'high', blocking: true, description: b.note || 'Security screening failed', evidence: ev });
  if (b.rejected === true || b.rejected === 'true') { need(b, ['note']); await raise(t, s, actor, { category: 'cargo_rejected', severity: 'high', blocking: true, description: b.note, evidence: ev, owner: 'transporter' }); return { rejected: true }; }
  if (actual.length) {
    const rules = K.rulesOf(s); const w = AF.weights(pieces, rules, true);
    const quote = await AF.liveQuote(t, s);
    const billed = num((await one("SELECT COALESCE(MAX(chargeable_kg),0) k FROM af_quotes WHERE shipment_id = :s AND side = 'customer' AND status IN ('accepted','confirmed','adjustment_approved','adjustment_waived')", { s: s.id }, t)).k);
    await run("UPDATE af_quotes SET status = 'superseded' WHERE shipment_id = :s AND side = 'adjustment' AND status = 'pending'", { s: s.id }, t);
    if (w.chargeable_kg > billed * (1 + num(rules.weight_tolerance_pct) / 100)) {
      const amount = money((w.chargeable_kg - billed) * num(quote.rate_per_kg));
      await insert('af_quotes', { shipment_id: s.id, side: 'adjustment', version: num(quote.version), transporter_id: s.transporter_id, status: 'pending', currency: quote.currency, total: amount, chargeable_kg: w.chargeable_kg, data: { declared_kg: billed, verified_kg: w.chargeable_kg, evidence: ev } }, t);
      await update('af_shipments', s.id, { chargeable_kg: w.chargeable_kg }, t);
      if (s.status !== 'AWAITING_ADJUSTMENT') {
        // READY_FOR_CARRIAGE goes back to the gate; the status table has no such arrow, so it is an explicit, audited backend move.
        await move(t, s, 'AWAITING_ADJUSTMENT', SYSTEM, { note: `Verified ${w.chargeable_kg} kg exceeds quoted ${billed} kg`, override: s.status === 'READY_FOR_CARRIAGE' });
      }
      const auto = num(rules.adjustment_auto_approve_max) > 0 && amount <= num(rules.adjustment_auto_approve_max);
      if (auto) { await approveAdjustment(t, s, SYSTEM, amount, notify); await evaluateReady(t, s, SYSTEM, notify); }
      return { adjustment: { amount, currency: quote.currency, verified_kg: w.chargeable_kg, auto_approved: auto } };
    }
  }
  await evaluateReady(t, s, SYSTEM, notify);
});
async function approveAdjustment(t, s, actor, amount, notify) {
  const a = await one("SELECT * FROM af_quotes WHERE shipment_id = :s AND side = 'adjustment' AND status = 'pending'", { s: s.id }, t);
  const c = await AF.liveQuote(t, s);
  await update('af_quotes', a.id, { status: 'approved', total: amount }, t);
  await insert('af_quotes', { shipment_id: s.id, side: 'customer', version: num(c.version) + 1, transporter_id: c.transporter_id, provider_quote_id: c.provider_quote_id, status: 'adjustment_approved', currency: c.currency, total: money(num(c.total) + amount), tax: c.tax, payout: c.payout, rate_per_kg: c.rate_per_kg, chargeable_kg: a.chargeable_kg, data: J(c.data) }, t);
  await AF.raiseInvoice(t, s, 'adjustment', amount, c.currency, a.id);
  notify(toCustomer(s, 'Additional payment required', `${amount} ${c.currency}: verified weight is higher. Cargo is held until paid.`));
}
/** Admin approves (customer is billed) or waives the adjustment. */
const decideAdjustment = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['decision', 'reason']);
  const a = await one("SELECT * FROM af_quotes WHERE shipment_id = :s AND side = 'adjustment' AND status = 'pending'", { s: s.id }, t);
  if (!a) throw conflict('There is no pending price adjustment.');
  const c = await AF.liveQuote(t, s);
  if (b.decision === 'approve') await approveAdjustment(t, s, actor, money(b.amount ?? a.total), notify);
  else if (b.decision === 'waive') await update('af_quotes', a.id, { status: 'waived' }, t);
  else throw bad('decision must be approve or waive.', 'decision');
  await audit(t, s, actor, 'price_adjustment_' + b.decision, c.total, b.amount ?? a.total, b.reason);
  await evaluateReady(t, s, actor, notify);
});
const tender = (id, actor, b, files) => act(id, actor, {}, async (t, s) => {
  assigned(s, actor); need(b, ['accepted']);
  if (s.status !== 'READY_FOR_CARRIAGE') throw conflict(`Cargo cannot be tendered while the shipment is ${s.status}.`);
  const ev = needEvidence(b, files);
  if (String(b.accepted) === 'false') { need(b, ['reason']); await raise(t, s, actor, { category: 'airline_rejection', severity: 'high', blocking: true, description: b.reason, evidence: ev, owner: 'transporter' }); return; }
  if (!await one("SELECT id FROM af_flight_legs WHERE shipment_id = :s AND active = :y", { s: s.id, y: true }, t)) throw conflict('Add the flight legs before tendering.');
  await update('af_shipments', s.id, { tender_accepted: true }, t);
  await event(t, s, actor, 'tender_accepted', { data: { evidence: ev } });
});

/** READY_FOR_CARRIAGE is set only by the backend, when every gate passes. Returns the list of what is still missing. */
async function readiness(t, s) {
  const missing = [];
  const kyc = await q("SELECT role, kyc_status FROM af_parties WHERE shipment_id = :s AND role <> 'collector'", { s: s.id }, t);
  for (const p of kyc) if (p.kyc_status !== 'verified') missing.push(`${p.role} KYC`);
  if (s.screening !== 'passed') missing.push('security screening');
  missing.push(...(await missingDocs(t, s, 'carriage')).map((d) => `document: ${d}`));
  if (s.kind === 'international') {
    if (!await one("SELECT id FROM af_customs WHERE shipment_id = :s AND direction = 'export' AND status = 'released'", { s: s.id }, t)) missing.push('export customs clearance');
    const tt = J(s.trade_terms);
    if (!tt.ior_name || !tt.ior_registration) missing.push('importer of record');
  }
  if (await one("SELECT id FROM af_quotes WHERE shipment_id = :s AND side = 'adjustment' AND status = 'pending'", { s: s.id }, t)) missing.push('price adjustment decision');
  if (!s.credit_approved && await AF.unpaid(t, s, ['base', 'adjustment']) > 0) missing.push('payment');
  if ((await K.blockers(s, t)).length) missing.push('open exception');
  return missing;
}
async function evaluateReady(t, s, actor, notify) {
  if (!['AT_ORIGIN', 'AWAITING_ADJUSTMENT'].includes(s.status)) return false;
  if ((await readiness(t, s)).length) return false;
  await move(t, s, 'READY_FOR_CARRIAGE', SYSTEM, { note: 'All carriage checks passed' });
  notify(toPartner(s, 'Ready for carriage', `${s.number} can be tendered to the airline.`));
  return true;
}
const tradeTerms = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  if (s.kind !== 'international') throw conflict('Domestic shipments have no trade terms.');
  if (['IN_TRANSIT', 'ARRIVED', 'IMPORT_CLEARANCE', 'RELEASED'].includes(s.status) || C.TERMINAL.includes(s.status)) throw conflict('The importer of record must be set before departure.');
  need(b, ['ior_name', 'ior_registration']);
  const tt = { ...J(s.trade_terms), ior_name: b.ior_name, ior_registration: b.ior_registration };
  await update('af_shipments', s.id, { trade_terms: tt }, t); s.trade_terms = JSON.stringify(tt);
  await event(t, s, actor, 'importer_of_record', { note: b.ior_name });
  await evaluateReady(t, s, SYSTEM, notify);
});

/* ---------------- customs, release, collection ---------------- */
const CUSTOMS = ['open', 'submitted', 'clarification', 'inspection', 'assessed', 'payment_pending', 'held', 'refused', 'seized', 'released'];
const customs = (id, actor, b, files) => act(id, actor, { key: b.idempotency_key, type: 'customs' }, async (t, s, notify) => {
  assigned(s, actor); need(b, ['direction', 'status']);
  if (s.kind === 'domestic') throw conflict('Domestic shipments have no customs case.');
  if (!['export', 'import'].includes(b.direction) || !CUSTOMS.includes(b.status)) throw bad(`status must be one of: ${CUSTOMS.join(', ')}.`, 'status');
  let c = await one('SELECT * FROM af_customs WHERE shipment_id = :s AND direction = :d', { s: s.id, d: b.direction }, t);
  if (b.direction === 'import') {
    if (s.status === 'ARRIVED') await move(t, s, 'IMPORT_CLEARANCE', actor);
    else if (!c) throw conflict('The import case opens after arrival.');
  }
  if (!c) { c = { id: await insert('af_customs', { shipment_id: s.id, direction: b.direction, status: 'open' }, t), status: 'open', data: null }; }
  if (c.status === 'released') throw conflict('This customs case is already released.');
  const ev = evidence(b, files);
  if (b.status === 'released') { need(b, ['release_ref']); if (!ev) throw bad('Customs release needs evidence.', 'evidence'); }
  if (['held', 'refused', 'seized', 'clarification'].includes(b.status)) need(b, ['note']);
  const data = J(c.data);
  data.history = [...(data.history || []), { status: b.status, at: new Date().toISOString(), by: actor.name, note: b.note || null, evidence: ev, duty_amount: b.duty_amount, currency: b.currency, payer: b.payer, due_on: b.due_on }];
  await update('af_customs', c.id, { status: b.status, broker: b.broker, declaration_ref: b.declaration_ref, release_ref: b.release_ref, data }, t);
  await event(t, s, actor, `customs_${b.direction}_${b.status}`, { note: b.note });
  if (['refused', 'seized'].includes(b.status)) await raise(t, s, actor, { category: 'customs_' + b.status, severity: 'high', blocking: true, description: b.note });
  if (['clarification', 'assessed', 'payment_pending', 'held', 'released'].includes(b.status)) notify(toCustomer(s, `${b.direction} customs: ${b.status.replace('_', ' ')}`, b.note || s.number));
  if (b.direction === 'export') await evaluateReady(t, s, SYSTEM, notify);
});
const release = (id, actor, b, files) => act(id, actor, { key: b.idempotency_key, type: 'release' }, async (t, s, notify) => {
  assigned(s, actor);
  inStatus(s, s.kind === 'international' ? 'IMPORT_CLEARANCE' : 'ARRIVED');
  const proof = needEvidence(b, files);
  if (s.kind === 'international' && !await one("SELECT id FROM af_customs WHERE shipment_id = :s AND direction = 'import' AND status = 'released'", { s: s.id }, t)) throw conflict('Import customs has not released the cargo.');
  const miss = await missingDocs(t, s, 'release');
  if (miss.length) throw conflict(`Missing release documents: ${miss.join(', ')}.`);
  if (await one("SELECT id FROM af_charges WHERE shipment_id = :s AND kind IN ('terminal','storage') AND status = 'pending'", { s: s.id }, t)) throw conflict('Terminal or storage charges are still awaiting approval.');
  await move(t, s, 'RELEASED', actor, { patch: { released_at: new Date() } });
  await event(t, s, actor, 'cargo_released', { data: { evidence: proof } });
  if (!C.doorDestination(s.scope)) { await move(t, s, 'AWAITING_COLLECTION', SYSTEM, { note: 'Consignee notified' }); notify(toCustomer(s, 'Ready for collection', `The consignee can collect ${s.number} at ${s.destination_airport} with photo ID.`)); }
  else notify(toCustomer(s, 'Cargo released', `${s.number} will be delivered soon.`));
});
/** Airport-destination services: only the authorised consignee (matching ID) may collect. */
const collection = (id, actor, b, files) => act(id, actor, { key: b.idempotency_key, type: 'collection' }, async (t, s, notify) => {
  assigned(s, actor); inStatus(s, 'AWAITING_COLLECTION', 'PARTIALLY_DELIVERED');
  need(b, ['receiver_name', 'id_type', 'id_number']); const proof = needEvidence(b, files);
  const c = await one("SELECT * FROM af_parties WHERE shipment_id = :s AND role = 'consignee'", { s: s.id }, t);
  const norm = (v) => String(v || '').replace(/\W/g, '').toLowerCase();
  // only the consignee or the collector the customer named; a recorded ID number must match
  const allowed = [c, await one("SELECT * FROM af_parties WHERE shipment_id = :s AND role = 'collector'", { s: s.id }, t)].filter(Boolean);
  if (!allowed.some((p) => norm(p.name) === norm(b.receiver_name) && (!p.id_number || norm(p.id_number) === norm(b.id_number)))) {
    await insert('af_handovers', { shipment_id: s.id, type: 'consignee_collection', person: b.receiver_name, id_type: b.id_type, id_number: b.id_number, evidence: proof, refused: true, note: 'Not the authorised consignee' }, t);
    await raise(t, s, actor, { category: 'unauthorised_collection', severity: 'high', description: `${b.receiver_name} tried to collect.`, evidence: proof });
    notify(toCustomer(s, 'Collection refused', `${b.receiver_name} is not authorised to collect ${s.number}. Please confirm who should collect.`));
    return { refused: true };
  }
  await deliverPieces(t, s, actor, b, proof, notify);
});
const confirmDelivery = (id, actor, b) => act(id, actor, {}, async (t, s) => {
  inStatus(s, 'DELIVERED', 'PARTIALLY_DELIVERED', 'CLOSED');
  await update('af_shipments', s.id, { customer_confirmed_at: new Date() }, t);
  await event(t, s, actor, 'customer_confirmed_delivery', { note: b.note });
});

module.exports = { raise, requiredDocs, missingDocs, readiness, evaluateReady, uploadDoc, reviewDoc, waiveDoc, reviewKyc, airlineBooking, waybill, flightEvent, reroute, assignDriver, driverEvent, agentUpdate, setHandler, terminalReceipt, acceptance, decideAdjustment, tender, tradeTerms, customs, release, collection, confirmDelivery };
