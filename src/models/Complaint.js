'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Casts: raised_on date. */
class Complaint extends Base {
}

module.exports = (sequelize) => {
  Complaint.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    shipment_id: { type: D.BIGINT },
    customer_id: { type: D.BIGINT },
    category: { type: D.STRING(30) },
    raised_on: { type: D.DATEONLY },
    owner_id: { type: D.BIGINT },
    status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Complaint', tableName: 'complaints', paranoid: true });
  return Complaint;
};
