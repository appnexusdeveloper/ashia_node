'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Transporter extends Base {
}

module.exports = (sequelize) => {
  Transporter.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    code: { type: D.STRING(20) },
    name: { type: D.STRING(255) },
    country: { type: D.STRING(60) },
    city: { type: D.STRING(100) },
    state: { type: D.STRING(100) },
    address: { type: D.STRING(255) },
    rating: { type: D.DECIMAL(2,1) },
    status: { type: D.STRING(20) },
    user_id: { type: D.BIGINT },
    onboarding_status: { type: D.STRING(20) },
    kyc_status: { type: D.STRING(30) },
    reg_step: { type: D.INTEGER },
    registered_on: { type: D.DATEONLY },
  }, { sequelize, modelName: 'Transporter', tableName: 'transporters', paranoid: true });
  return Transporter;
};
