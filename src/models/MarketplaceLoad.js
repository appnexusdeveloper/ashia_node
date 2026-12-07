'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class MarketplaceLoad extends Base {}

module.exports = (sequelize) => {
  MarketplaceLoad.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) }, customer_id: { type: D.BIGINT }, cargo: { type: D.STRING(255) },
    origin: { type: D.STRING(80) }, destination: { type: D.STRING(80) }, weight_t: { type: D.DECIMAL(8, 2) },
    budget: { type: D.DECIMAL(14, 2) }, closes_at: { type: D.DATE }, status: { type: D.STRING(20) },
    cargo_type: { type: D.STRING(30) }, volume_m3: { type: D.DECIMAL(8, 2) }, packaging: { type: D.STRING(120) }, pickup_date: { type: D.DATEONLY }, delivery_date: { type: D.DATEONLY },
    rate_min: { type: D.DECIMAL(14, 2) }, rate_max: { type: D.DECIMAL(14, 2) }, vehicle_type: { type: D.STRING(60) }, special_instructions: { type: D.STRING(500) },
    insurance_premium: { type: D.DECIMAL(14, 2) }, other_deductions: { type: D.DECIMAL(14, 2) },
    booking_id: { type: D.BIGINT }, shipment_id: { type: D.BIGINT }, awarded_bid_id: { type: D.INTEGER },
  }, { sequelize, modelName: 'MarketplaceLoad', tableName: 'marketplace_loads' });
  require('./Concerns/AttributesBranch')(MarketplaceLoad);
  return MarketplaceLoad;
};
