'use strict';
const schema = require('../schema');
const C = require('../../src/support/BookingConfig');
/** Master Data: one typed table for service categories, cargo types and vehicle types (+ audit). Seeded from the values previously hard-coded in BookingConfig so behaviour is unchanged. */
const j = (o) => JSON.stringify(o);
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('master_items', { id: S.id(), type: S.string(30).index(), code: S.string(40), name: S.string(120), attrs: S.text().nullable(), status: S.string(10).def('Active'), sort: S.integer().def(0), is_system: S.boolean().def(false), ...T() });
    await qi.addIndex('master_items', ['type', 'code'], { unique: true, name: 'master_items_type_code_uq' });
    await qi.addIndex('master_items', ['type', 'name'], { unique: true, name: 'master_items_type_name_uq' });
    await S.create('master_item_audit', { id: S.id(), item_id: S.bigint().index(), type: S.string(30), action: S.string(20), old_value: S.text().nullable(), new_value: S.text().nullable(), user_id: S.bigint().nullable(), ...T() });
    const now = new Date(); const rows = []; const code = (n) => n.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
    const add = (type, name, attrs, i) => rows.push({ type, code: code(name), name, attrs: j(attrs), status: 'Active', sort: i, is_system: true, created_at: now, updated_at: now });
    const sv = { 'Domestic Freight': 'Domestic', 'International Freight': 'International', 'Special Cargo': 'Both', 'Heavy Transport': 'Both' };
    C.BOOKING_TYPES.forEach((n, i) => add('service_category', n, { service_type: 'Road Freight', applicability: sv[n] || 'Both', transport_modes: ['Road'], description: '' }, i));
    C.CARGO_CATEGORIES.forEach((n, i) => add('cargo_type', n, { classification: 'general', hazardous: false, temperature_controlled: false, fragile: false, perishable: /Food|Agri/.test(n), restricted: false, transport_modes: ['Road', 'Rail', 'Sea', 'Air'] }, i));
    C.SPECIAL_CATEGORIES.forEach((n, i) => add('cargo_type', n, { classification: 'special', hazardous: /Hazard/.test(n), temperature_controlled: /Temperature/.test(n), fragile: /Fragile/.test(n), perishable: false, restricted: false, transport_modes: ['Road', 'Rail', 'Sea', 'Air'] }, i));
    C.VEHICLE_TYPES.forEach((n, i) => add('vehicle_type', n, { category: 'Truck', transport_mode: 'Road', weight_unit: 'kg', volume_unit: 'm3', temperature_controlled: /Refrigerated/.test(n) }, i));
    await qi.bulkInsert('master_items', rows);
  },
  async down({ context: qi }) { await qi.dropTable('master_item_audit'); await qi.dropTable('master_items'); },
};
