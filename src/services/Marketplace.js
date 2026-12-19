'use strict';
const php = require('../utils/compat');
const k = require('../utils/serviceKit');
const models = require('../models');
const Workflow = require('./Workflow');

/**
 * Load marketplace: customer posts a load -> active transporters bid -> award one bid.
 * Awarding runs in one transaction: bid accepted, rivals rejected, load closed, and the load becomes a real
 * Booking (price = winning bid) approved into a Shipment, which then follows the normal dispatch flow.
 */
class Marketplace {
  static fail(msg) { return k.fail(msg); }
  static num(v, label) { (php.isNumeric(v) && Number(v) > 0) || Marketplace.fail(`${label} must be greater than 0.`); return Number(v); }

  static async postLoad(customer, d, u = null, outer = null) {
    return k.transaction(async (t) => {
      const c = await k.findOrFail(models.Customer, customer.id, k.lock(t));
      ['Suspended', 'Restricted', 'Inactive', 'Closed'].includes(c.status) && Marketplace.fail(`Customer ${c.name} is ${c.status}; loads cannot be posted.`);
      c.status === 'Active' || Marketplace.fail('Suspended customers cannot post loads.');
      const origin = php.trim(k.str(k.nn(d.origin, ''))); const destination = php.trim(k.str(k.nn(d.destination, '')));
      (origin && destination) || Marketplace.fail('Origin and destination are required.');
      origin.toLowerCase() !== destination.toLowerCase() || Marketplace.fail('Origin and destination must differ.');
      const cargo = php.trim(k.str(k.nn(d.cargo, ''))); cargo || Marketplace.fail('Cargo description is required.');
      const closes = d.closes_at ? new Date(d.closes_at) : null;
      (!closes || (!isNaN(closes) && closes > new Date())) || Marketplace.fail('Closing time must be in the future.');
      const extra = {};
      for (const f of ['volume_m3', 'rate_min', 'rate_max', 'insurance_premium', 'other_deductions']) if (d[f] !== undefined && d[f] !== null && d[f] !== '') { const n = Number(d[f]); (Number.isFinite(n) && n >= 0) || Marketplace.fail(`${f.replace(/_/g, ' ')} must be a positive number.`); extra[f] = n; }
      for (const f of ['cargo_type', 'packaging', 'vehicle_type', 'special_instructions']) if (d[f]) extra[f] = php.trim(k.str(d[f]));
      for (const f of ['pickup_date', 'delivery_date']) if (d[f]) { isNaN(new Date(d[f])) && Marketplace.fail(`${f.replace(/_/g, ' ')} is not a valid date.`); extra[f] = d[f]; }
      (extra.rate_min === undefined || extra.rate_max === undefined || extra.rate_min <= extra.rate_max) || Marketplace.fail('The minimum rate cannot exceed the maximum rate.');
      (!extra.pickup_date || !extra.delivery_date || new Date(extra.delivery_date) >= new Date(extra.pickup_date)) || Marketplace.fail('Delivery date cannot be before the pickup date.');
      const l = await models.MarketplaceLoad.create({
        number: 'LD-' + (40230 + await k.maxId(models.MarketplaceLoad, t) + 1), customer_id: c.id, cargo, origin, destination,
        weight_t: Marketplace.num(d.weight_t, 'Weight'), budget: Marketplace.num(d.budget, 'Budget'), closes_at: closes, status: 'Open', ...extra,
      }, { transaction: t });
      await Workflow.audit('load posted', 'marketplace_loads', l.id, t);
      return l;
    }, outer);
  }

  static async placeBid(load, transporter, d, outer = null) {
    return k.transaction(async (t) => {
      const l = await k.findOrFail(models.MarketplaceLoad, load.id, k.lock(t));
      ['Open', 'Open for Bidding'].includes(l.status) || Marketplace.fail(`Load ${l.number} is ${l.status} and no longer accepts bids.`);
      (!l.closes_at || new Date(l.closes_at) > new Date()) || Marketplace.fail(`Bidding on ${l.number} has closed.`);
      const tr = await k.findOrFail(models.Transporter, transporter.id, { transaction: t });
      tr.status === 'Active' || Marketplace.fail(`Transporter ${tr.name} is not active and cannot bid.`);
      const amount = Marketplace.num(d.amount, 'Bid amount');
      const eta = k.nn(d.eta_days, null);
      (eta === null || (php.isNumeric(eta) && Number(eta) >= 1)) || Marketplace.fail('ETA must be at least 1 day.');
      const vd = k.nn(d.validity_days, null);
      (vd === null || (php.isNumeric(vd) && Number.isInteger(Number(vd)) && Number(vd) >= 1 && Number(vd) <= 90)) || Marketplace.fail('Quote validity must be 1 to 90 days.');
      const validUntil = vd === null ? null : new Date(Date.now() + Number(vd) * 86400000);
      const prior = await models.MarketplaceBid.findOne({ where: { load_id: l.id, transporter_id: tr.id }, ...k.lock(t) });
      if (prior) {
        ['Submitted', 'Negotiating'].includes(prior.status) || Marketplace.fail('Your earlier bid has already been decided and cannot be revised.');
        await prior.update({ amount, eta_days: eta, note: k.nn(d.note, null), ...(validUntil ? { valid_until: validUntil } : {}), ...(prior.status === 'Negotiating' ? { counter_amount: null, status: 'Submitted' } : {}) }, { transaction: t });
        return prior;
      }
      return models.MarketplaceBid.create({
        number: 'BID-' + (70300 + await k.maxId(models.MarketplaceBid, t) + 1), load_id: l.id, transporter_id: tr.id,
        amount, eta_days: eta, note: k.nn(d.note, null), status: 'Submitted', valid_until: validUntil,
      }, { transaction: t });
    }, outer);
  }

  /** Best-effort push to the transporter when Admin decides a bid. */
  static pushBid(b, status) { if (b && b.transporter_id) require('./PartnerAppAdmin').pushEvent(b.transporter_id, { type: 'bid', entity: 'bid', id: b.id, status }, `Bid ${status}`, `Your bid ${b.number || ''} was ${status}.`).catch(() => {}); }

  static async award(load, bid, u = null, outer = null) {
    const res = await Marketplace.awardTx(load, bid, u, outer);
    Marketplace.pushBid(res.bid, 'accepted');
    models.MarketplaceBid.findAll({ where: { load_id: res.load.id, status: 'Rejected' } }).then((rs) => rs.forEach((x) => Marketplace.pushBid(x, 'rejected'))).catch(() => {});
    return res;
  }

  static async awardTx(load, bid, u = null, outer = null) {
    return k.transaction(async (t) => {
      const l = await k.findOrFail(models.MarketplaceLoad, load.id, k.lock(t));
      ['Open', 'Open for Bidding'].includes(l.status) || Marketplace.fail(`Load ${l.number} is ${l.status} and cannot be awarded.`);
      const b = await k.findOrFail(models.MarketplaceBid, bid.id, k.lock(t));
      k.sameId(b.load_id, l.id) || Marketplace.fail('That bid does not belong to this load.');
      ['Submitted', 'Negotiating'].includes(b.status) || Marketplace.fail(`Bid ${b.number} is ${b.status} and cannot be awarded.`);
      (!b.valid_until || new Date(b.valid_until) > new Date()) || Marketplace.fail(`Bid ${b.number} expired on ${new Date(b.valid_until).toISOString().slice(0, 10)} and cannot be awarded.`);
      const price = b.status === 'Negotiating' && b.counter_amount ? Number(b.counter_amount) : Number(b.amount);
      const customer = await k.findOrFail(models.Customer, l.customer_id, { transaction: t });
      const pickup = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const booking = await Workflow.createBooking(customer, {
        service: 'Road Freight', origin: l.origin, destination: l.destination, pickup_date: pickup, amount: price,
        cargo_description: `${l.cargo} (marketplace ${l.number})`, weight_kg: Number(l.weight_t) * 1000,
      }, u, t);
      const shipment = await Workflow.approveBooking(booking, u, 'Approved', t);
      await b.update({ status: 'Accepted', amount: price, counter_amount: null }, { transaction: t });
      await models.MarketplaceBid.update({ status: 'Rejected' }, { where: { load_id: l.id, id: { [models.Op.ne]: b.id }, status: ['Submitted', 'Negotiating'] }, transaction: t });
      await l.update({ status: 'Awarded', awarded_bid_id: b.id, booking_id: booking.id, shipment_id: shipment.id }, { transaction: t });
      await require('./MarketplaceHub').recordLegacyAward(l, b, price, booking, shipment, u, t);
      await Workflow.audit('load awarded', 'marketplace_loads', l.id, t);
      return { load: l, bid: b, booking, shipment };
    }, outer);
  }


  /** The customer side counters a bid; the transporter then revises (placeBid) or the counter is accepted via award. */
  static async counter(bid, amount, outer = null) {
    return k.transaction(async (t) => {
      const b = await k.findOrFail(models.MarketplaceBid, bid.id, k.lock(t));
      ['Submitted', 'Negotiating'].includes(b.status) || Marketplace.fail(`Bid ${b.number} is ${b.status} and cannot be negotiated.`);
      const l = await k.findOrFail(models.MarketplaceLoad, b.load_id, k.lock(t));
      ['Open', 'Open for Bidding'].includes(l.status) || Marketplace.fail(`Load ${l.number} is ${l.status}.`);
      const amt = Marketplace.num(amount, 'Counteroffer');
      amt < Number(b.amount) || Marketplace.fail('A counteroffer must be lower than the current bid.');
      (b.rounds || 0) < 5 || Marketplace.fail('The maximum of 5 negotiation rounds has been reached.');
      await b.update({ status: 'Negotiating', counter_amount: amt, rounds: (b.rounds || 0) + 1 }, { transaction: t });
      return b;
    }, outer);
  }

  static async rejectBid(bid, outer = null) {
    return k.transaction(async (t) => {
      const b = await k.findOrFail(models.MarketplaceBid, bid.id, k.lock(t));
      ['Submitted', 'Negotiating'].includes(b.status) || Marketplace.fail(`Bid ${b.number} is ${b.status}.`);
      await b.update({ status: 'Rejected' }, { transaction: t });
      Marketplace.pushBid(b, 'rejected');
      return b;
    }, outer);
  }

  static async cancel(load, outer = null) {
    return k.transaction(async (t) => {
      const l = await k.findOrFail(models.MarketplaceLoad, load.id, k.lock(t));
      ['Open', 'Open for Bidding'].includes(l.status) || Marketplace.fail(`Load ${l.number} is ${l.status} and cannot be cancelled.`);
      await models.MarketplaceBid.update({ status: 'Rejected' }, { where: { load_id: l.id, status: ['Submitted', 'Negotiating'] }, transaction: t });
      await l.update({ status: 'Cancelled' }, { transaction: t });
      return l;
    }, outer);
  }

  // ───────────── dataset adapter (Available Loads / Bids / Awards screens)
  // loads cols: [Load ID, Customer, Cargo, Route, Weight, Budget, Bids, Closes, Status]
  // bids cols:  [Transporter, Bid ID, Load, Bid, ETA, Rating, Submitted, Status]
  // awards cols:[Load, Awarded To, Route, Awarded Price, Savings, Awarded By, Date, Status]
  /** The load the Compare Bids screen focuses on: the open load with the most bids (newest on ties). */
  static async focusLoad() {
    const loads = await models.MarketplaceLoad.findAll({ where: { status: ['Open', 'Open for Bidding'] }, include: [{ association: 'bids', required: true }], order: [['id', 'DESC']] });
    return loads.sort((a, b) => b.bids.length - a.bids.length)[0] || null;
  }

  static async compareBlocks() {
    const l = await Marketplace.focusLoad();
    if (!l) return null;
    const bids = (await models.MarketplaceBid.findAll({ where: { load_id: l.id }, include: [{ association: 'transporter', paranoid: false }] })).sort((a, b) => Number(a.amount) - Number(b.amount));
    const amounts = bids.map((b) => Number(b.amount));
    const fmt = (v) => php.number_format(v);
    return { load: l, bids, amounts, fmt, avg: amounts.reduce((a, x) => a + x, 0) / amounts.length };
  }

  static handles(ds) { return ['loads', 'bids', 'awards', 'negotiations', 'ranked_bids'].includes(ds); }
  static readonly(ds) { return { loads: [0, 6, 8], bids: [1, 5, 6], awards: [0, 1, 2, 3, 4, 5, 6, 7], negotiations: [0, 1, 2, 4, 5], ranked_bids: [0, 1, 2, 3, 4, 5, 6, 7] }[ds]; }

  static async options(ds) {
    if (ds === 'loads') return { 1: (await models.Customer.findAll({ where: { status: 'Active' }, attributes: ['name'], order: [['name', 'ASC']] })).map((c) => c.name) };
    if (ds === 'bids') {
      return {
        0: (await models.Transporter.findAll({ where: { status: 'Active' }, attributes: ['name'], order: [['name', 'ASC']] })).map((c) => c.name),
        2: (await models.MarketplaceLoad.findAll({ where: { status: ['Open', 'Open for Bidding'] }, attributes: ['number'], order: [['id', 'DESC']], limit: 500 })).map((l) => l.number),
        7: ['Submitted', 'Accepted', 'Rejected'],
      };
    }
    if (ds === 'negotiations') return { 6: ['Negotiating', 'Accepted', 'Rejected'] };
    return {};
  }

  static async table(ds) {
    const rows = []; const ids = [];
    const d = (v) => (v ? k.fmtMdY(v) : '');
    if (ds === 'loads') {
      for (const l of await models.MarketplaceLoad.findAll({ include: [{ association: 'customer', paranoid: false }, { association: 'bids' }], order: [['id', 'DESC']] })) {
        rows.push([l.number, l.customer ? l.customer.name : '', l.cargo, `${l.origin} → ${l.destination}`, Number(l.weight_t), Number(l.budget), l.bids.length, d(l.closes_at), l.status]);
        ids.push(l.id);
      }
    } else if (ds === 'bids') {
      for (const b of await models.MarketplaceBid.findAll({ include: [{ association: 'transporter', paranoid: false }, { association: 'load' }], order: [['id', 'DESC']] })) {
        rows.push([b.transporter.name, b.number, b.load.number, Number(b.amount), b.eta_days ? `${b.eta_days} day${b.eta_days > 1 ? 's' : ''}` : '', Number(b.transporter.rating || 0), d(b.created_at), b.status]);
        ids.push(b.id);
      }
    } else if (ds === 'ranked_bids') {
      const c = await Marketplace.compareBlocks();
      for (const b of c ? c.bids : []) {
        rows.push([b.transporter.name, b.number, c.load.number, Number(b.amount), b.eta_days ? `${b.eta_days} day${b.eta_days > 1 ? 's' : ''}` : '', Number(b.transporter.rating || 0), d(b.created_at), b.status]);
        ids.push(b.id);
      }
    } else if (ds === 'negotiations') {
      for (const b of await models.MarketplaceBid.findAll({ where: { rounds: { [models.Op.gt]: 0 } }, include: [{ association: 'transporter', paranoid: false }, { association: 'load' }], order: [['updated_at', 'DESC']] })) {
        rows.push([b.load.number, b.transporter.name, Number(b.amount), b.counter_amount ? Number(b.counter_amount) : 0, b.rounds, d(b.updated_at), b.status]);
        ids.push(b.id);
      }
    } else {
      const loads = await models.MarketplaceLoad.findAll({ where: { status: 'Awarded' }, include: [{ association: 'customer', paranoid: false }], order: [['id', 'DESC']] });
      const bids = Object.fromEntries((await models.MarketplaceBid.findAll({ where: { id: loads.map((l) => l.awarded_bid_id) }, include: [{ association: 'transporter', paranoid: false }] })).map((b) => [b.id, b]));
      const ships = Object.fromEntries((await models.Shipment.findAll({ where: { id: loads.map((l) => l.shipment_id).filter(Boolean) }, attributes: ['id', 'status'] })).map((x) => [x.id, x]));
      for (const l of loads) {
        const b = bids[l.awarded_bid_id]; const sh = ships[l.shipment_id];
        const save = Number(l.budget) > 0 ? `${(((Number(l.budget) - Number(b.amount)) / Number(l.budget)) * 100).toFixed(1)}%` : '';
        rows.push([l.number, b.transporter.name, `${l.origin} → ${l.destination}`, Number(b.amount), save, l.customer ? l.customer.name : '', d(l.updated_at), sh ? sh.status : 'Awarded']);
        ids.push(l.id);
      }
    }
    return { rows, ids };
  }

  static async save(ds, id, f, outer = null) {
    const s = (i) => php.trim(k.str(k.nn(f[i], '')));
    if (ds === 'negotiations') {
      id || Marketplace.fail('Negotiations start from a bid: counter an existing bid on the Bids screen.');
      const b = await k.findOrFail(models.MarketplaceBid, id); const st = s(6);
      if (st === 'Accepted') return (await Marketplace.award({ id: b.load_id }, b, null, outer)).bid;
      if (st === 'Rejected') return Marketplace.rejectBid(b, outer);
      return Marketplace.counter(b, s(3), outer);
    }
    if (ds === 'awards' || ds === 'ranked_bids') Marketplace.fail('Awards are created by awarding a bid; they cannot be edited here.');
    if (ds === 'loads') {
      id && Marketplace.fail('A published load cannot be edited. Cancel it and post a new one.');
      const route = s(3).split(/\s*(?:→|->|\bto\b)\s*/i);
      route.length === 2 || Marketplace.fail('Route must look like "Douala → Yaoundé".');
      const c = (await models.Customer.findOne({ where: { name: s(1) } })) || Marketplace.fail('Please choose an existing customer.');
      return Marketplace.postLoad(c, { cargo: s(2), origin: route[0], destination: route[1], weight_t: s(4), budget: s(5), closes_at: s(7) || null }, null, outer);
    }
    const eta = parseInt(s(4), 10);
    const tr = (await models.Transporter.findOne({ where: { name: s(0) } })) || Marketplace.fail('Please choose an existing transporter.');
    if (!id) {
      const l = (await models.MarketplaceLoad.findOne({ where: { number: s(2) } })) || Marketplace.fail('Please choose an open load.');
      return Marketplace.placeBid(l, tr, { amount: s(3), eta_days: Number.isNaN(eta) ? null : eta }, outer);
    }
    const b = await k.findOrFail(models.MarketplaceBid, id);
    const status = s(7);
    if (status === 'Accepted' && b.status !== 'Accepted') return (await Marketplace.award({ id: b.load_id }, b, null, outer)).bid;
    if (status === 'Rejected' && b.status !== 'Rejected') return Marketplace.rejectBid(b, outer);
    if (status !== b.status) Marketplace.fail(`A ${b.status} bid cannot be set to ${status}.`);
    return Marketplace.placeBid({ id: b.load_id }, tr, { amount: s(3), eta_days: Number.isNaN(eta) ? null : eta }, outer);
  }

  static async delete(ds, id) {
    if (ds === 'loads') return Marketplace.cancel({ id });
    if (ds === 'negotiations') return Marketplace.rejectBid({ id });
    if (ds === 'bids') return Marketplace.rejectBid({ id });
    return Marketplace.fail('Awarded loads are part of the audit trail and cannot be deleted.');
  }
}
module.exports = Marketplace;
