'use strict';
const { DataTypes } = require('sequelize');

/** Device (FCM/APNs) tokens are longer than 80 chars: widen partner_records.ref so the full token is stored. */
module.exports = {
  async up({ context: qi }) { await qi.changeColumn('partner_records', 'ref', { type: DataTypes.STRING(512), allowNull: true }); },
  async down({ context: qi }) { await qi.changeColumn('partner_records', 'ref', { type: DataTypes.STRING(80), allowNull: true }); },
};
