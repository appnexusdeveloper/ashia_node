'use strict';
/**
 * Port of App\Models\Entity: generic row handle whose table is set per instance (App\Services\Entities).
 * Sequelize models are table-bound, so `Entity.forTable(table)` (async, cached) returns a real Model class for ANY table,
 * built from the live column list (paranoid when the table has deleted_at, timestamps when created_at/updated_at exist).
 *   const Row = await Entity.forTable('agents'); const rows = await Row.findAll({ where: { status: 'Active' } });
 * `Entity.forTable` is also available through `models.Entity.forTable`. Initialised by models/index.js (`Entity.init(sequelize)`).
 */
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

const cache = new Map();

class Entity {
  static init(sequelize) { Entity.sequelize = sequelize; return Entity; }

  static async forTable(table) {
    if (cache.has(table)) return cache.get(table);
    const sequelize = Entity.sequelize;
    const cols = await sequelize.getQueryInterface().describeTable(table);
    const attrs = {};
    for (const [name, c] of Object.entries(cols)) {
      if (['created_at', 'updated_at', 'deleted_at'].includes(name)) continue;
      const t = String(c.type || '').toUpperCase();
      let type = D.STRING;
      if (/BIGINT|BIGSERIAL/.test(t)) type = D.BIGINT;
      else if (/INT/.test(t)) type = D.INTEGER;
      else if (/DECIMAL|NUMERIC/.test(t)) type = D.DECIMAL;
      else if (/BOOL/.test(t)) type = D.BOOLEAN;
      else if (/JSON/.test(t)) type = D.JSON;
      else if (/^DATE$/.test(t)) type = D.DATEONLY;
      else if (/TIMESTAMP|DATETIME/.test(t)) type = D.DATE;
      else if (/TEXT/.test(t)) type = D.TEXT;
      attrs[name] = { type, primaryKey: !!c.primaryKey, autoIncrement: name === 'id' && !!c.primaryKey && /INT/.test(t) };
    }
    class Row extends Base {}
    Row.init(attrs, {
      sequelize, modelName: 'Entity_' + table, tableName: table,
      timestamps: !!(cols.created_at || cols.updated_at), createdAt: cols.created_at ? 'created_at' : false, updatedAt: cols.updated_at ? 'updated_at' : false,
      paranoid: !!cols.deleted_at,
    });
    cache.set(table, Row);
    return Row;
  }
}

module.exports = Entity;
