'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Department extends Base {
}

module.exports = (sequelize) => {
  Department.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    name: { type: D.STRING(255) },
    head: { type: D.STRING(120) },
    budget: { type: D.DECIMAL(12,2) },
    status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Department', tableName: 'departments', paranoid: true });
  return Department;
};
