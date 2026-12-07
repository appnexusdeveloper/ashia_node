'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Casts: issued_on/due_on date, amount/paid float. Accessor: status (getStatusAttribute) = Paid | Partial | Overdue | Pending. */
class Invoice extends Base {
  /** Eloquent getStatusAttribute(): $invoice->status */
  get status() {
    if (this.paid >= this.amount) return 'Paid';
    if (this.paid > 0) return 'Partial';
    // Carbon due_on (00:00) ->isPast(): true from the first instant of the due date on.
    const [y, m, d] = String(this.due_on).slice(0, 10).split('-').map(Number);
    return new Date(y, m - 1, d).getTime() < Date.now() ? 'Overdue' : 'Pending';
  }
  getStatusAttribute() { return this.status; }
  toJSON() { return { ...super.toJSON(), status: this.status }; }
}

module.exports = (sequelize) => {
  Invoice.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(24) },
    customer_id: { type: D.BIGINT },
    shipment_id: { type: D.BIGINT },
    issued_on: { type: D.DATEONLY },
    due_on: { type: D.DATEONLY },
    amount: { type: D.DECIMAL(12,2), ...Base.floatAttr('amount') },
    paid: { type: D.DECIMAL(12,2), ...Base.floatAttr('paid') },
    booking_id: { type: D.BIGINT },
    branch_id: { type: D.BIGINT },
    currency: { type: D.STRING(8) },
  }, { sequelize, modelName: 'Invoice', tableName: 'invoices', paranoid: true });
  require('./Concerns/AttributesBranch')(Invoice);
  return Invoice;
};
