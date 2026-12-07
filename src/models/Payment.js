'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Casts: paid_on date, amount/fee float. */
class Payment extends Base {
}

module.exports = (sequelize) => {
  Payment.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    invoice_id: { type: D.BIGINT },
    customer_id: { type: D.BIGINT },
    method: { type: D.STRING(30) },
    amount: { type: D.DECIMAL(12,2), ...Base.floatAttr('amount') },
    fee: { type: D.DECIMAL(12,2), ...Base.floatAttr('fee') },
    paid_on: { type: D.DATEONLY },
    status: { type: D.STRING(20) },
    branch_id: { type: D.BIGINT },
    currency: { type: D.STRING(8) },
  }, { sequelize, modelName: 'Payment', tableName: 'payments', paranoid: true });
  require('./Concerns/AttributesBranch')(Payment);
  return Payment;
};
