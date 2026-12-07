'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Generic driver-app record (inspection, expense, incident, event, document, message ...) discriminated by `kind`; payload in `data` JSON. */
class DriverRecord extends Base {
}

module.exports = (sequelize) => {
  DriverRecord.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    driver_id: { type: D.BIGINT },
    dispatch_id: { type: D.BIGINT },
    kind: { type: D.STRING(40) },
    status: { type: D.STRING(30) },
    ref: { type: D.STRING(80) },
    data: { type: D.JSON },
  }, { sequelize, modelName: 'DriverRecord', tableName: 'driver_records' });
  return DriverRecord;
};
