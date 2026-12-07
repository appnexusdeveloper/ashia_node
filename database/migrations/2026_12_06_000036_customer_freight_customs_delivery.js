'use strict';
const schema = require('../schema');

/** Customer freight application: trade/mode details on bookings, customer-linked customs clearance (+documents), booking documents, delivery scheduling. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('bookings', {
      scope: S.string(15).nullable(), mode: S.string(10).nullable(), trade_type: S.string(10).nullable(), details: S.json().nullable(),
      admin_note: S.string(500).nullable(), info_request: S.string(500).nullable(), request_key: S.string(64).nullable(),
    });
    await S.addColumns('customs_declarations', {
      customer_id: S.fk('customers').nullable().index(), booking_id: S.fk('bookings').nullable(), kind: S.string(10).nullable(),
      goods: S.string(255).nullable(), hs_code: S.string(12).nullable(), charges: S.decimal(12, 2).nullable(), currency: S.string(3).nullable(),
      missing_docs: S.string(500).nullable(), notes: S.string(500).nullable(), completed_at: S.timestamp().nullable(),
    });
    await S.addColumns('quotations', { booking_id: S.fk('bookings').nullable().index(), lines: S.json().nullable(), currency: S.string(3).nullable(), terms: S.string(500).nullable() });
    await S.addColumns('shipments', {
      delivery_date: S.date().nullable(), delivery_window: S.string(20).nullable(), delivery_address: S.string(255).nullable(),
      pickup_date: S.date().nullable(), pickup_window: S.string(20).nullable(), current_location: S.string(120).nullable(),
    });
    await S.create('freight_documents', {
      id: S.id(), customer_id: S.fk('customers').index(), owner_type: S.string(12).index(), owner_id: S.fk('bookings').index().nullable(),
      doc_type: S.string(40), file_path: S.string(255), original_name: S.string(190), mime: S.string(60), size: S.integer(),
      status: S.string(12).def('Pending'), ...S.timestamps(), deleted_at: S.timestamp().nullable(),
    });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await qi.dropTable('freight_documents');
    await S.dropColumns('quotations', ['booking_id', 'lines', 'currency', 'terms']);
    await S.dropColumns('shipments', ['delivery_date', 'delivery_window', 'delivery_address', 'pickup_date', 'pickup_window', 'current_location']);
    await S.dropColumns('customs_declarations', ['customer_id', 'booking_id', 'kind', 'goods', 'hs_code', 'charges', 'currency', 'missing_docs', 'notes', 'completed_at']);
    await S.dropColumns('bookings', ['scope', 'mode', 'trade_type', 'details', 'admin_note', 'info_request', 'request_key']);
  },
};
