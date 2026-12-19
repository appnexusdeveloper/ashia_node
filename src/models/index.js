'use strict';
/**
 * Models entry point (port of app/Models).
 *
 *   const { sequelize, Sequelize, Op, fn, col, literal, db, User, Shipment, ... } = require('../models');
 *
 * Exports: sequelize, Sequelize, DataTypes, Op, fn, col, literal, where, QueryTypes, db (see ./db.js), models (name -> Model map),
 *   and every model by class name:
 *   Eloquent classes: Booking Branch Claim Complaint Customer CustomsDeclaration DatasetRecord Dispatch Driver DriverPayout Entity
 *     Expense FormEntry InventoryItem Invoice Payment Shipment StatusHistory StockMovement Transporter TransporterPayout User Vehicle Warehouse
 *   Table-only models (touched via DB::table in Laravel): Agent Vendor Department Employee Lead Campaign Offer Ticket Commission
 *     DatasetMeta BlockOverride ActionLog PortalSetting PasswordResetToken Session Cache CacheLock Job JobBatch FailedJob
 *
 * Association aliases equal the Eloquent relation method names (include: [{ association: 'customer' }], await row.getCustomer()).
 * Eloquent `->withTrashed()` relations: pass `paranoid: false` ({ association: 'customer', paranoid: false } / getCustomer({ paranoid: false })).
 * morph relations are methods: booking.history(), shipment.history(), statusHistory.subject().
 */
const { sequelize, Sequelize, Op, dialect } = require('../config/database');
const db = require('./db');

const NAMES = [
  'Branch', 'User', 'AppUser', 'Customer', 'Booking', 'Shipment', 'Invoice', 'Payment', 'Transporter', 'Vehicle', 'Driver', 'Dispatch',
  'MarketplaceLoad', 'MarketplaceBid', 'Warehouse', 'InventoryItem', 'StockMovement', 'Expense', 'TransporterPayout', 'DriverPayout', 'DriverRecord', 'PartnerRecord', 'Complaint', 'Claim',
  'CustomsDeclaration', 'StatusHistory', 'DatasetRecord', 'FormEntry',
  'Agent', 'Vendor', 'Department', 'Employee', 'Lead', 'Campaign', 'Offer', 'Ticket', 'Commission',
  'DatasetMeta', 'BlockOverride', 'ActionLog', 'PortalSetting', 'PasswordResetToken', 'Session', 'Cache', 'CacheLock', 'Job', 'JobBatch', 'FailedJob',
];

const models = {};
for (const n of NAMES) models[n] = require('./' + n)(sequelize);
const Entity = require('./Entity').init(sequelize);

const M = models;
const rel = { constraints: false };
const belongs = (a, b, as, fk) => a.belongsTo(b, { ...rel, as, foreignKey: fk });
const many = (a, b, as, fk) => a.hasMany(b, { ...rel, as, foreignKey: fk });
const one = (a, b, as, fk) => a.hasOne(b, { ...rel, as, foreignKey: fk });

// Booking
belongs(M.Booking, M.Customer, 'customer', 'customer_id');
one(M.Booking, M.Shipment, 'shipment', 'booking_id');
belongs(M.Booking, M.Branch, 'branch', 'branch_id');
// Claim / Complaint / Customs
belongs(M.Claim, M.Shipment, 'shipment', 'shipment_id');
belongs(M.Claim, M.Customer, 'customer', 'customer_id');
belongs(M.Complaint, M.Shipment, 'shipment', 'shipment_id');
belongs(M.Complaint, M.Customer, 'customer', 'customer_id');
belongs(M.Complaint, M.User, 'owner', 'owner_id');
belongs(M.CustomsDeclaration, M.Shipment, 'shipment', 'shipment_id');
// Customer
many(M.Customer, M.Booking, 'bookings', 'customer_id');
many(M.Customer, M.Shipment, 'shipments', 'customer_id');
many(M.Customer, M.Invoice, 'invoices', 'customer_id');
// Dispatch
belongs(M.Dispatch, M.Transporter, 'transporter', 'transporter_id');
belongs(M.Dispatch, M.Shipment, 'shipment', 'shipment_id');
belongs(M.Dispatch, M.Vehicle, 'vehicle', 'vehicle_id');
belongs(M.Dispatch, M.Driver, 'driver', 'driver_id');
// Driver / DriverPayout
many(M.Driver, M.Dispatch, 'dispatches', 'driver_id');
belongs(M.DriverPayout, M.Driver, 'driver', 'driver_id');
many(M.DriverPayout, M.Dispatch, 'dispatches', 'driver_payout_id');
// Expense
belongs(M.Expense, M.User, 'submitter', 'user_id');
// InventoryItem / StockMovement / Warehouse
belongs(M.InventoryItem, M.Customer, 'customer', 'customer_id');
belongs(M.InventoryItem, M.Warehouse, 'warehouse', 'warehouse_id');
many(M.InventoryItem, M.StockMovement, 'movements', 'inventory_item_id');
belongs(M.StockMovement, M.InventoryItem, 'item', 'inventory_item_id');
many(M.Warehouse, M.InventoryItem, 'items', 'warehouse_id');
// Invoice / Payment
belongs(M.Invoice, M.Customer, 'customer', 'customer_id');
belongs(M.Invoice, M.Shipment, 'shipment', 'shipment_id');
many(M.Invoice, M.Payment, 'payments', 'invoice_id');
belongs(M.Payment, M.Invoice, 'invoice', 'invoice_id');
belongs(M.Payment, M.Customer, 'customer', 'customer_id');
// Shipment
belongs(M.Shipment, M.Customer, 'customer', 'customer_id');
belongs(M.Shipment, M.Booking, 'booking', 'booking_id');
one(M.Shipment, M.Invoice, 'invoice', 'shipment_id');
one(M.Shipment, M.Dispatch, 'dispatch', 'shipment_id');
one(M.Shipment, M.CustomsDeclaration, 'customs', 'shipment_id');
belongs(M.Shipment, M.Branch, 'branch', 'branch_id');
// StatusHistory (subject = morphTo method)
belongs(M.StatusHistory, M.User, 'user', 'user_id');
// Transporter / TransporterPayout / Vehicle
many(M.Transporter, M.Vehicle, 'vehicles', 'transporter_id');
belongs(M.TransporterPayout, M.Transporter, 'transporter', 'transporter_id');
many(M.TransporterPayout, M.Dispatch, 'dispatches', 'payout_id');
belongs(M.Vehicle, M.Transporter, 'transporter', 'transporter_id');
many(M.Vehicle, M.Dispatch, 'dispatches', 'vehicle_id');
belongs(M.Vehicle, M.Branch, 'branch', 'branch_id');
belongs(M.Driver, M.Branch, 'branch', 'branch_id');
belongs(M.User, M.Branch, 'branch', 'branch_id');
belongs(M.MarketplaceBid, M.MarketplaceLoad, 'load', 'load_id');
many(M.MarketplaceLoad, M.MarketplaceBid, 'bids', 'load_id');
belongs(M.MarketplaceBid, M.Transporter, 'transporter', 'transporter_id');
belongs(M.MarketplaceLoad, M.Customer, 'customer', 'customer_id');
// directory tables
belongs(M.Employee, M.Department, 'department', 'department_id');
many(M.Department, M.Employee, 'employees', 'department_id');
belongs(M.Commission, M.Agent, 'agent', 'agent_id');
many(M.Agent, M.Commission, 'commissions', 'agent_id');

/** A token's `sub` -> its account: mobile-app account first, then portal staff (the two id ranges never overlap). */
const findAccount = async (id) => (await models.AppUser.findByPk(id)) || models.User.findByPk(id);

module.exports = {
  findAccount,
  sequelize, Sequelize, Op, DataTypes: Sequelize.DataTypes, QueryTypes: Sequelize.QueryTypes,
  fn: Sequelize.fn, col: Sequelize.col, literal: Sequelize.literal, where: Sequelize.where,
  dialect, db, models, Entity,
  ...models,
};
