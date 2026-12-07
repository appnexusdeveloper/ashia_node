'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Casts: spent_on date, amount float. */
class Expense extends Base {
}

module.exports = (sequelize) => {
  Expense.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    category: { type: D.STRING(30) },
    user_id: { type: D.BIGINT },
    branch: { type: D.STRING(80) },
    amount: { type: D.DECIMAL(12,2), ...Base.floatAttr('amount') },
    spent_on: { type: D.DATEONLY },
    status: { type: D.STRING(20) },
    decided_by: { type: D.BIGINT },
    branch_id: { type: D.BIGINT },
    currency: { type: D.STRING(8) },
  }, { sequelize, modelName: 'Expense', tableName: 'expenses', paranoid: true });
  require('./Concerns/AttributesBranch')(Expense);
  return Expense;
};
