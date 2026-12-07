'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class PortalSetting extends Base {
}

module.exports = (sequelize) => {
  PortalSetting.init({
    key: { type: D.STRING(255), primaryKey: true },
    value: { type: D.BOOLEAN },
  }, { sequelize, modelName: 'PortalSetting', tableName: 'portal_settings' });
  return PortalSetting;
};
