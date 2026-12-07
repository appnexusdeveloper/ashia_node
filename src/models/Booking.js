'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');
const ResolvesBranch = require('./Concerns/ResolvesBranch');

/** Casts: pickup_date date (YYYY-MM-DD), amount float, weight_kg float, approved_at datetime. */
class Booking extends Base {
  /** morphMany(StatusHistory, 'subject')->orderBy('id') */
  history(options = {}) { return this.sequelize.models.StatusHistory.findAll({ ...options, where: { subject_type: this.getMorphClass(), subject_id: this.id }, order: [['id', 'ASC']] }); }
}

module.exports = (sequelize) => {
  Booking.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    customer_id: { type: D.BIGINT },
    service: { type: D.STRING(40) },
    origin: { type: D.STRING(80) },
    destination: { type: D.STRING(80) },
    pickup_date: { type: D.DATEONLY },
    amount: { type: D.DECIMAL(12,2), ...Base.floatAttr('amount') },
    load_type: { type: D.STRING(3) },
    handling: { type: D.STRING(24) },
    offer_code: { type: D.STRING(30) },
    status: { type: D.STRING(20) },
    cargo_description: { type: D.STRING(255) },
    weight_kg: { type: D.DECIMAL(10,2), ...Base.floatAttr('weight_kg') },
    pickup_address: { type: D.STRING(255) },
    delivery_address: { type: D.STRING(255) },
    approved_at: { type: D.DATE },
    branch_id: { type: D.BIGINT },
  }, { sequelize, modelName: 'Booking', tableName: 'bookings', paranoid: true });
  ResolvesBranch(Booking);
  return Booking;
};
