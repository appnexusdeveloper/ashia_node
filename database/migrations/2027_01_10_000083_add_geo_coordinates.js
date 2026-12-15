'use strict';
/** latitude/longitude on branches and address tables (for Google Maps); branches backfilled by city. */
const { DataTypes } = require('sequelize');
const TABLES = ['branches', 'customer_addresses', 'booking_addresses', 'shipment_addresses', 'business_addresses'];
const CITIES = { Douala: [4.0511, 9.7679], 'Yaoundé': [3.848, 11.5021], Bafoussam: [5.4737, 10.4179], Garoua: [9.3265, 13.3978], 'Ngaoundéré': [7.3277, 13.5847], Kribi: [2.9373, 9.9073], Libreville: [0.4162, 9.4673], Bangui: [4.3947, 18.5582] };
module.exports = {
  async up({ context: qi }) {
    for (const t of TABLES) {
      let d; try { d = await qi.describeTable(t); } catch (_) { continue; }
      if (!d.latitude) await qi.addColumn(t, 'latitude', { type: DataTypes.DECIMAL(10, 7), allowNull: true });
      if (!d.longitude) await qi.addColumn(t, 'longitude', { type: DataTypes.DECIMAL(10, 7), allowNull: true });
    }
    for (const [city, [la, lo]] of Object.entries(CITIES)) await qi.sequelize.query('UPDATE branches SET latitude=:la, longitude=:lo WHERE city=:city AND latitude IS NULL', { replacements: { la, lo, city } });
  },
  async down({ context: qi }) { for (const t of TABLES) for (const c of ['latitude', 'longitude']) { try { await qi.removeColumn(t, c); } catch (_) {} } },
};
