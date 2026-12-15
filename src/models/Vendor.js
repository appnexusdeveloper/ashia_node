'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Vendor extends Base {
}

module.exports = (sequelize) => {
  Vendor.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    code: { type: D.STRING(20) },
    name: { type: D.STRING(255) },
    category: { type: D.STRING(100) },
    contact: { type: D.STRING(120) },
    rating: { type: D.DECIMAL(2,1) },
    status: { type: D.STRING(30) },
    legal_name: { type: D.STRING(255) },
    vendor_type: { type: D.STRING(40) },
    registration_no: { type: D.STRING(100) },
    tax_no: { type: D.STRING(100) },
    country: { type: D.STRING(80) },
    state: { type: D.STRING(100) },
    city: { type: D.STRING(100) },
    address: { type: D.TEXT },
    website: { type: D.STRING(255) },
    description: { type: D.TEXT },
    primary_email: { type: D.STRING(180) },
    phone: { type: D.STRING(50) },
    assigned_manager_id: { type: D.BIGINT },
    approved_at: { type: D.DATE },
  }, { sequelize, modelName: 'Vendor', tableName: 'vendors', paranoid: true });
  return Vendor;
};
