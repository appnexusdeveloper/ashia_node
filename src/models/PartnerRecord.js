'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Generic transporter-app record (scope = job|vehicle|driver|bid|settlement|null, ref_id = id within that scope, kind = what it is, JSON payload in data). */
class PartnerRecord extends Base {
}

module.exports = (sequelize) => {
  PartnerRecord.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    transporter_id: { type: D.BIGINT },
    scope: { type: D.STRING(20) },
    ref_id: { type: D.BIGINT },
    kind: { type: D.STRING(40) },
    status: { type: D.STRING(30) },
    ref: { type: D.STRING(512) },
    data: { type: D.JSON },
  }, { sequelize, modelName: 'PartnerRecord', tableName: 'partner_records' });
  return PartnerRecord;
};
