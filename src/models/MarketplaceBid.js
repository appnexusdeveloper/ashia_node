'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class MarketplaceBid extends Base {}

module.exports = (sequelize) => {
  MarketplaceBid.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) }, load_id: { type: D.BIGINT }, transporter_id: { type: D.BIGINT },
    valid_until: { type: D.DATE },
    amount: { type: D.DECIMAL(14, 2) }, eta_days: { type: D.INTEGER }, note: { type: D.STRING(255) }, status: { type: D.STRING(20) },
    counter_amount: { type: D.DECIMAL(14, 2) }, rounds: { type: D.INTEGER },
  }, { sequelize, modelName: 'MarketplaceBid', tableName: 'marketplace_bids' });
  return MarketplaceBid;
};
