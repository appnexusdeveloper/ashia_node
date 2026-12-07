'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Customer extends Base {
}

module.exports = (sequelize) => {
  Customer.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    code: { type: D.STRING(20) },
    name: { type: D.STRING(255) },
    phone: { type: D.STRING(40) },
    city: { type: D.STRING(80) },
    kyc_status: { type: D.STRING(20) },
    status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Customer', tableName: 'customers', paranoid: true });
  return Customer;
};
