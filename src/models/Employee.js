'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Employee extends Base {
}

module.exports = (sequelize) => {
  Employee.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    code: { type: D.STRING(20) },
    name: { type: D.STRING(255) },
    department_id: { type: D.BIGINT },
    designation: { type: D.STRING(80) },
    branch: { type: D.STRING(80) },
    joined_on: { type: D.DATEONLY },
    left_on: { type: D.DATEONLY },
    status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Employee', tableName: 'employees', paranoid: true });
  return Employee;
};
