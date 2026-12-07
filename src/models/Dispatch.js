'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Casts: dispatched_at/completed_at datetime. No soft deletes. */
class Dispatch extends Base {
}

module.exports = (sequelize) => {
  Dispatch.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    shipment_id: { type: D.BIGINT },
    vehicle_id: { type: D.BIGINT },
    driver_id: { type: D.BIGINT },
    payout_id: { type: D.BIGINT },
    driver_payout_id: { type: D.BIGINT },
    transporter_id: { type: D.BIGINT },
    status: { type: D.STRING(20) },
    dispatched_at: { type: D.DATE },
    completed_at: { type: D.DATE },
  }, { sequelize, modelName: 'Dispatch', tableName: 'dispatches' });
  require('./Concerns/AttributesBranch')(Dispatch);
  return Dispatch;
};
