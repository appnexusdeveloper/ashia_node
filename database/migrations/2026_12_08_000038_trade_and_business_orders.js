'use strict';
const schema = require('../schema');

/** Import/Export orders + business transport orders (one engine each), trips, cash receipts, business profiles, fuel-compliance columns. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('trade_orders', {
      id: S.id(), ref: S.string(24).unique(), direction: S.string(8).index(), customer_id: S.fk('customers').index(), booking_id: S.fk('bookings').nullable().index(),
      category: S.string(24), stage: S.string(40), transport_method: S.string(16), origin_country: S.string(60).nullable(), destination_country: S.string(60).nullable(),
      port_loading: S.string(80).nullable(), port_discharge: S.string(80).nullable(), counterparty: S.string(120).nullable(), hs_code: S.string(12).nullable(),
      quantity: S.decimal(14, 2).nullable(), weight_kg: S.decimal(14, 2).nullable(), volume_cbm: S.decimal(12, 2).nullable(), cargo_value: S.decimal(16, 2).nullable(), currency: S.string(3).nullable(),
      expected_date: S.date().nullable(), details: S.json().nullable(), freight_ref: S.string(40).nullable(), carrier: S.string(80).nullable(), load_type: S.string(4).nullable(),
      container_no: S.string(20).nullable(), container_type: S.string(10).nullable(), container_size: S.string(6).nullable(), seal_no: S.string(20).nullable(), loading_status: S.string(16).nullable(),
      loading_date: S.date().nullable(), warehouse_id: S.fk('warehouses').nullable(), rejected_reason: S.string(255).nullable(), created_by: S.fk('users').nullable(),
      ...S.timestamps(), ...S.softDeletes(),
    });
    await S.addColumns('freight_documents', { reviewer_note: S.string(255).nullable(), reviewed_by: S.fk('users').nullable(), reviewed_at: S.timestamp().nullable() });
    await S.create('business_profiles', {
      id: S.id(), customer_id: S.fk('customers').unique(), category: S.string(24), business_name: S.string(120), reg_no: S.string(40).nullable(), tax_id: S.string(40).nullable(),
      country: S.string(60).nullable(), state: S.string(60).nullable(), city: S.string(60).nullable(), address: S.string(255).nullable(), contact_person: S.string(120).nullable(),
      email: S.string(120).nullable(), phone: S.string(30).nullable(), payment_terms: S.string(30).nullable(), billing: S.json().nullable(), locations: S.json().nullable(),
      status: S.string(12).def('Active'), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('transport_orders', {
      id: S.id(), ref: S.string(24).unique(), customer_id: S.fk('customers').index(), category: S.string(24).index(), stage: S.string(40), pickup: S.string(255).nullable(), dropoff: S.string(255).nullable(),
      scheduled_date: S.date().nullable(), quantity: S.decimal(14, 2).nullable(), unit: S.string(12).nullable(), delivered_qty: S.decimal(14, 2).def(0), details: S.json().nullable(),
      vehicle_id: S.fk('vehicles').nullable(), driver_id: S.fk('drivers').nullable(), amount: S.decimal(14, 2).def(0), currency: S.string(3).def('XAF'), paid_amount: S.decimal(14, 2).def(0),
      pay_status: S.string(12).def('Unpaid'), invoice_id: S.fk('invoices').nullable(), trade_order_id: S.fk('trade_orders').nullable(), walk_in_name: S.string(120).nullable(), walk_in_phone: S.string(30).nullable(),
      repeat_of: S.fk('transport_orders').nullable(), rejected_reason: S.string(255).nullable(), created_by: S.fk('users').nullable(), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('transport_trips', {
      id: S.id(), order_id: S.fk('transport_orders').index(), vehicle_id: S.fk('vehicles'), driver_id: S.fk('drivers'), qty_loaded: S.decimal(14, 2), qty_delivered: S.decimal(14, 2).def(0),
      status: S.string(12).def('Loaded'), loaded_at: S.timestamp().nullable(), dispatched_at: S.timestamp().nullable(), delivered_at: S.timestamp().nullable(), note: S.string(255).nullable(),
      receipt_ref: S.string(30).nullable(), ...S.timestamps(),
    });
    await S.create('cash_receipts', {
      id: S.id(), receipt_no: S.string(24).unique(), order_id: S.fk('transport_orders').index(), payment_id: S.fk('payments').nullable(), amount: S.decimal(14, 2), method: S.string(20),
      idem_key: S.string(64).nullable().unique(), received_by: S.fk('users').nullable(), received_at: S.timestamp(), note: S.string(255).nullable(), ...S.timestamps(),
    });
    await S.addColumns('vehicles', { fuel_approved: S.boolean().def(false), tanker_capacity: S.integer().nullable(), fuel_permit_expiry: S.date().nullable(), inspection_expiry: S.date().nullable(), vehicle_class: S.string(20).nullable() });
    await S.addColumns('drivers', { fuel_authorized: S.boolean().def(false) });
    // an order can have an export AND an import declaration: only one may be linked to the shipment row, the rest hang off the booking
    await qi.changeColumn('customs_declarations', 'shipment_id', { type: require('sequelize').DataTypes.BIGINT, allowNull: true });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    for (const t of ['cash_receipts', 'transport_trips', 'transport_orders', 'business_profiles', 'trade_orders']) await qi.dropTable(t);
    await S.dropColumns('freight_documents', ['reviewer_note', 'reviewed_by', 'reviewed_at']);
    await S.dropColumns('vehicles', ['fuel_approved', 'tanker_capacity', 'fuel_permit_expiry', 'inspection_expiry', 'vehicle_class']);
    await S.dropColumns('drivers', ['fuel_authorized']);
  },
};
