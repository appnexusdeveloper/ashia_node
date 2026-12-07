'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Casts: gross/commission float. net() = round(gross - commission, 2). */
class TransporterPayout extends Base {
  net() { return Math.round((this.gross - this.commission + Number.EPSILON) * 100) / 100; }
}

module.exports = (sequelize) => {
  TransporterPayout.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    transporter_id: { type: D.BIGINT },
    gross: { type: D.DECIMAL(12,2), ...Base.floatAttr('gross') },
    commission: { type: D.DECIMAL(12,2), ...Base.floatAttr('commission') },
    method: { type: D.STRING(30) },
    status: { type: D.STRING(20) },
    decided_by: { type: D.BIGINT },
  }, { sequelize, modelName: 'TransporterPayout', tableName: 'transporter_payouts', paranoid: true });
  return TransporterPayout;
};
