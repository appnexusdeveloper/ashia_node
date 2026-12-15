'use strict';
const { DataTypes } = require('sequelize');
/** Where a stored map point came from (device | address | geocoded | city | port | manual) + lat/lng on booking_addresses (re-runnable with add_geo_coordinates). */
module.exports = {
  async up({ context: qi }) {
    for (const [t, cols] of [['booking_addresses', ['latitude', 'longitude', 'geo_source']], ['customer_addresses', ['geo_source']], ['shipment_addresses', ['geo_source']]]) {
      let d; try { d = await qi.describeTable(t); } catch (_) { continue; }
      for (const c of cols) if (!d[c]) await qi.addColumn(t, c, { type: c === 'geo_source' ? DataTypes.STRING(16) : DataTypes.DECIMAL(10, 7), allowNull: true });
    }
  },
  async down({ context: qi }) { for (const t of ['booking_addresses', 'customer_addresses', 'shipment_addresses']) { try { await qi.removeColumn(t, 'geo_source'); } catch (_) { /* absent */ } } },
};
