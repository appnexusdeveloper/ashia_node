'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class InventoryItem extends Base {
  /** Units physically in stock: completed receipts minus completed dispatches. */
  async onHand(options = {}) {
    const M = this.sequelize.models.StockMovement;
    const sum = async (type) => Number(await M.sum('quantity', { ...options, where: { inventory_item_id: this.id, status: 'Completed', type } })) || 0;
    return Math.trunc(await sum('in')) - Math.trunc(await sum('out'));
  }

  /** Units promised to open outbound orders. */
  async reserved(options = {}) {
    const { Op } = require('sequelize');
    const M = this.sequelize.models.StockMovement;
    return Math.trunc(Number(await M.sum('quantity', { ...options, where: { inventory_item_id: this.id, type: 'out', status: { [Op.in]: ['Pending', 'Scheduled', 'Loading'] } } })) || 0);
  }
}

module.exports = (sequelize) => {
  InventoryItem.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    sku: { type: D.STRING(30) },
    name: { type: D.STRING(255) },
    customer_id: { type: D.BIGINT },
    warehouse_id: { type: D.BIGINT },
    location: { type: D.STRING(30) },
    reorder_level: { type: D.INTEGER },
    unit_cost: { type: D.DECIMAL(14, 2) },
  }, { sequelize, modelName: 'InventoryItem', tableName: 'inventory_items', paranoid: true });
  return InventoryItem;
};
