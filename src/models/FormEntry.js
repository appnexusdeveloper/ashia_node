'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Cast: data array (JSON). */
class FormEntry extends Base {
}

module.exports = (sequelize) => {
  FormEntry.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    module: { type: D.STRING(255) },
    screen: { type: D.STRING(255) },
    title: { type: D.STRING(255) },
    data: { type: D.JSON },
  }, { sequelize, modelName: 'FormEntry', tableName: 'form_entries' });
  return FormEntry;
};
