'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Casts: planned_on date. No soft deletes. */
class StockMovement extends Base {
}

module.exports = (sequelize) => {
  StockMovement.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    type: { type: D.STRING(3) },
    inventory_item_id: { type: D.BIGINT },
    quantity: { type: D.INTEGER },
    planned_on: { type: D.DATEONLY },
    party: { type: D.STRING(255) },
    dock: { type: D.STRING(30) },
    status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'StockMovement', tableName: 'stock_movements' });
  return StockMovement;
};
