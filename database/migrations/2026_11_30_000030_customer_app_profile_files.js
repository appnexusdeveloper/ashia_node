'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // One row of app settings / company data per customer.
    await S.create('customer_profiles', {
      id: S.id(), customer_id: S.fk('customers').unique(), country: S.string(2).nullable(), alt_phone: S.string(30).nullable(), alt_phone_verified: S.boolean().def(false),
      company: S.json().nullable(), registration: S.json().nullable(), preferences: S.json().nullable(), notification_prefs: S.json().nullable(),
      closure_requested_at: S.timestamp().nullable(), closure_reason: S.string(255).nullable(), ...S.timestamps(),
    });
    await S.create('customer_consents', {
      id: S.id(), customer_id: S.fk('customers').index(), type: S.string(20), version: S.string(20).nullable(), accepted: S.boolean().def(true), ...S.timestamps(),
    });
    await S.create('customer_addresses', {
      id: S.id(), customer_id: S.fk('customers').index(), label: S.string(60), kind: S.string(10).def('both'), line1: S.string(190), city: S.string(80), country: S.string(2).def('CM'),
      contact_name: S.string(120).nullable(), contact_phone: S.string(30).nullable(), lat: S.decimal(10, 7).nullable(), lon: S.decimal(10, 7).nullable(), is_default: S.boolean().def(false), ...S.timestamps(), ...S.softDeletes(),
    });
    // Tokenised references only (mobile-money number, card brand + last4). Never full card numbers or CVV.
    await S.create('customer_payment_methods', {
      id: S.id(), customer_id: S.fk('customers').index(), type: S.string(14), provider: S.string(40).nullable(), label: S.string(80), last4: S.string(4).nullable(),
      phone: S.string(30).nullable(), exp_month: S.uint().nullable(), exp_year: S.uint().nullable(), is_default: S.boolean().def(false), ...S.timestamps(), ...S.softDeletes(),
    });
    // Cargo photos and booking documents attached to a booking draft.
    await S.create('draft_files', {
      id: S.id(), draft_id: S.fk('booking_drafts').index(), kind: S.string(10), doc_type: S.string(40).nullable(), path: S.string(255), original_name: S.string(190), mime: S.string(80), size: S.uint(), ...S.timestamps(),
    });
    await S.addColumns('customer_documents', {
      file_path: S.string(255).nullable(), original_name: S.string(190).nullable(), mime: S.string(80).nullable(), size: S.uint().nullable(),
      status: S.string(12).def('Pending'), reject_reason: S.string(255).nullable(),
    });
    await S.addColumns('api_refresh_tokens', { user_agent: S.string(190).nullable(), ip: S.string(64).nullable() });
    await S.addColumns('shipments', { delivery_instructions: S.string(500).nullable() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('shipments', ['delivery_instructions']);
    await S.dropColumns('api_refresh_tokens', ['user_agent', 'ip']);
    await S.dropColumns('customer_documents', ['file_path', 'original_name', 'mime', 'size', 'status', 'reject_reason']);
    for (const t of ['draft_files', 'customer_payment_methods', 'customer_addresses', 'customer_consents', 'customer_profiles']) await qi.dropTable(t);
  },
};
