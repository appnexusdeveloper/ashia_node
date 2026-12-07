'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Casts: claimed/assessed float. */
class Claim extends Base {
}

module.exports = (sequelize) => {
  Claim.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    shipment_id: { type: D.BIGINT },
    customer_id: { type: D.BIGINT },
    type: { type: D.STRING(30) },
    claimed: { type: D.DECIMAL(12,2), ...Base.floatAttr('claimed') },
    assessed: { type: D.DECIMAL(12,2), ...Base.floatAttr('assessed') },
    insurer: { type: D.STRING(80) },
    status: { type: D.STRING(20) },
    decided_by: { type: D.BIGINT },
  }, { sequelize, modelName: 'Claim', tableName: 'claims', paranoid: true });
  return Claim;
};
