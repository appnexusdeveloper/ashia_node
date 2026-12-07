'use strict';
const { Op } = require('sequelize');
const models = require('../models');
const { Customer, InventoryItem, StockMovement, Warehouse } = models;
const k = require('../utils/serviceKit');
const php = require('../utils/compat');
const Domain = require('./Domain');

const { fail } = k;
const mbLen = (s) => Array.from(s).length;
const tx = (t, o = {}) => ({ ...o, transaction: t });
const sumQty = async (where, t) => Number(await StockMovement.sum('quantity', tx(t, { where }))) || 0;

/**
 * Warehouses, inventory and stock movements.
 * Stock is never typed in: on-hand = completed receipts - completed dispatches,
 * reserved = open outbound orders. Completed movements are final.
 *
 * Column order (matches the list screens):
 *  warehouses: [Warehouse, City, Capacity, Utilisation, Manager, Type, Status]
 *  inventory : [SKU, Item, Owner, Warehouse, Location, On hand, Reserved, Status]
 *  inbound   : [Receipt, Supplier, SKU, Warehouse, Items, Expected, Dock, Status]
 *  outbound  : [Dispatch Note, Customer, SKU, Warehouse, Items, Ship Date, Carrier, Status]
 */
class Stock {
  static get MODELS() { return { warehouses: Warehouse, inventory: InventoryItem, inbound: StockMovement, outbound: StockMovement }; }

  static handles(ds) {
    return Object.prototype.hasOwnProperty.call(Stock.MODELS, ds);
  }

  static readonly(ds) {
    return ({ warehouses: [3], inventory: [5, 6, 7], inbound: [0, 3], outbound: [0, 3] })[ds] || [];
  }

  static async options(ds) {
    const skus = async () => (await InventoryItem.findAll({ order: [['sku', 'ASC']], attributes: ['sku'] })).map((i) => i.sku);
    const activeCustomers = async () => (await Customer.findAll({ where: { status: 'Active' }, order: [['name', 'ASC']], attributes: ['name'] })).map((c) => c.name);
    switch (ds) {
      case 'warehouses': return { 5: Stock.WH_TYPES, 6: Stock.WH_STATUS };
      case 'inventory': return {
        2: await activeCustomers(),
        3: (await Warehouse.findAll({ where: { status: 'Operational' }, order: [['name', 'ASC']], attributes: ['name'] })).map((w) => w.name),
      };
      case 'inbound': return { 2: await skus(), 7: Stock.IN_STATUS };
      case 'outbound': return { 1: await activeCustomers(), 2: await skus(), 7: Stock.OUT_STATUS };
      default: return {};
    }
  }

  // ───────────── read

  static async table(ds) {
    const rows = [];
    const ids = [];
    const d = (v) => k.fmtMdY(v);
    switch (ds) {
      case 'warehouses':
        for (const w of await Domain.rows(Warehouse, { order: [['id', 'DESC']] })) {
          const units = await Stock.unitsIn(w);
          rows.push([w.name, w.city, w.capacity, w.capacity > 0 ? Math.min(100, Math.trunc(php.round(units / w.capacity * 100))) : 0, w.manager, w.type, w.status]);
          ids.push(w.id);
        }
        break;
      case 'inventory':
        for (const i of await Domain.rows(InventoryItem, { order: [['id', 'DESC']], include: [{ association: 'customer', paranoid: false }, { association: 'warehouse', paranoid: false }] })) {
          const on = await i.onHand();
          const res = await i.reserved();
          rows.push([i.sku, i.name, i.customer.name, i.warehouse.name, i.location, on, res,
            on <= 0 ? 'Out of Stock' : (on - res <= 0 || (Number(i.reorder_level) > 0 && on <= Number(i.reorder_level)) ? 'Low Stock' : 'In Storage'), Number(i.reorder_level) || 0, Number(i.unit_cost) || 0]);
          ids.push(i.id);
        }
        break;
      case 'inbound':
      case 'outbound': {
        const type = ds === 'inbound' ? 'in' : 'out';
        const inc = [{ association: 'item', paranoid: false, include: [{ association: 'warehouse', paranoid: false }, { association: 'customer', paranoid: false }] }];
        for (const m of await Domain.rows(StockMovement, { where: { type }, order: [['id', 'DESC']], include: inc })) {
          rows.push([m.number, type === 'in' ? m.party : m.item.customer.name, m.item.sku, m.item.warehouse.name, m.quantity,
            d(m.planned_on), type === 'in' ? m.dock : m.party, m.status]);
          ids.push(m.id);
        }
        break;
      }
    }
    return { rows, ids };
  }

  // ───────────── write

  static save(ds, id, f, outer = null) {
    return k.transaction(async (t) => {
      switch (ds) {
        case 'warehouses': return Stock.saveWarehouse(id, f, t);
        case 'inventory': return Stock.saveItem(id, f, t);
        case 'inbound':
        case 'outbound': return Stock.saveMovement(ds === 'inbound' ? 'in' : 'out', id, f, t);
      }
      throw new Error(`Unhandled match case ${ds}`);
    }, outer);
  }

  static async delete(ds, id, outer = null) {
    await k.transaction(async (t) => {
      const m = await k.findOrFail(Stock.MODELS[ds], id, tx(t));
      let blocked;
      switch (ds) {
        case 'warehouses': blocked = (await InventoryItem.count(tx(t, { where: { warehouse_id: m.id } }))) > 0 ? 'This warehouse still has inventory items.' : null; break;
        case 'inventory': blocked = (await StockMovement.count(tx(t, { where: { inventory_item_id: m.id } }))) > 0 ? 'This item has stock movements and cannot be deleted.' : null; break;
        default: blocked = m.status === 'Completed' ? 'A completed movement is final and cannot be deleted.' : null;
      }
      blocked && fail(blocked);
      await m.destroy(tx(t));
    }, outer);
  }

  // ───────────── helpers

  static async unitsIn(w, t = null) {
    const items = await InventoryItem.findAll(tx(t, { where: { warehouse_id: w.id } }));
    let sum = 0;
    for (const i of items) sum += Math.max(0, await i.onHand(tx(t)));
    return Math.trunc(sum);
  }

  static str(f, i, label, req = true, max = 80) {
    const v = php.trim(k.str(k.nn(f[i], '')));
    if (req && v === '') fail(`${label} is required.`);
    if (mbLen(v) > max) fail(`${label} is too long.`);
    return v === '' ? null : v;
  }

  static oneOf(f, i, label, allowed) {
    const v = Stock.str(f, i, label);
    allowed.includes(v) || fail(`${label} must be one of: ${allowed.join(', ')}.`);
    return v;
  }

  static int(f, i, label, min) {
    const v = k.nn(f[i], '');
    const n = php.isNumeric(v) ? Number(String(v).trim()) : NaN;
    (php.isNumeric(v) && Math.trunc(n) === n && n >= min && n < 1e9) || fail(`${label} must be a whole number` + (min > 0 ? ' greater than zero.' : '.'));
    return Math.trunc(n);
  }

  static async saveWarehouse(id, f, t) {
    const m = id ? await k.findOrFail(Warehouse, id, tx(t)) : Warehouse.build();
    const name = Stock.str(f, 0, 'Warehouse name', true, 120);
    (await Warehouse.count(tx(t, { paranoid: false, where: { name, id: { [Op.ne]: m.id ?? 0 } } }))) > 0 && fail('A warehouse with this name already exists.');
    m.set({
      name, city: Stock.str(f, 1, 'City', false), capacity: Stock.int(f, 2, 'Capacity', 0),
      manager: Stock.str(f, 4, 'Manager', false, 120), type: Stock.oneOf(f, 5, 'Type', Stock.WH_TYPES),
      status: Stock.oneOf(f, 6, 'Status', Stock.WH_STATUS),
    });
    await m.save(tx(t));
    return m;
  }

  /** Optional non-negative number (blank = 0). */
  static opt(f, i, label) {
    const v = String(f[i] ?? '').trim();
    if (v === '') return 0;
    (php.isNumeric(v) && Number(v) >= 0 && Number(v) < 1e10) || fail(`${label} must be zero or more.`);
    return Number(v);
  }

  static async saveItem(id, f, t) {
    const m = id ? await k.findOrFail(InventoryItem, id, tx(t)) : InventoryItem.build();
    const sku = Stock.str(f, 0, 'SKU', true, 30).toUpperCase();
    (await InventoryItem.count(tx(t, { paranoid: false, where: { sku, id: { [Op.ne]: m.id ?? 0 } } }))) > 0 && fail('This SKU already exists.');
    const owner = (await Customer.findOne(tx(t, { where: { name: Stock.str(f, 2, 'Owner') } }))) || fail('Please choose an existing customer as owner.');
    const wh = (await Warehouse.findOne(tx(t, { where: { name: Stock.str(f, 3, 'Warehouse') } }))) || fail('Please choose an existing warehouse.');
    if (id && (!k.sameId(owner.id, m.customer_id) || !k.sameId(wh.id, m.warehouse_id)) && (await StockMovement.count(tx(t, { where: { inventory_item_id: m.id } }))) > 0) {
      fail('Owner and warehouse cannot change once the item has stock movements.');
    }
    m.set({
      sku, name: Stock.str(f, 1, 'Item', true, 120), customer_id: owner.id, warehouse_id: wh.id,
      location: Stock.str(f, 4, 'Location', false, 30),
      reorder_level: Stock.opt(f, 8, 'Reorder level'), unit_cost: Stock.opt(f, 9, 'Unit cost'),
    });
    await m.save(tx(t));
    return m;
  }

  static async saveMovement(type, id, f, t) {
    const m = id ? await k.findOrFail(StockMovement, id, tx(t)) : StockMovement.build();
    m.status === 'Completed' && fail('A completed movement is final and cannot be changed.');
    const inn = type === 'in';
    // lockForUpdate(); customer / warehouse are loaded separately (FOR UPDATE cannot span the nullable side of an outer join)
    const item = (await InventoryItem.findOne(k.lock(t, { where: { sku: String(Stock.str(f, 2, 'SKU') ?? '').toUpperCase() } }))) || fail('Please choose an existing SKU.');
    const customer = await item.getCustomer(tx(t, { paranoid: false }));
    const warehouse = await item.getWarehouse(tx(t, { paranoid: false }));
    id && !k.sameId(m.inventory_item_id, item.id) && fail('The SKU of a movement cannot be changed.');
    const qty = Stock.int(f, 4, 'Items', 1);
    const status = Stock.oneOf(f, 7, 'Status', inn ? Stock.IN_STATUS : Stock.OUT_STATUS);
    let date;
    try {
      const raw = k.str(k.nn(f[5], ''));
      date = raw === '' ? k.todayYmd() : k.parseDay(raw);   // Carbon::parse('') is "now"
    } catch (e) {
      fail('Date is not valid.');
    }
    warehouse.status === 'Operational' || fail(`Warehouse ${warehouse.name} is under maintenance.`);

    if (!inn) {
      customer.name === Stock.str(f, 1, 'Customer') || fail(`SKU ${item.sku} belongs to ${customer.name}, not the customer entered.`);
      if (status !== 'Cancelled') {
        // Units free for this order = on hand - reserved by *other* open orders.
        const others = Math.trunc(await sumQty({ inventory_item_id: item.id, type: 'out', status: { [Op.in]: ['Pending', 'Scheduled', 'Loading'] }, id: { [Op.ne]: m.id ?? 0 } }, t));
        const free = (await item.onHand(tx(t))) - others;
        qty > free && fail(`Only ${free} units of ${item.sku} are available (on hand ` + (await item.onHand(tx(t))) + `, reserved ${others}).`);
      }
    }
    m.set({
      number: m.number || ((inn ? 'GRN-' : 'DN-') + ((inn ? 20600 : 40700) + php.intval(await StockMovement.max('id', tx(t))) + 1)),
      type, inventory_item_id: item.id, quantity: qty, planned_on: date, status,
      party: Stock.str(f, inn ? 1 : 6, inn ? 'Supplier' : 'Carrier', false, 120),
      dock: inn ? Stock.str(f, 6, 'Dock', false, 30) : null,
    });
    await m.save(tx(t));
    return m;
  }
}

Stock.WH_TYPES = ['Ambient', 'Cold Chain', 'Bonded'];
Stock.WH_STATUS = ['Operational', 'Maintenance'];
Stock.IN_STATUS = ['Scheduled', 'In Progress', 'Delayed', 'Completed'];
Stock.OUT_STATUS = ['Pending', 'Scheduled', 'Loading', 'Completed', 'Cancelled'];

module.exports = Stock;
