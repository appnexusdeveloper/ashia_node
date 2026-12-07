'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const tail = () => ({ ...S.timestamps(), ...S.softDeletes() });
    await S.addColumns('customers', {
      customer_type: S.string(12).def('Individual').index(), email: S.string(190).nullable(), country: S.string(60).nullable(), state: S.string(80).nullable(),
      address: S.string(255).nullable(), registration_source: S.string(30).def('Portal'), category: S.string(40).nullable(), account_manager: S.string(120).nullable(),
      status_reason: S.string(255).nullable(),
    });
    await S.index('customers', 'email', { unique: true, name: 'customers_email_unique_idx' });
    await S.create('customer_requests', {
      id: S.id(), ref: S.string(20).unique(), customer_type: S.string(12).def('Individual').index(), name: S.string(190), email: S.string(190).nullable().index(), phone: S.string(40).nullable().index(),
      country: S.string(60).nullable(), address: S.string(255).nullable(), reg_no: S.string(60).nullable().index(), tax_id: S.string(60).nullable(), contact_person: S.string(120).nullable(),
      business_category: S.string(80).nullable(), website: S.string(190).nullable(), services: S.json().nullable(), documents: S.json().nullable(), original_data: S.json().nullable(),
      source: S.string(30).def('Customer App'), user_id: S.bigint().nullable().index(), kyc_status: S.string(30).def('Not Submitted'), status: S.string(24).def('Pending').index(),
      customer_id: S.fk('customers').nullable().index(), decided_by: S.string(120).nullable(), decided_at: S.timestamp().nullable(), ...tail(),
    });
    await S.create('individual_customers', {
      id: S.id(), customer_id: S.fk('customers').unique(), first_name: S.string(80), middle_name: S.string(80).nullable(), last_name: S.string(80), dob: S.date().nullable(), alt_phone: S.string(40).nullable(),
      nationality: S.string(60).nullable(), id_doc_type: S.string(40).nullable(), id_doc_number: S.string(60).nullable().index(), tax_id: S.string(60).nullable(), postal_code: S.string(20).nullable(), ...tail(),
    });
    await S.create('corporate_customers', {
      id: S.id(), customer_id: S.fk('customers').unique(), legal_name: S.string(190), company_type: S.string(60).nullable(), industry: S.string(80).nullable(), incorporation_country: S.string(60).nullable(),
      reg_no: S.string(60).unique(), reg_date: S.date().nullable(), tax_id: S.string(60).nullable().index(), website: S.string(190).nullable(), registered_address: S.string(255).nullable(), operational_address: S.string(255).nullable(),
      postal_code: S.string(20).nullable(), contact_person: S.string(120), designation: S.string(80).nullable(), alt_contact: S.string(120).nullable(), business_category: S.string(80).nullable(),
      services: S.json().nullable(), expected_volume: S.string(60).nullable(), preferred_terms: S.string(30).nullable(), annual_volume: S.decimal(16, 2).nullable(), ...tail(),
    });
    await S.create('corporate_accounts', {
      id: S.id(), ref: S.string(20).unique(), corporate_id: S.fk('corporate_customers').index(), name: S.string(190), type: S.string(20).def('Primary'), parent_company: S.string(190).nullable(), account_manager: S.string(120).nullable(),
      status: S.string(16).def('Active').index(), billing_address: S.string(255).nullable(), billing_contact: S.string(120).nullable(), billing_email: S.string(190).nullable(), payment_terms: S.string(20).def('Net 30'),
      credit_limit: S.decimal(16, 2).def(0), currency: S.string(3).def('XAF'), permissions: S.json().nullable(), ...tail(),
    });
    await S.create('corporate_branches', {
      id: S.id(), corporate_id: S.fk('corporate_customers').index(), code: S.string(20), name: S.string(190), address: S.string(255).nullable(), country: S.string(60).nullable(), state: S.string(80).nullable(), city: S.string(80).nullable(),
      manager: S.string(120).nullable(), email: S.string(190).nullable(), phone: S.string(40).nullable(), status: S.string(12).def('Active'), ...tail(),
    });
    await S.index('corporate_branches', ['corporate_id', 'code'], { unique: true });
    await S.create('corporate_contacts', {
      id: S.id(), corporate_id: S.fk('corporate_customers').index(), branch_id: S.fk('corporate_branches').nullable().index(), name: S.string(120), designation: S.string(80).nullable(), email: S.string(190), phone: S.string(40).nullable(),
      department: S.string(80).nullable(), auth_level: S.string(16).def('Viewer'), permissions: S.json().nullable(), status: S.string(12).def('Active'), ...tail(),
    });
    await S.index('corporate_contacts', ['corporate_id', 'email'], { unique: true });
    await S.create('customer_kyc_records', {
      id: S.id(), customer_id: S.fk('customers').unique(), status: S.string(30).def('Not Submitted').index(), jurisdiction: S.string(60).nullable(), remarks: S.string(500).nullable(), data: S.json().nullable(),
      submitted_at: S.timestamp().nullable(), verified_by: S.string(120).nullable(), verified_at: S.timestamp().nullable(), expires_on: S.date().nullable(), ...tail(),
    });
    // One append-only history for requests, KYC, documents, credit and account-status changes (entity says which).
    await S.create('customer_audit_logs', {
      id: S.id(), customer_id: S.fk('customers').nullable().index(), entity: S.string(20).index(), entity_id: S.bigint().nullable(), action: S.string(60), from_status: S.string(40).nullable(), to_status: S.string(40).nullable(),
      remarks: S.string(500).nullable(), actor_id: S.bigint().nullable(), actor_name: S.string(120).nullable(), meta: S.json().nullable(), created_at: S.timestamp().nullable(),
    });
    await S.addColumns('customer_documents', {
      corporate_account_id: S.bigint().nullable(), doc_number: S.string(60).nullable(), issuing_authority: S.string(120).nullable(), issue_date: S.date().nullable(), remarks: S.string(500).nullable(),
      verified_by_name: S.string(120).nullable(), verified_at: S.timestamp().nullable(),
    });
    await S.addColumns('customer_addresses', { line2: S.string(190).nullable(), state: S.string(80).nullable(), postal_code: S.string(20).nullable() });
    await S.addColumns('credit_accounts', {
      currency: S.string(3).def('XAF'), requested_limit: S.decimal(16, 2).nullable(), requested_by: S.string(120).nullable(), approved_by: S.string(120).nullable(), approved_at: S.timestamp().nullable(), expires_on: S.date().nullable(),
      terms_type: S.string(20).nullable(), due_days: S.integer().def(30), billing_cycle: S.string(20).def('Monthly'), payment_method: S.string(30).nullable(), late_rules: S.string(255).nullable(), discount_pct: S.decimal(5, 2).def(0),
      restrict_bookings: S.boolean().def(true), alert_pct: S.integer().def(80), corporate_account_id: S.bigint().nullable(),
    });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.drop('customer_audit_logs', 'customer_kyc_records', 'corporate_contacts', 'corporate_branches', 'corporate_accounts', 'corporate_customers', 'individual_customers', 'customer_requests');
  },
};
