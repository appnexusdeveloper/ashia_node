'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');
const ResolvesBranch = require('./Concerns/ResolvesBranch');

/** Casts: eta date, value float, delivered_at/dispatched_at datetime. */
class Shipment extends Base {
  /** A shipment created from a booking belongs to the booking's branch. */
  async branchSource(options = {}) {
    if (!this.booking_id) return null;
    const b = await this.sequelize.models.Booking.findOne({ ...options, where: { id: this.booking_id }, attributes: ['branch_id'], paranoid: false });
    return b ? b.branch_id : null;
  }

  /** morphMany(StatusHistory, 'subject')->orderBy('id') */
  history(options = {}) { return this.sequelize.models.StatusHistory.findAll({ ...options, where: { subject_type: this.getMorphClass(), subject_id: this.id }, order: [['id', 'ASC']] }); }
}

module.exports = (sequelize) => {
  Shipment.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    booking_id: { type: D.BIGINT },
    customer_id: { type: D.BIGINT },
    service: { type: D.STRING(40) },
    origin: { type: D.STRING(80) },
    destination: { type: D.STRING(80) },
    eta: { type: D.DATEONLY },
    value: { type: D.DECIMAL(12,2), ...Base.floatAttr('value') },
    containers: { type: D.INTEGER },
    status: { type: D.STRING(20) },
    delivered_at: { type: D.DATE },
    dispatched_at: { type: D.DATE },
    receiver_name: { type: D.STRING(120) },
    receiver_phone: { type: D.STRING(40) },
    pod_path: { type: D.STRING(255) },
    delivery_confirmed_by: { type: D.BIGINT },
    customer_rating: { type: D.INTEGER },
    branch_id: { type: D.BIGINT },
  }, { sequelize, modelName: 'Shipment', tableName: 'shipments', paranoid: true });
  ResolvesBranch(Shipment);
  return Shipment;
};
