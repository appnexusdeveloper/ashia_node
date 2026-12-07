'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Casts: submitted_on date, duties float. */
class CustomsDeclaration extends Base {
}

module.exports = (sequelize) => {
  CustomsDeclaration.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    shipment_id: { type: D.BIGINT },
    border: { type: D.STRING(80) },
    broker: { type: D.STRING(120) },
    duties: { type: D.DECIMAL(12,2), ...Base.floatAttr('duties') },
    submitted_on: { type: D.DATEONLY },
    status: { type: D.STRING(20) },
    decided_by: { type: D.BIGINT },
  }, { sequelize, modelName: 'CustomsDeclaration', tableName: 'customs_declarations', paranoid: true });
  return CustomsDeclaration;
};
