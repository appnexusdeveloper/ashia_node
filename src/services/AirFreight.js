'use strict';
/** Air Freight commercial stages: booking + validation, review, sourcing, quotes, acceptance, provider confirmation, payment, refunds and cancellation. */
const K = require('./AirFreightCore');
const C = require('../support/AirConfig');
const { q, one, run, insert, update, J, bad, conflict, need, num, money, hours, past, move, event, audit, act, toCustomer, toPartner, SYSTEM, ApiError, sequelize } = K;

const F = () => require('../support/FreightConfig');
const code = (v) => String(v || '').trim().toUpperCase();
const list = (v) => (Array.isArray(v) ? v : typeof v === 'string' && v.trim().startsWith('[') ? J(v, []) : v ? String(v).split(',') : []).map((x) => (typeof x === 'string' ? x.trim() : x)).filter(Boolean);

/* ---------------- weight ---------------- */
function weights(pieces, rules, actual = false) {
  let gross = 0; let volumetric = 0;
  for (const p of pieces) {
    const d = (k) => num(actual ? p['actual_' + k] ?? p[k] : p[k]);
    gross += actual ? num(p.actual_kg ?? p.gross_kg) : num(p.gross_kg);
    volumetric += (d('length_cm') * d('width_cm') * d('height_cm')) / rules.volumetric_divisor;
  }
  const step = num(rules.weight_rounding_kg) || 0.5;
  const chargeable = Math.max(num(rules.minimum_chargeable_kg), Math.ceil(Math.max(gross, volumetric) / step - 1e-9) * step);
  return { gross_kg: money(gross), volumetric_kg: money(volumetric), chargeable_kg: money(chargeable) };
}

/* ---------------- booking ---------------- */
function clean(b, rules) {
  need(b, ['scope', 'origin_country', 'destination_country', 'origin_airport', 'destination_airport', 'commodity', 'declared_value', 'currency', 'ready_date']);
  if (!C.SCOPES.includes(b.scope)) throw bad(`scope must be one of: ${C.SCOPES.join(', ')}.`, 'scope');
  const d = {
    scope: b.scope, service_level: b.service_level === 'express' ? 'express' : 'standard',
    origin_country: code(b.origin_country), destination_country: code(b.destination_country), origin_airport: code(b.origin_airport), destination_airport: code(b.destination_airport),
    pickup_address: b.pickup_address || null, delivery_address: b.delivery_address || null, commodity: String(b.commodity).slice(0, 160),
    declared_value: money(b.declared_value), currency: code(b.currency).slice(0, 3), ready_date: String(b.ready_date).slice(0, 10), deadline: b.deadline ? String(b.deadline).slice(0, 10) : null,
  };
  d.kind = d.origin_country === d.destination_country ? 'domestic' : 'international';
  if (d.origin_airport === d.destination_airport) throw bad('Destination airport must differ from origin airport.', 'destination_airport');
  for (const [ak, ck] of [['origin_airport', 'origin_country'], ['destination_airport', 'destination_country']]) {
    const ap = F().airportByCode(d[ak]);
    if (!ap || ap.status !== 'Active' || rules.disabled_airports.includes(d[ak])) throw bad(`${d[ak]} is not an enabled airport.`, ak);
    if (ap.country && String(ap.country).length === 2 && ap.country !== d[ck]) throw bad(`Airport ${d[ak]} is not in ${d[ck]}.`, ak);
  }
  if (C.doorOrigin(d.scope) && !d.pickup_address) throw bad('A pickup address is required for door-origin services.', 'pickup_address');
  if (C.doorDestination(d.scope) && !d.delivery_address) throw bad('A delivery address is required for door-destination services.', 'delivery_address');

  const special = list(b.special); const details = J(b.special_details, {});
  for (const k of special) {
    if (!(k in C.SPECIAL)) throw bad(`Unknown special cargo type: ${k}.`, 'special');
    const miss = C.SPECIAL[k].filter((f) => !details[f]);
    if (miss.length) throw bad(`${k.replace(/_/g, ' ')} requires: ${miss.join(', ')}.`, 'special_details');
  }
  d.special = JSON.stringify(special); d.special_details = JSON.stringify(details);

  const text = d.commodity.toLowerCase();
  if (rules.prohibited_commodities.some((x) => text.includes(String(x).toLowerCase()))) throw bad('This commodity is prohibited and cannot be booked.', 'commodity');
  const blocked = rules.blocked_routes.find((r) => r.origin_country === d.origin_country && r.destination_country === d.destination_country && (!r.category || special.includes(r.category)));
  if (blocked) throw bad(`This route is not available: ${blocked.reason || 'restricted'}.`, 'destination_country');

  const pieces = list(b.pieces);
  if (!pieces.length) throw bad('At least one cargo piece is required.', 'pieces');
  pieces.forEach((p, i) => { for (const f of ['length_cm', 'width_cm', 'height_cm', 'gross_kg']) if (!(num(p[f]) > 0)) throw bad(`Piece ${i + 1}: ${f} must be greater than zero.`, 'pieces'); });

  const parties = {};
  for (const role of ['shipper', 'consignee']) { const p = J(b[role], {}); if (!p.name || !p.phone) throw bad(`The ${role} name and phone are required.`, role); parties[role] = p; }

  const tt = J(b.trade_terms, {});
  if (d.kind === 'international') {
    if (!C.INCOTERMS.includes(code(tt.incoterm))) throw bad('An Incoterm is required for international shipments.', 'trade_terms');
    if (!tt.named_place) throw bad('The Incoterm named place is required.', 'trade_terms');
    if (!['shipper', 'consignee'].includes(tt.duty_payer)) throw bad('duty_payer must be shipper or consignee.', 'trade_terms');
    tt.incoterm = code(tt.incoterm);
  }
  d.trade_terms = JSON.stringify(d.kind === 'international' ? tt : {});
  for (const code_ of [d.origin_airport, d.destination_airport]) {
    const a = rules.airports.find((x) => x.code === code_); if (!a) continue;
    if (a.max_piece_kg && pieces.some((p) => num(p.gross_kg) > a.max_piece_kg)) throw bad(`${code_} cannot handle pieces over ${a.max_piece_kg} kg.`, 'pieces');
    const no = a.handles && special.find((x) => !a.handles.includes(x));
    if (no) throw bad(`${code_} does not handle ${no.replace(/_/g, ' ')}.`, 'special');
  }
  d.insurance = b.insurance ? JSON.stringify(J(b.insurance, {})) : null;
  return { d, pieces, parties };
}

async function createBooking(actor, b) {
  const rules = await K.currentRules();
  const { d, pieces, parties } = clean(b, rules.data);
  if (!actor.customerId) throw new ApiError(403, 'A customer account is required.');
  const key = b.idempotency_key ? `book:${actor.customerId}:${b.idempotency_key}`.slice(0, 190) : null;
  if (key) { const e = await one('SELECT shipment_id FROM af_events WHERE idempotency_key = :k', { k: key }); if (e) return { ...(await one('SELECT id, number, status FROM af_shipments WHERE id = :i', { i: e.shipment_id })), duplicate: true }; }
  const stamp = Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase().padStart(2, '0');
  return K.serial('s' + 'all', () => sequelize.transaction(async (t) => {
    const bookingId = await insert('bookings', { number: `BKA-${stamp}`.slice(0, 30), customer_id: actor.customerId, service: 'Air Freight', origin: d.origin_airport, destination: d.destination_airport, pickup_date: d.ready_date, amount: 0, status: 'Pending', currency: d.currency, cargo_description: d.commodity, source: 'air_freight' }, t);
    const w = weights(pieces, rules.data);
    const s = { ...d, number: `AIR-${stamp}`, booking_id: bookingId, customer_id: actor.customerId, status: 'DRAFT', rules_version: rules.version, rules: JSON.stringify(rules.data), gross_kg: w.gross_kg, chargeable_kg: w.chargeable_kg, destination_handler: 'driver' };
    s.id = await insert('af_shipments', s, t);
    let n = 0;
    for (const p of pieces) await insert('af_pieces', { shipment_id: s.id, piece_no: ++n, package_type: p.package_type || 'carton', length_cm: p.length_cm, width_cm: p.width_cm, height_cm: p.height_cm, gross_kg: p.gross_kg }, t);
    for (const [role, p] of Object.entries(parties)) await insert('af_parties', { shipment_id: s.id, role, name: p.name, company: p.company, phone: p.phone, email: p.email, address: p.address, id_type: p.id_type, id_number: p.id_number }, t);
    if (key) await event(t, s, actor, 'booking_created', { key });
    if (b.submit !== false && b.submit !== 'false') { await move(t, s, 'SUBMITTED', actor); await autoApprove(t, s); }
    return { id: s.id, number: s.number, status: s.status, booking_id: bookingId, ...w };
  }));
}
/** DRAFT -> SUBMITTED, or INFO_REQUIRED -> SUBMITTED after the customer answers. */
const submit = (id, actor, b = {}) => act(id, actor, { key: b.idempotency_key, type: 'submit' }, async (t, s) => { await move(t, s, 'SUBMITTED', actor, { note: b.note, patch: { info_reason: null, info_due_at: null } }); await autoApprove(t, s); });
/** Approval rule: ordinary, complete requests may skip the manual review. */
async function autoApprove(t, s) {
  if (K.rulesOf(s).auto_approve_sourcing && !J(s.special, []).length) await move(t, s, 'SOURCING', SYSTEM, { note: 'Auto-approved by rule' });
}
/** Why this provider may not serve this shipment (null when eligible or no rule exists for them). */
function ineligible(s, transporterId) {
  const e = K.rulesOf(s).provider_eligibility.find((x) => num(x.transporter_id) === num(transporterId)); if (!e) return null;
  const today = new Date().toISOString().slice(0, 10);
  if (e.countries && ![s.origin_country, s.destination_country].every((c) => e.countries.includes(c))) return 'route not covered';
  if (e.special && J(s.special, []).some((x) => !e.special.includes(x))) return 'cargo type not covered';
  if (e.licence_expiry && e.licence_expiry < today) return 'licence expired';
  if (e.insurance_expiry && e.insurance_expiry < today) return 'insurance expired';
  return null;
}

/** Customer change request. Before payment it is revalidated and re-sourced (new quote version); afterwards Admin decides. */
const changeRequest = (id, actor, b) => act(id, actor, { key: b.idempotency_key, type: 'change' }, async (t, s, notify) => {
  need(b, ['reason']);
  if (C.TERMINAL.includes(s.status) || s.status === 'DELIVERED') throw conflict('This shipment can no longer be changed.');
  const changes = J(b.changes, {});
  if (!['SUBMITTED', 'INFO_REQUIRED', 'SOURCING', 'QUOTED', 'CUSTOMER_ACCEPTED'].includes(s.status)) {
    const exId = await require('./AirFreightOps').raise(t, s, actor, { category: 'change_request', description: `${b.reason} ${JSON.stringify(changes)}`.slice(0, 2000) });
    return { applied: false, exception_id: exId };
  }
  const pieces = list(changes.pieces).length ? list(changes.pieces) : await q('SELECT * FROM af_pieces WHERE shipment_id = :s ORDER BY piece_no', { s: s.id }, t);
  const parties = Object.fromEntries((await q('SELECT * FROM af_parties WHERE shipment_id = :s', { s: s.id }, t)).map((p) => [p.role, p]));
  const merged = { ...s, special: J(s.special, []), special_details: J(s.special_details, {}), trade_terms: J(s.trade_terms, {}), ...changes, pieces, shipper: { ...parties.shipper, ...J(changes.shipper, {}) }, consignee: { ...parties.consignee, ...J(changes.consignee, {}) } };
  const next = clean(merged, K.rulesOf(s));
  const w = weights(next.pieces, K.rulesOf(s));
  await audit(t, s, actor, 'change_request', Object.fromEntries(Object.keys(changes).filter((k) => k in s).map((k) => [k, s[k]])), changes, b.reason);
  await update('af_shipments', s.id, { ...next.d, gross_kg: w.gross_kg, chargeable_kg: w.chargeable_kg, review_cleared: false }, t);
  Object.assign(s, next.d, { chargeable_kg: w.chargeable_kg });
  if (list(changes.pieces).length) {
    await run('DELETE FROM af_pieces WHERE shipment_id = :s', { s: s.id }, t); let n = 0;
    for (const p of next.pieces) await insert('af_pieces', { shipment_id: s.id, piece_no: ++n, package_type: p.package_type || 'carton', length_cm: p.length_cm, width_cm: p.width_cm, height_cm: p.height_cm, gross_kg: p.gross_kg }, t);
  }
  for (const role of ['shipper', 'consignee']) if (changes[role]) { const p = next.parties[role]; await update('af_parties', parties[role].id, { name: p.name, phone: p.phone, email: p.email, address: p.address, id_type: p.id_type, id_number: p.id_number, kyc_status: 'pending' }, t); }
  await run("UPDATE af_quotes SET status = 'superseded' WHERE shipment_id = :s AND status IN ('submitted','offered','accepted')", { s: s.id }, t);
  if (['QUOTED', 'CUSTOMER_ACCEPTED'].includes(s.status)) await move(t, s, 'SOURCING', actor, { note: 'Changed by customer: new quotation needed', patch: { transporter_id: null, confirm_due_at: null } });
  await event(t, s, actor, 'change_applied', { note: b.reason });
  notify(toPartner(s, 'Shipment changed', `${s.number}: please review and re-quote.`));
  return { applied: true, ...w };
});
/** The person the customer authorises to collect at the destination terminal, besides the consignee. */
const authoriseCollector = (id, actor, b) => act(id, actor, {}, async (t, s) => {
  need(b, ['name', 'id_number']);
  if (C.TERMINAL.includes(s.status) || s.status === 'DELIVERED') throw conflict('This shipment can no longer be changed.');
  await run("DELETE FROM af_parties WHERE shipment_id = :s AND role = 'collector'", { s: s.id }, t);
  await insert('af_parties', { shipment_id: s.id, role: 'collector', name: b.name, phone: b.phone, id_type: b.id_type, id_number: b.id_number, kyc_status: 'verified' }, t);
  await event(t, s, actor, 'collector_authorised', { note: b.name });
});

/* ---------------- admin review ---------------- */
const review = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['decision']);
  if (b.decision === 'approve') {
    const special = J(s.special, []);
    if (special.some((x) => C.REVIEW_REQUIRED.includes(x)) && !s.review_cleared) throw conflict('Specialist compliance review must be recorded before sourcing.');
    await move(t, s, 'SOURCING', actor, { note: b.note });
  } else if (b.decision === 'request_info') {
    need(b, ['reason']);
    const due = hours(K.rulesOf(s).info_due_hours);
    await move(t, s, 'INFO_REQUIRED', actor, { note: b.reason, patch: { info_reason: b.reason, info_due_at: due } });
    notify(toCustomer(s, 'Information required', b.reason));
  } else if (b.decision === 'reject') {
    need(b, ['reason']);
    await move(t, s, 'REJECTED', actor, { note: b.reason });
    await run("UPDATE bookings SET status = 'Rejected' WHERE id = :i", { i: s.booking_id }, t);
    notify(toCustomer(s, 'Air freight request rejected', b.reason));
  } else throw bad('decision must be approve, request_info or reject.', 'decision');
});
const specialistReview = (id, actor, b) => act(id, actor, {}, async (t, s) => {
  need(b, ['note']);
  await update('af_shipments', s.id, { review_cleared: b.outcome !== 'refused' }, t);
  await audit(t, s, actor, 'specialist_review', null, { outcome: b.outcome || 'cleared' }, b.note);
  await event(t, s, actor, 'specialist_review', { note: b.note, visible: false });
});

/* ---------------- sourcing ---------------- */
const invite = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  if (s.status !== 'SOURCING') throw conflict('Providers can only be invited while sourcing.');
  let ids = list(b.transporter_ids).map(Number);
  if (b.all === true || b.all === 'true') ids = (await q("SELECT id FROM transporters WHERE status = 'Active' AND deleted_at IS NULL", {}, t)).map((x) => x.id).filter((x) => !ineligible(s, x));
  if (!ids.length) throw bad('Select at least one eligible provider.', 'transporter_ids');
  const respondBy = hours(K.rulesOf(s).provider_response_hours);
  let sent = 0;
  for (const tid of ids) {
    if (!await one("SELECT id FROM transporters WHERE id = :i AND status = 'Active' AND deleted_at IS NULL", { i: tid }, t)) throw bad(`Transporter ${tid} is not an active, eligible provider.`, 'transporter_ids');
    const why = ineligible(s, tid);
    if (why) throw bad(`Transporter ${tid} is not eligible: ${why}.`, 'transporter_ids');
    const x = await one('SELECT id FROM af_invites WHERE shipment_id = :s AND transporter_id = :t', { s: s.id, t: tid }, t);
    if (x) await update('af_invites', x.id, { status: 'invited', respond_by: respondBy, reason: null }, t);
    else await insert('af_invites', { shipment_id: s.id, transporter_id: tid, status: 'invited', respond_by: respondBy }, t);
    sent++; notify(toPartner(s, 'New air freight opportunity', `${s.origin_airport} to ${s.destination_airport}, ${s.chargeable_kg} kg`, tid));
  }
  await event(t, s, actor, 'providers_invited', { note: `${sent} provider(s) invited`, visible: false });
  return { invited: sent };
});
const inviteOf = async (t, s, tid) => { const x = await one('SELECT * FROM af_invites WHERE shipment_id = :s AND transporter_id = :t', { s: s.id, t: tid }, t); if (!x) throw new ApiError(404, 'Shipment not found.'); return x; };
const respond = (id, actor, b) => act(id, actor, {}, async (t, s) => {
  const x = await inviteOf(t, s, actor.transporterId);
  if (!['accept', 'decline', 'clarify'].includes(b.decision)) throw bad('decision must be accept, decline or clarify.', 'decision');
  if (b.decision !== 'accept') need(b, ['reason']);
  await update('af_invites', x.id, { status: { accept: 'accepted', decline: 'declined', clarify: 'clarification' }[b.decision], reason: b.reason || null }, t);
  await event(t, s, actor, 'invite_' + b.decision, { note: b.reason, visible: false });
});

/* ---------------- quotes ---------------- */
const providerQuote = (id, actor, b) => act(id, actor, { key: b.idempotency_key, type: 'provider_quote' }, async (t, s) => {
  if (s.status !== 'SOURCING') throw conflict('This shipment is not open for quotations.');
  const inv = await inviteOf(t, s, actor.transporterId);
  if (inv.status === 'declined') throw conflict('You declined this opportunity.');
  need(b, ['airline', 'currency', 'rate_per_kg', 'transit_days']);
  const rules = K.rulesOf(s); const legs = list(b.flight_legs);
  let kg = Math.max(num(b.chargeable_kg) || num(s.chargeable_kg), num(s.chargeable_kg));
  if (rules.airlines.length) {
    const carrier = rules.airlines.find((a) => String(a.name).toLowerCase() === String(b.airline).toLowerCase());
    if (!carrier) throw bad('That airline or agent is not enabled.', 'airline');
    if (carrier.countries && ![s.origin_country, s.destination_country].every((c) => carrier.countries.includes(c))) throw bad('That airline does not cover this route.', 'airline');
    const pieces = await q('SELECT * FROM af_pieces WHERE shipment_id = :s', { s: s.id }, t);
    if (carrier.max_piece_kg && pieces.some((p) => num(p.gross_kg) > carrier.max_piece_kg)) throw bad(`A piece exceeds the carrier limit of ${carrier.max_piece_kg} kg.`, 'airline');
    if (carrier.volumetric_divisor) kg = Math.max(kg, weights(pieces, { ...rules, volumetric_divisor: carrier.volumetric_divisor }).chargeable_kg);
  }
  const surcharges = list(b.surcharges);
  const total = money(Math.max(num(b.minimum_charge), num(b.rate_per_kg) * kg) + surcharges.reduce((a, x) => a + num(x.amount), 0));
  if (!(total > 0)) throw bad('The quotation total must be greater than zero.', 'rate_per_kg');
  await run("UPDATE af_quotes SET status = 'superseded' WHERE shipment_id = :s AND side = 'provider' AND transporter_id = :t", { s: s.id, t: actor.transporterId }, t);
  const version = num((await one("SELECT COALESCE(MAX(version),0) v FROM af_quotes WHERE shipment_id = :s AND side = 'provider' AND transporter_id = :t", { s: s.id, t: actor.transporterId }, t)).v) + 1;
  const validUntil = hours(num(b.valid_hours) || rules.quote_validity_hours);
  const quoteId = await insert('af_quotes', { shipment_id: s.id, side: 'provider', version, transporter_id: actor.transporterId, status: 'submitted', currency: code(b.currency), total, rate_per_kg: b.rate_per_kg, chargeable_kg: kg, valid_until: validUntil, data: { airline: b.airline, agent: b.agent, routing: b.routing, flight_legs: legs, surcharges, minimum_charge: num(b.minimum_charge), transit_days: num(b.transit_days), exclusions: b.exclusions, customs_brokerage: !!b.customs_brokerage, local_delivery: !!b.local_delivery } }, t);
  await update('af_invites', inv.id, { status: 'quoted' }, t);
  await event(t, s, actor, 'provider_quote', { note: `Provider quote v${version}`, visible: false });
  return { quote_id: quoteId, total, valid_until: validUntil };
});

/** Admin selects a provider offer and sets the customer price independently. */
const approveQuote = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['provider_quote_id', 'selling_price']);
  if (s.status !== 'SOURCING') throw conflict('A customer quote can only be issued while sourcing.');
  const p = await one("SELECT * FROM af_quotes WHERE id = :i AND shipment_id = :s AND side = 'provider' AND status = 'submitted'", { i: b.provider_quote_id, s: s.id }, t);
  if (!p) throw bad('That provider quote is not available.', 'provider_quote_id');
  if (past(p.valid_until)) throw conflict('That provider quote has expired.');
  const price = money(b.selling_price);
  const rate = K.rulesOf(s).tax_rates.find((x) => x.country === s.origin_country);
  const tax = b.tax === undefined || b.tax === '' ? money(price * num(rate && rate.pct) / 100) : money(b.tax); const payout = money(b.payout ?? p.total);
  if (!(price > 0)) throw bad('selling_price must be greater than zero.', 'selling_price');
  const rules = K.rulesOf(s); const validUntil = new Date(Math.min(hours(num(b.valid_hours) || rules.quote_validity_hours).getTime(), new Date(p.valid_until).getTime()));
  const version = num((await one("SELECT COALESCE(MAX(version),0) v FROM af_quotes WHERE shipment_id = :s AND side = 'customer'", { s: s.id }, t)).v) + 1;
  const pd = J(p.data);
  await run("UPDATE af_quotes SET status = 'superseded' WHERE shipment_id = :s AND side = 'customer' AND status = 'offered'", { s: s.id }, t);
  const quoteId = await insert('af_quotes', { shipment_id: s.id, side: 'customer', version, transporter_id: p.transporter_id, provider_quote_id: p.id, status: 'offered', currency: p.currency, total: money(price + tax), tax, payout, rate_per_kg: money(price / num(p.chargeable_kg)), chargeable_kg: p.chargeable_kg, valid_until: validUntil, data: { airline: pd.airline, routing: pd.routing, transit_days: pd.transit_days, inclusions: b.inclusions || null, exclusions: b.exclusions || pd.exclusions || null, terms: b.terms || null, cancellation_fee_pct: rules.cancellation_fee_pct } }, t);
  await move(t, s, 'QUOTED', actor, { note: `Quote v${version}` });
  await audit(t, s, actor, 'commercial_approval', null, { selling_price: price, tax, payout, margin: money(price - payout) }, b.note);
  notify(toCustomer(s, 'Your air freight quotation is ready', `${money(price + tax)} ${p.currency}, valid until ${validUntil.toISOString().slice(0, 16)} UTC.`));
  return { quote_id: quoteId };
});

const liveQuote = (t, s) => one("SELECT * FROM af_quotes WHERE shipment_id = :s AND side = 'customer' AND status IN ('offered','accepted','confirmed') ORDER BY version DESC LIMIT 1", { s: s.id }, t);

/** Customer accepts or rejects. No money is collected here. */
const decideQuote = (id, actor, b) => act(id, actor, { key: b.idempotency_key, type: 'decide' }, async (t, s, notify) => {
  const c = await liveQuote(t, s);
  if (s.status !== 'QUOTED' || !c) throw conflict('There is no quotation waiting for your decision.');
  if (b.decision === 'reject') { await update('af_quotes', c.id, { status: 'rejected' }, t); await move(t, s, 'REJECTED', actor, { note: b.reason || 'Customer rejected the quotation' }); return; }
  if (b.decision !== 'accept') throw bad('decision must be accept or reject.', 'decision');
  if (past(c.valid_until)) { await update('af_quotes', c.id, { status: 'expired' }, t); await move(t, s, 'EXPIRED', K.SYSTEM, { note: 'Quote validity elapsed' }); return { expired: true, message: 'This quotation has expired.' }; }
  if (b.quote_version && num(b.quote_version) !== num(c.version)) throw conflict('A newer quotation version exists.');
  await update('af_quotes', c.id, { status: 'accepted' }, t);
  const due = hours(K.rulesOf(s).provider_response_hours);
  await move(t, s, 'CUSTOMER_ACCEPTED', actor, { patch: { transporter_id: c.transporter_id, confirm_due_at: due, chargeable_kg: c.chargeable_kg } });
  await run('UPDATE bookings SET amount = :a, currency = :c WHERE id = :i', { a: c.total, c: c.currency, i: s.booking_id }, t);
  notify(toPartner(s, 'Assignment: confirm price and space', `${s.number}: confirm before ${due.toISOString().slice(0, 16)} UTC.`));
});

async function raiseInvoice(t, s, kind, amount, currency, refId, tax = 0) {
  const found = await one('SELECT invoice_id FROM af_invoices WHERE shipment_id = :s AND kind = :k AND COALESCE(ref_id,0) = :r', { s: s.id, k: kind, r: refId || 0 }, t);
  if (found) return found.invoice_id;
  const number = `INV-AF${kind[0].toUpperCase()}-${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 36).toString(36).toUpperCase()}`.slice(0, 24);
  const due = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
  const invoiceId = await insert('invoices', { number, customer_id: s.customer_id, booking_id: s.booking_id, issued_on: new Date().toISOString().slice(0, 10), due_on: due, amount, paid: 0, currency, subtotal: money(amount - tax), tax_total: money(tax) }, t);
  await insert('af_invoices', { shipment_id: s.id, invoice_id: invoiceId, kind, ref_id: refId || 0 }, t);
  return invoiceId;
}
/** Unpaid amount on this shipment's invoices (only verified, server-recorded payments move invoices.paid). */
async function unpaid(t, s, kinds) {
  const rows = await q('SELECT l.kind, i.amount, i.paid FROM af_invoices l JOIN invoices i ON i.id = l.invoice_id WHERE l.shipment_id = :s AND i.deleted_at IS NULL', { s: s.id }, t);
  return money(rows.filter((r) => !kinds || kinds.includes(r.kind)).reduce((a, r) => a + Math.max(0, num(r.amount) - num(r.paid)), 0));
}

/** Transporter confirms price and space (only then may money be collected), or rejects and sends the case back to Admin. */
const confirmAssignment = (id, actor, b) => act(id, actor, { key: b.idempotency_key, type: 'confirm' }, async (t, s, notify) => {
  if (s.status !== 'CUSTOMER_ACCEPTED' || s.transporter_id !== actor.transporterId) throw conflict('There is no assignment waiting for your confirmation.');
  const c = await liveQuote(t, s);
  const p = await one('SELECT * FROM af_quotes WHERE id = :i', { i: c.provider_quote_id }, t);
  const changed = b.price !== undefined && b.price !== '' && money(b.price) !== money(p.total);
  if (b.decision === 'reject' || changed || past(s.confirm_due_at) || past(p.valid_until)) {
    const why = b.decision === 'reject' ? b.reason || 'Provider rejected the assignment' : changed ? 'Provider price changed: a new customer quotation is required' : 'Confirmation window elapsed';
    await reassign(t, s, c, actor, why);
    notify(toCustomer(s, 'Your booking is being re-sourced', 'No payment has been taken. We will send an updated quotation.'));
    return { reassigned: true, reason: why };
  }
  if (b.decision !== 'accept') throw bad('decision must be accept or reject.', 'decision');
  await update('af_quotes', c.id, { status: 'confirmed' }, t);
  const due = hours(K.rulesOf(s).payment_window_hours);
  await move(t, s, 'AWAITING_PAYMENT', actor, { note: 'Price and space confirmed', patch: { payment_due_at: due } });
  const invoiceId = await raiseInvoice(t, s, 'base', c.total, c.currency, 0, c.tax);
  notify(toCustomer(s, 'Payment is now open', `${s.number}: ${c.total} ${c.currency} due by ${due.toISOString().slice(0, 16)} UTC.`));
  return { invoice_id: invoiceId };
});
async function reassign(t, s, c, actor, why) {
  await update('af_quotes', c.id, { status: 'superseded' }, t);
  await run("UPDATE af_invites SET status = 'declined', reason = :w WHERE shipment_id = :s AND transporter_id = :t", { w: String(why).slice(0, 250), s: s.id, t: s.transporter_id }, t);
  await move(t, s, 'SOURCING', actor, { note: why, patch: { transporter_id: null, confirm_due_at: null } });
}

/** Trusted server-side check: CONFIRMED only when the invoice is paid or an approver granted credit. */
async function confirmIfPaid(t, s, notify, actor = K.SYSTEM) {
  if (s.status !== 'AWAITING_PAYMENT') return false;
  if (!s.credit_approved && await unpaid(t, s, ['base']) > 0) return false;
  if (!await one('SELECT id FROM af_invoices WHERE shipment_id = :s', { s: s.id }, t)) return false;
  await move(t, s, 'CONFIRMED', actor, { note: s.credit_approved ? 'Approved credit' : 'Verified payment' });
  const b = await one('SELECT number FROM bookings WHERE id = :i', { i: s.booking_id }, t);
  const shipmentId = await insert('shipments', { number: s.number, booking_id: s.booking_id, customer_id: s.customer_id, service: 'Air Freight', origin: s.origin_airport, destination: s.destination_airport, status: 'Pending' }, t);
  await update('af_shipments', s.id, { shipment_id: shipmentId }, t); s.shipment_id = shipmentId;
  await run("UPDATE bookings SET status = 'Shipment Created' WHERE id = :i", { i: s.booking_id }, t);
  notify(toCustomer(s, 'Booking confirmed', `${s.number} (${b.number}) is confirmed.`));
  notify(toPartner(s, 'Book airline capacity', `${s.number} is paid and ready for airline booking.`));
  return true;
}
/** Re-evaluate everything a payment can unblock. Safe to call repeatedly (webhooks, retries). */
const syncPayment = (id) => act(id, SYSTEM, {}, async (t, s, notify) => {
  await confirmIfPaid(t, s, notify);
  if (s.status === 'AWAITING_ADJUSTMENT') await require('./AirFreightOps').evaluateReady(t, s, SYSTEM, notify);
});
async function onInvoice(invoiceId) {
  const r = await one('SELECT shipment_id FROM af_invoices WHERE invoice_id = :i', { i: invoiceId });
  return r ? syncPayment(r.shipment_id) : null;
}
const approveCredit = async (id, actor, b) => {
  const row = await one('SELECT customer_id FROM af_shipments WHERE id = :i', { i: parseInt(id, 10) || 0 });
  if (row) {   // corporate credit limit, when one is set: unpaid air invoices count on top of transport orders
    const air = await one('SELECT COALESCE(SUM(i.amount - i.paid),0) n FROM invoices i JOIN af_invoices l ON l.invoice_id = i.id WHERE i.customer_id = :c AND i.deleted_at IS NULL AND i.amount > i.paid', { c: row.customer_id });
    await require('./BusinessAccounts').assertCredit({ customer_id: row.customer_id }, money(air.n));
  }
  return creditAction(id, actor, b);
};
const creditAction = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['reason']);
  await update('af_shipments', s.id, { credit_approved: true }, t); s.credit_approved = true;
  await audit(t, s, actor, 'credit_approved', false, true, b.reason);
  await confirmIfPaid(t, s, notify, actor);
  if (s.status === 'AWAITING_ADJUSTMENT') await require('./AirFreightOps').evaluateReady(t, s, actor, notify);
});

/* ---------------- cancellation + refunds ---------------- */
function cancellationPct(s) {
  const f = K.rulesOf(s).cancellation_fee_pct;
  if (['IN_TRANSIT', 'ARRIVED', 'IMPORT_CLEARANCE', 'RELEASED', 'OUT_FOR_DELIVERY', 'AWAITING_COLLECTION', 'PARTIALLY_DELIVERED', 'DELIVERED'].includes(s.status)) return f.after_departure;
  if (['PICKED_UP', 'AT_ORIGIN', 'AWAITING_ADJUSTMENT', 'READY_FOR_CARRIAGE'].includes(s.status)) return f.after_origin;
  return s.status === 'BOOKED' ? f.after_booking : f.before_booking;
}
const cancel = (id, actor, b) => act(id, actor, {}, async (t, s, notify) => {
  need(b, ['reason']);
  const paid = money((await one('SELECT COALESCE(SUM(i.paid),0) p FROM af_invoices l JOIN invoices i ON i.id = l.invoice_id WHERE l.shipment_id = :s', { s: s.id }, t)).p);
  const base = money((await liveQuote(t, s))?.total);
  const fee = money(base * cancellationPct(s) / 100);
  const refund = money(Math.max(0, paid - fee));
  await audit(t, s, actor, 'cancelled', s.status, 'CANCELLED', b.reason);
  await move(t, s, 'CANCELLED', actor, { note: b.reason });
  await run("UPDATE bookings SET status = 'Cancelled' WHERE id = :i", { i: s.booking_id }, t);
  if (refund > 0) await insert('af_refunds', { shipment_id: s.id, amount: refund, currency: s.currency, reason: b.reason, status: 'requested' }, t);
  notify(toCustomer(s, 'Booking cancelled', `${s.number}: cancellation fee ${fee}, refund due ${refund} ${s.currency}.`));
  if (s.transporter_id) notify(toPartner(s, 'Booking cancelled', `${s.number} was cancelled.`));
  return { fee, refund };
});
/** Refunds move requested -> approved -> paid (with a gateway/bank reference); never paid twice. */
const refund = (id, actor, b) => act(id, actor, { key: b.idempotency_key, type: 'refund' }, async (t, s, notify) => {
  if (b.action === 'request') {
    need(b, ['amount', 'reason']);
    const paid = money((await one('SELECT COALESCE(SUM(i.paid),0) p FROM af_invoices l JOIN invoices i ON i.id = l.invoice_id WHERE l.shipment_id = :s', { s: s.id }, t)).p);
    const committed = money((await one("SELECT COALESCE(SUM(amount),0) a FROM af_refunds WHERE shipment_id = :s AND status <> 'rejected'", { s: s.id }, t)).a);
    if (!(num(b.amount) > 0) || money(b.amount) > money(paid - committed)) throw bad('The refund exceeds the verified amount paid.', 'amount');
    return { refund_id: await insert('af_refunds', { shipment_id: s.id, amount: money(b.amount), currency: s.currency, reason: b.reason, status: 'requested' }, t) };
  }
  const r = await one('SELECT * FROM af_refunds WHERE id = :i AND shipment_id = :s', { i: b.refund_id, s: s.id }, t);
  if (!r) throw new ApiError(404, 'Refund not found.');
  const to = { approve: ['requested', 'approved'], reject: ['requested', 'rejected'], paid: ['approved', 'paid'] }[b.action];
  if (!to || r.status !== to[0]) throw conflict(`Refund is ${r.status}.`);
  if (b.action === 'paid' && b.method !== 'wallet') need(b, ['reference']);
  let reference = b.reference;
  if (b.action === 'paid' && b.method === 'wallet') reference = await walletCredit(t, 'customer', s.customer_id, r.amount, r.currency, `AFR-${r.id}`, s, actor);
  await update('af_refunds', r.id, { status: to[1], reference }, t);
  await audit(t, s, actor, 'refund_' + to[1], r.status, to[1], b.reason || b.reference);
  notify(toCustomer(s, `Refund ${to[1]}`, `${r.amount} ${r.currency} for ${s.number}.`));
});

/** Credits a wallet inside the caller's transaction; currencies must match (no silent conversion). */
async function walletCredit(t, ownerType, ownerId, amount, currency, reference, s, actor) {
  const W = require('./Wallets');
  const wallet = await W.get(ownerType, ownerId, t);
  if (String(wallet.currency || 'XAF').toUpperCase() !== String(currency).toUpperCase()) throw conflict(`The wallet is in ${wallet.currency}, not ${currency}. Pay outside the wallet and record the reference.`);
  await W.move(ownerType, ownerId, 'credit', amount, { transaction: t, bookingId: s.booking_id, source: 'air_freight', reference, actor: { id: actor.userId, name: actor.name, role: actor.role }, note: `Air freight ${s.number}` });
  return reference;
}

/* ---------------- time-outs ---------------- */
async function sweep() {
  const now = new Date(); const done = { expired: 0, reassigned: 0 };
  const stale = await q("SELECT s.id FROM af_shipments s JOIN af_quotes c ON c.shipment_id = s.id AND c.side = 'customer' AND c.status = 'offered' WHERE s.status = 'QUOTED' AND c.valid_until < :n", { n: now });
  for (const x of stale) await act(x.id, SYSTEM, {}, async (t, s, notify) => { if (s.status !== 'QUOTED') return; await run("UPDATE af_quotes SET status = 'expired' WHERE shipment_id = :s AND status = 'offered'", { s: s.id }, t); await move(t, s, 'EXPIRED', SYSTEM, { note: 'Quote validity elapsed' }); notify(toCustomer(s, 'Quotation expired', `${s.number}: ask us for a new quotation.`)); done.expired++; });
  for (const x of await q("SELECT id FROM af_shipments WHERE status = 'CUSTOMER_ACCEPTED' AND confirm_due_at < :n", { n: now })) await act(x.id, SYSTEM, {}, async (t, s) => { if (s.status !== 'CUSTOMER_ACCEPTED') return; await reassign(t, s, await liveQuote(t, s), SYSTEM, 'Provider did not confirm in time'); done.reassigned++; });
  for (const x of await q("SELECT id FROM af_shipments WHERE status = 'AWAITING_PAYMENT' AND payment_due_at < :n", { n: now })) await act(x.id, SYSTEM, {}, async (t, s, notify) => { if (s.status !== 'AWAITING_PAYMENT' || await confirmIfPaid(t, s, notify)) return; if (await unpaid(t, s) < money((await liveQuote(t, s)).total)) return; await move(t, s, 'EXPIRED', SYSTEM, { note: 'Payment window elapsed' }); done.expired++; });
  // overdue milestones: each raises one non-blocking exception (and reminds the party), never twice
  const overdue = async (rows, category, description, tell) => { for (const x of rows) await act(x.id, SYSTEM, {}, async (t, s, notify) => { if (await one('SELECT id FROM af_exceptions WHERE shipment_id = :s AND category = :c', { s: s.id, c: category }, t)) return; await require('./AirFreightOps').raise(t, s, SYSTEM, { category, severity: 'low', description }); notify(tell(s)); done.reminders = (done.reminders || 0) + 1; }); };
  const ago = (h) => new Date(Date.now() - h * 3600e3);
  const sla = (await K.currentRules()).data.sla_hours;
  await run("UPDATE af_documents SET status = 'expired' WHERE status = 'verified' AND expires_on IS NOT NULL AND expires_on < :d", { d: now.toISOString().slice(0, 10) });
  await overdue(await q("SELECT s.id FROM af_shipments s JOIN af_flight_legs l ON l.shipment_id = s.id WHERE s.status = 'IN_TRANSIT' AND l.active = :y AND l.actual_arr IS NULL AND l.sched_arr < :n", { y: true, n: ago(sla.arrival_overdue ?? 6) }), 'arrival_overdue', 'No arrival has been recorded after the scheduled time.', (s) => toPartner(s, 'Arrival update overdue', s.number));
  await overdue(await q("SELECT id FROM af_shipments WHERE status = 'AWAITING_COLLECTION' AND released_at < :n", { n: ago(sla.collection_overdue ?? 48) }), 'collection_overdue', 'Released cargo has not been collected: storage charges may apply.', (s) => toCustomer(s, 'Please collect your cargo', `${s.number} is waiting; storage charges may apply.`));
  await overdue(await q("SELECT id FROM af_shipments WHERE status = 'INFO_REQUIRED' AND info_due_at < :n", { n: now }), 'information_overdue', 'The customer has not sent the requested information.', (s) => toCustomer(s, 'Information still needed', s.info_reason || s.number));
  await run("UPDATE af_invites SET status = 'no_response' WHERE status = 'invited' AND respond_by < :n", { n: now });
  return done;
}

module.exports = { walletCredit, ineligible, weights, createBooking, submit, review, specialistReview, invite, respond, providerQuote, approveQuote, decideQuote, confirmAssignment, syncPayment, onInvoice, changeRequest, approveCredit, authoriseCollector, confirmIfPaid, raiseInvoice, unpaid, liveQuote, cancel, refund, sweep, list };
