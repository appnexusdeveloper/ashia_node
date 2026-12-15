'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Casts: is_hq boolean. */
class Branch extends Base {
  /** Branch id for a free-text city / location ("Douala", "Douala Port"), or null when no branch matches. */
  static async idForPlace(place, options = {}) {
    place = String(place === null || place === undefined ? '' : place).trim().toLowerCase();
    if (place === '') return null;
    const all = await this.findAll({ ...options, attributes: ['id', 'city'], order: [['id', 'ASC']] });
    for (const b of all) {
      if (place.startsWith(String(b.city).toLowerCase())) return b.id;
    }
    return null;
  }
}

module.exports = (sequelize) => {
  Branch.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    code: { type: D.STRING(10) },
    name: { type: D.STRING(80) },
    city: { type: D.STRING(80) },
    latitude: { type: D.DECIMAL(10, 7), allowNull: true },
    longitude: { type: D.DECIMAL(10, 7), allowNull: true },
    country: { type: D.STRING(60) },
    is_hq: { type: D.BOOLEAN },
    status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Branch', tableName: 'branches' });
  return Branch;
};
