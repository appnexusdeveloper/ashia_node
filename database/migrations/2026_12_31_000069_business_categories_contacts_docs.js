'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('business_categories', {
      id: S.id(), code: S.string(40).unique(), label: S.string(120), parent_code: S.string(40).nullable().index(),
      transport_category: S.string(40).nullable(), required_docs: S.string(500).nullable(), pricing_rule: S.string(255).nullable(),
      tax_rule: S.string(255).nullable(), credit_policy: S.string(255).nullable(), default_credit_limit: S.decimal(14, 2).def(0),
      default_credit_days: S.integer().def(0), active: S.boolean().def(true), ...S.timestamps(),
    });
    await S.create('business_contacts', {
      id: S.id(), customer_id: S.fk('customers').index(), name: S.string(160), role: S.string(80).nullable(), phone: S.string(40).nullable(),
      email: S.string(160).nullable(), is_primary: S.boolean().def(false), deleted_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.create('business_addresses', {
      id: S.id(), customer_id: S.fk('customers').index(), kind: S.string(20).def('delivery'), label: S.string(120).nullable(), line1: S.string(255),
      city: S.string(120).nullable(), country: S.string(80).nullable(), is_default: S.boolean().def(false), deleted_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.create('business_documents', {
      id: S.id(), customer_id: S.fk('customers').index(), doc_type: S.string(80), number: S.string(80).nullable(), expires_on: S.date().nullable(),
      file_path: S.string(500).nullable(), file_name: S.string(255).nullable(), status: S.string(20).def('Pending'), reject_reason: S.string(255).nullable(),
      verified_by: S.fk('users', { nullOnDelete: true }), verified_at: S.timestamp().nullable(), deleted_at: S.timestamp().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) {
    for (const t of ['business_documents', 'business_addresses', 'business_contacts', 'business_categories']) await qi.dropTable(t);
  },
};
