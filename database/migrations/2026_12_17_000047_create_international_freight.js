'use strict';
const schema = require('../schema');
const { R, REF_TABLES } = require('../../src/support/IntlConfig');

const ORDER = ['countries', 'requirements', 'ports', 'airports', 'partners', 'air_carriers', 'shipping_lines', 'vessels', 'routes', 'multi_routes', 'legs', 'borders', 'customs', 'air_bookings', 'sea_bookings'];

/** International Freight: every table is generated from src/support/IntlConfig.js plus the support tables below. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    const tableOf = (key) => (R[key] ? R[key].table : REF_TABLES[key][0]);
    for (const key of ORDER) {
      const r = R[key];
      const cols = { id: S.id(), ref: S.string(24).nullable().unique() };
      for (const f of r.fields) {
        if (f.virtual) continue;
        let c;
        if (f.t === 'ref') c = S.fk(tableOf(f.ref)).nullable().index();
        else if (f.t === 'number') c = S.decimal(16, 2).nullable();
        else if (f.t === 'int') c = S.integer().nullable();
        else if (f.t === 'bool') c = S.boolean().def(true);
        else if (f.t === 'date') c = S.date().nullable();
        else if (f.t === 'datetime') c = S.timestamp().nullable();
        else if (f.t === 'textarea' || f.t === 'tags') c = S.text().nullable();
        else c = S.string(f.t === 'select' ? 40 : 190).nullable();
        if (f.uniq) c = c.unique();
        if (f.k === 'status') c = c.index();
        cols[f.k] = c;
      }
      cols.created_by = S.bigint().nullable(); cols.approved_by = S.bigint().nullable(); Object.assign(cols, S.timestamps());
      await S.create(r.table, cols);
    }
    const T = () => S.timestamps();
    const sid = () => S.fk('shipments').nullable().index();
    await S.create('international_route_transit_points', { id: S.id(), route_id: S.fk('international_routes').index(), kind: S.string(20), country_id: S.fk('countries').nullable(), name: S.string(160).nullable(), seq: S.integer().def(0), ...T() });
    await S.create('international_route_permits', { id: S.id(), route_id: S.fk('international_routes').index(), name: S.string(160), required: S.boolean().def(true), permit_no: S.string(80).nullable(), ...T() });
    await S.create('international_route_history', { id: S.id(), route_id: S.fk('international_routes').index(), action: S.string(30), summary: S.string(500).nullable(), user_id: S.bigint().nullable(), user_name: S.string(120).nullable(), ...T() });
    await S.create('international_documents', {
      id: S.id(), owner_type: S.string(24), owner_id: S.bigint(), shipment_id: sid(), doc_type: S.string(40), original_name: S.string(255), path: S.string(255), mime: S.string(80), size: S.integer().def(0),
      status: S.string(16).def('Pending'), verified_by: S.bigint().nullable(), verified_at: S.timestamp().nullable(), verify_note: S.string(300).nullable(), expires_on: S.date().nullable(), uploaded_by: S.bigint().nullable(), ...T(),
    });
    await S.index('international_documents', ['owner_type', 'owner_id'], { name: 'intl_docs_owner' });
    await S.create('international_customs_events', { id: S.id(), declaration_id: S.fk('international_customs_declarations').index(), event_type: S.string(30), from_status: S.string(40).nullable(), to_status: S.string(40).nullable(), notes: S.string(500).nullable(), evidence: S.string(300).nullable(), user_id: S.bigint().nullable(), user_name: S.string(120).nullable(), ...T() });
    await S.create('international_partner_contracts', { id: S.id(), partner_id: S.fk('international_shipping_partners').index(), start_date: S.date().nullable(), end_date: S.date().nullable(), terms: S.text().nullable(), charges: S.text().nullable(), created_by: S.bigint().nullable(), ...T() });
    await S.create('air_freight_tracking_events', { id: S.id(), booking_id: S.fk('air_freight_bookings').index(), event_type: S.string(40), location: S.string(160).nullable(), occurred_at: S.timestamp(), source: S.string(20).def('Manual'), notes: S.string(500).nullable(), user_id: S.bigint().nullable(), ...T() });
    await S.create('sea_containers', { id: S.id(), booking_id: S.fk('sea_freight_bookings').index(), container_no: S.string(20), container_type: S.string(10).nullable(), seal_no: S.string(30).nullable(), status: S.string(24).def('Allocated'), allocated_at: S.timestamp().nullable(), loaded_at: S.timestamp().nullable(), unloaded_at: S.timestamp().nullable(), notes: S.string(300).nullable(), ...T() });
    await S.create('sea_freight_tracking_events', { id: S.id(), booking_id: S.fk('sea_freight_bookings').index(), event_type: S.string(40), location: S.string(160).nullable(), occurred_at: S.timestamp(), source: S.string(20).def('Manual'), notes: S.string(500).nullable(), user_id: S.bigint().nullable(), ...T() });
    await S.create('international_shipment_events', { id: S.id(), shipment_id: S.fk('shipments').index(), module: S.string(24), ref_id: S.bigint().nullable(), event_type: S.string(40), description: S.string(500), location: S.string(160).nullable(), occurred_at: S.timestamp(), user_id: S.bigint().nullable(), ...T() });
    await S.create('international_freight_audit_logs', { id: S.id(), user_id: S.bigint().nullable(), user_name: S.string(120).nullable(), action: S.string(40), entity: S.string(40), entity_id: S.bigint().nullable(), shipment_id: S.bigint().nullable(), details: S.text().nullable(), ip: S.string(60).nullable(), ...T() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.drop('international_freight_audit_logs', 'international_shipment_events', 'sea_freight_tracking_events', 'sea_containers', 'air_freight_tracking_events', 'international_partner_contracts', 'international_customs_events', 'international_documents', 'international_route_history', 'international_route_permits', 'international_route_transit_points');
    await S.drop(...[...ORDER].reverse().map((k) => R[k].table));
  },
};
