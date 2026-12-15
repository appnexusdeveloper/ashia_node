'use strict';
const schema = require('../schema');

/** International Agents: `agents` is the single master record; every child table keys on agents.id. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps(); const ag = () => S.fk('agents').index();
    await S.addColumns('agents', {
      application_id: S.string(24).nullable().unique(), legal_name: S.string(255).nullable(), trade_name: S.string(255).nullable(), reg_no: S.string(80).nullable(), company_type: S.string(60).nullable(),
      year_established: S.integer().nullable(), website: S.string(255).nullable(), address: S.string(255).nullable(), city: S.string(100).nullable(), state: S.string(100).nullable(), postal_code: S.string(20).nullable(),
      country_code: S.string(3).nullable(), tax_id: S.string(80).nullable(), description: S.text().nullable(), logo_path: S.string(255).nullable(), agent_type: S.string(40).nullable(),
      verification_status: S.string(30).def('Pending Verification'), services: S.text().nullable(), employees: S.integer().nullable(), branch_locations: S.text().nullable(), operating_hours: S.string(120).nullable(),
      languages: S.string(255).nullable(), payment_terms: S.string(120).nullable(), branch_id: S.bigint().nullable(), status_reason: S.string(300).nullable(),
    });
    await S.create('agent_applications', {
      id: S.id(), application_id: S.string(24).unique(), agent_id: S.fk('agents').nullable().index(), company_name: S.string(255), reg_no: S.string(80), country: S.string(80), status: S.string(40).def('Draft').index(),
      payload: S.text(), submitted_by: S.bigint().nullable(), reviewer_id: S.bigint().nullable(), remarks: S.string(1000).nullable(), rejection_reason: S.string(500).nullable(),
      reviewed_at: S.timestamp().nullable(), approved_at: S.timestamp().nullable(), ...T(),
    });
    await S.index('agent_applications', ['reg_no', 'country'], { name: 'agent_app_reg' });
    await S.create('agent_verification_rules', { id: S.id(), country: S.string(80).def('*'), service: S.string(40).def('*'), doc_type: S.string(60), required: S.boolean().def(true), ...T() });
    await S.create('agent_documents', {
      id: S.id(), application_id: S.fk('agent_applications').nullable().index(), agent_id: S.fk('agents').nullable().index(), doc_type: S.string(60), name: S.string(255), path: S.string(255), mime: S.string(80).nullable(), size: S.integer().def(0),
      status: S.string(16).def('Pending'), verified_by: S.bigint().nullable(), verified_at: S.timestamp().nullable(), note: S.string(300).nullable(), uploaded_by: S.bigint().nullable(), ...T(),
    });
    await S.create('agent_contacts', { id: S.id(), agent_id: ag(), name: S.string(120), designation: S.string(80).nullable(), department: S.string(80).nullable(), email: S.string(160).nullable(), phone: S.string(40).nullable(), alt_phone: S.string(40).nullable(), is_primary: S.boolean().def(false), is_emergency: S.boolean().def(false), status: S.string(16).def('Active'), ...T() });
    await S.create('agent_bank_accounts', {
      id: S.id(), agent_id: ag(), bank_name: S.string(160), holder: S.string(160), account_enc: S.text(), account_last4: S.string(8), country: S.string(80).nullable(), currency: S.string(3), swift: S.string(20).nullable(), iban_enc: S.text().nullable(), address: S.string(255).nullable(),
      status: S.string(24).def('Active'), pending_change: S.text().nullable(), requested_by: S.bigint().nullable(), authorized_by: S.bigint().nullable(), ...T(),
    });
    await S.create('agent_country_coverage', { id: S.id(), agent_id: ag(), country_id: S.fk('countries'), country: S.string(80), country_code: S.string(3).nullable(), region: S.string(80).nullable(), cities: S.string(500).nullable(), status: S.string(16).def('Active').index(), start_date: S.date(), end_date: S.date().nullable(), ...T() });
    await S.create('agent_route_coverage', {
      id: S.id(), agent_id: ag(), origin_country_id: S.fk('countries'), origin_city: S.string(100).nullable(), origin_location: S.string(120).nullable(), destination_country_id: S.fk('countries'), destination_city: S.string(100).nullable(), destination_location: S.string(120).nullable(),
      mode: S.string(20).index(), services: S.string(500), transit_days: S.integer().nullable(), status: S.string(16).def('Active').index(), ...T(),
    });
    await S.create('agent_agreements', {
      id: S.id(), ref: S.string(30).unique(), agent_id: ag(), commission_type: S.string(24), rate: S.decimal(12, 4).def(0), fixed_amount: S.decimal(14, 2).def(0), withholding_pct: S.decimal(6, 2).def(0), currency: S.string(3), service: S.string(40).nullable(), route_id: S.fk('agent_route_coverage').nullable(),
      start_date: S.date(), end_date: S.date().nullable(), payment_terms: S.string(120).nullable(), document_path: S.string(255).nullable(), approval_status: S.string(16).def('Draft').index(), approved_by: S.bigint().nullable(), supersedes_id: S.bigint().nullable(), created_by: S.bigint().nullable(), ...T(),
    });
    await S.create('agent_assignments', {
      id: S.id(), agent_id: ag(), shipment_id: S.fk('shipments').index(), booking_id: S.bigint().nullable(), freight_ref: S.string(40).nullable(), mode: S.string(20), service: S.string(40), origin_country_id: S.bigint(), destination_country_id: S.bigint(),
      route_id: S.bigint().nullable(), agreement_id: S.bigint().nullable(), handling_status: S.string(24).def('Assigned'), status: S.string(16).def('Active'), assigned_by: S.bigint().nullable(), ...T(),
    });
    await S.create('agent_commissions', {
      id: S.id(), ref: S.string(30).unique(), agent_id: ag(), shipment_id: S.fk('shipments'), assignment_id: S.bigint().nullable(), agreement_id: S.fk('agent_agreements'), freight_ref: S.string(40).nullable(), txn_amount: S.decimal(16, 2), txn_currency: S.string(3), fx_rate: S.decimal(14, 6).def(1), fx_source: S.string(80).nullable(),
      rate: S.decimal(12, 4), commission: S.decimal(16, 2), currency: S.string(3), withholding: S.decimal(16, 2).def(0), adjustment: S.decimal(16, 2).def(0), payable: S.decimal(16, 2), status: S.string(24).def('Calculated').index(), settlement_id: S.bigint().nullable().index(), txn_date: S.date(), created_by: S.bigint().nullable(), ...T(),
    });
    await S.index('agent_commissions', ['agent_id', 'shipment_id'], { name: 'agent_comm_unique', unique: true });
    await S.create('agent_settlements', {
      id: S.id(), ref: S.string(30).unique(), agent_id: ag(), period_start: S.date(), period_end: S.date(), txn_count: S.integer().def(0), total_commission: S.decimal(16, 2).def(0), adjustments: S.decimal(16, 2).def(0), deductions: S.decimal(16, 2).def(0), withholding: S.decimal(16, 2).def(0),
      net_payable: S.decimal(16, 2).def(0), paid: S.decimal(16, 2).def(0), currency: S.string(3), status: S.string(24).def('Pending Approval').index(), dispute_reason: S.string(500).nullable(), reconciled_at: S.timestamp().nullable(), approved_by: S.bigint().nullable(), created_by: S.bigint().nullable(), ...T(),
    });
    await S.create('agent_payments', { id: S.id(), settlement_id: S.fk('agent_settlements').index(), agent_id: ag(), amount: S.decimal(16, 2), currency: S.string(3), method: S.string(30), reference: S.string(80).unique(), paid_on: S.date(), recorded_by: S.bigint().nullable(), ...T() });
    await S.create('agent_audit_logs', { id: S.id(), agent_id: S.bigint().nullable().index(), entity: S.string(40), entity_id: S.bigint().nullable(), action: S.string(50), details: S.text().nullable(), user_id: S.bigint().nullable(), user_name: S.string(120).nullable(), ...T() });
    await S.create('agent_notifications', { id: S.id(), type: S.string(40).index(), title: S.string(160), body: S.string(500).nullable(), agent_id: S.bigint().nullable(), dedupe_key: S.string(120).nullable().unique(), read_at: S.timestamp().nullable(), ...T() });
    await S.addColumns('shipments', { agent_id: S.bigint().nullable().index() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('shipments', ['agent_id']);
    await S.drop('agent_notifications', 'agent_audit_logs', 'agent_payments', 'agent_settlements', 'agent_commissions', 'agent_assignments', 'agent_agreements', 'agent_route_coverage', 'agent_country_coverage', 'agent_bank_accounts', 'agent_contacts', 'agent_documents', 'agent_verification_rules', 'agent_applications');
  },
};
