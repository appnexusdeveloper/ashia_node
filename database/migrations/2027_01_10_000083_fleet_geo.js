'use strict';
/** Transporter fleet map: depots (geofences), geofence enter/exit events, and coordinates on marketplace load addresses. */
module.exports = {
  async up({ context: qi }) {
    const { DataTypes: D } = require('sequelize');
    const ts = { created_at: { type: D.DATE, allowNull: true }, updated_at: { type: D.DATE, allowNull: true } };
    const tables = await qi.showAllTables(); const names = tables.map((t) => (typeof t === 'string' ? t : t.tableName));
    if (!names.includes('partner_depots')) await qi.createTable('partner_depots', { id: { type: D.BIGINT, primaryKey: true, autoIncrement: true }, transporter_id: { type: D.BIGINT, allowNull: false }, name: { type: D.STRING(120), allowNull: false }, lat: { type: D.DECIMAL(10, 7), allowNull: false }, lng: { type: D.DECIMAL(10, 7), allowNull: false }, radius_m: { type: D.INTEGER, allowNull: false, defaultValue: 250 }, ...ts, deleted_at: { type: D.DATE, allowNull: true } });
    if (!names.includes('geofence_events')) { await qi.createTable('geofence_events', { id: { type: D.BIGINT, primaryKey: true, autoIncrement: true }, transporter_id: { type: D.BIGINT, allowNull: false }, vehicle_id: { type: D.BIGINT, allowNull: true }, driver_id: { type: D.BIGINT, allowNull: true }, depot_id: { type: D.BIGINT, allowNull: false }, event: { type: D.STRING(10), allowNull: false }, lat: { type: D.DECIMAL(10, 7), allowNull: true }, lng: { type: D.DECIMAL(10, 7), allowNull: true }, occurred_at: { type: D.DATE, allowNull: false }, ...ts }); await qi.addIndex('geofence_events', ['transporter_id', 'occurred_at']); await qi.addIndex('geofence_events', ['vehicle_id', 'depot_id', 'id']); }
    const a = await qi.describeTable('marketplace_load_addresses');
    if (!a.lat) await qi.addColumn('marketplace_load_addresses', 'lat', { type: D.DECIMAL(10, 7), allowNull: true });
    if (!a.lng) await qi.addColumn('marketplace_load_addresses', 'lng', { type: D.DECIMAL(10, 7), allowNull: true });
  },
  async down({ context: qi }) { await qi.removeColumn('marketplace_load_addresses', 'lng'); await qi.removeColumn('marketplace_load_addresses', 'lat'); await qi.dropTable('geofence_events'); await qi.dropTable('partner_depots'); },
};
