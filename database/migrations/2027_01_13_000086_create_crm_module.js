'use strict';
const schema = require('../schema');

/** CRM & Marketing. Customers stay in `customers` (never duplicated); every crm_* row links to it by customer_id. */
const STAGES = [['New Opportunity', 10], ['Initial Contact', 20], ['Needs Assessment', 30], ['Qualified', 45], ['Proposal / Quotation Sent', 60], ['Negotiation', 75], ['Verbal Confirmation', 90], ['Won', 100], ['Lost', 0]];

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('crm_leads', {
      id: S.id(), number: S.string(24).unique(), lead_type: S.string(20).def('Company'), company: S.string(160).nullable(), contact_name: S.string(120), designation: S.string(80).nullable(),
      email: S.string(160).nullable().index(), phone: S.string(40).nullable().index(), alt_phone: S.string(40).nullable(), country: S.string(60).nullable(), state: S.string(80).nullable(), city: S.string(80).nullable(), address: S.string(255).nullable(),
      service: S.string(60).nullable(), scope: S.string(14).nullable(), freight_type: S.string(40).nullable(), origin: S.string(120).nullable(), destination: S.string(120).nullable(), cargo_category: S.string(80).nullable(),
      est_weight: S.decimal(14, 2).nullable(), est_volume: S.decimal(14, 2).nullable(), monthly_shipments: S.integer().nullable(), est_value: S.decimal(14, 2).nullable(), start_date: S.date().nullable(), requirements: S.text().nullable(),
      source: S.string(40).def('Other').index(), campaign_id: S.bigint().nullable().index(), owner_id: S.bigint().nullable().index(), branch_id: S.bigint().nullable().index(), priority: S.string(10).def('Medium'),
      status: S.string(20).def('New').index(), followup_date: S.date().nullable(), notes: S.text().nullable(), customer_id: S.bigint().nullable().index(), opportunity_id: S.bigint().nullable(), dedupe_key: S.string(64).nullable().index(),
      lost_reason: S.string(255).nullable(), created_by: S.bigint().nullable(), ...T(), ...S.softDeletes(),
    });
    await S.create('crm_stages', { id: S.id(), name: S.string(60).unique(), position: S.integer(), probability: S.integer().def(0), is_won: S.boolean().def(false), is_lost: S.boolean().def(false), active: S.boolean().def(true), ...T() });
    await S.create('crm_opportunities', {
      id: S.id(), number: S.string(24).unique(), name: S.string(160), lead_id: S.bigint().nullable().index(), customer_id: S.bigint().nullable().index(), company: S.string(160).nullable(), contact_name: S.string(120).nullable(),
      owner_id: S.bigint().nullable().index(), branch_id: S.bigint().nullable().index(), service: S.string(60).nullable(), scope: S.string(14).nullable(), volume: S.string(60).nullable(), monthly_shipments: S.integer().nullable(),
      value: S.decimal(14, 2).def(0), currency: S.string(3).def('XAF'), probability: S.integer().def(10), stage_id: S.bigint().index(), close_date: S.date().nullable(), start_date: S.date().nullable(), competitor: S.string(160).nullable(),
      quotation_id: S.bigint().nullable().index(), contract_ref: S.string(60).nullable(), booking_id: S.bigint().nullable(), status: S.string(10).def('Open').index(), lost_reason: S.string(255).nullable(), notes: S.text().nullable(), closed_at: S.timestamp().nullable(), created_by: S.bigint().nullable(), ...T(), ...S.softDeletes(),
    });
    await S.create('crm_activities', { // lead / opportunity / account history, calls, meetings, emails, notes and follow-ups
      id: S.id(), entity: S.string(14).index(), entity_id: S.bigint().index(), kind: S.string(24), subject: S.string(200).nullable(), body: S.text().nullable(), due_at: S.timestamp().nullable().index(), done_at: S.timestamp().nullable(),
      meta: S.json().nullable(), user_id: S.bigint().nullable(), ...T(),
    });
    await S.create('crm_accounts', {
      id: S.id(), number: S.string(24).unique(), customer_id: S.bigint().unique(), reg_number: S.string(60).nullable(), industry: S.string(80).nullable(), category: S.string(40).nullable(), billing_address: S.string(255).nullable(),
      manager_id: S.bigint().nullable().index(), branch_id: S.bigint().nullable().index(), status: S.string(20).def('Active').index(), customer_since: S.date().nullable(), contract_ref: S.string(60).nullable(), renewal_date: S.date().nullable(), credit_ref: S.string(60).nullable(), notes: S.text().nullable(), ...T(),
    });
    await S.create('crm_contacts', { id: S.id(), account_id: S.bigint().index(), name: S.string(120), designation: S.string(80).nullable(), department: S.string(80).nullable(), email: S.string(160).nullable(), phone: S.string(40).nullable(), type: S.string(30).def('General'), is_primary: S.boolean().def(false), channel: S.string(10).def('Email'), ...T() });
    await S.create('crm_offers', {
      id: S.id(), number: S.string(24).unique(), name: S.string(160), description: S.text().nullable(), code: S.string(30).unique(), offer_type: S.string(30).def('Seasonal'), discount_type: S.string(20).def('Percentage'), discount_value: S.decimal(14, 2),
      min_amount: S.decimal(14, 2).def(0), max_discount: S.decimal(14, 2).nullable(), services: S.json().nullable(), modes: S.json().nullable(), scope: S.string(14).def('Both'), customer_types: S.json().nullable(), customer_ids: S.json().nullable(), locations: S.json().nullable(),
      starts_on: S.date(), ends_on: S.date(), usage_limit: S.integer().nullable(), per_customer_limit: S.integer().def(1), min_shipments: S.integer().nullable(), currency: S.string(3).def('XAF'),
      approval: S.string(12).def('Draft').index(), status: S.string(12).def('Draft').index(), used: S.integer().def(0), approved_by: S.bigint().nullable(), created_by: S.bigint().nullable(), ...T(),
    });
    await S.create('crm_redemptions', { id: S.id(), offer_id: S.bigint().index(), customer_id: S.bigint().index(), ref_type: S.string(14), ref_id: S.bigint(), ref_no: S.string(30).nullable(), base_amount: S.decimal(14, 2), discount: S.decimal(14, 2), final_amount: S.decimal(14, 2), ...T() });
    await S.index('crm_redemptions', ['ref_type', 'ref_id'], { unique: true, name: 'crm_redemptions_ref_unique' }); // one discount per quote/booking
    await S.create('crm_mkt_campaigns', {
      id: S.id(), number: S.string(24).unique(), name: S.string(160), type: S.string(40), description: S.text().nullable(), segment: S.json().nullable(), target_service: S.string(60).nullable(), source: S.string(40).def('Marketing Campaign'), objective: S.string(255).nullable(),
      starts_on: S.date().nullable(), ends_on: S.date().nullable(), budget: S.decimal(14, 2).def(0), cost: S.decimal(14, 2).def(0), expected_leads: S.integer().def(0), expected_conversions: S.integer().def(0), offer_id: S.bigint().nullable(), channels: S.json().nullable(),
      owner_id: S.bigint().nullable(), branch_id: S.bigint().nullable(), status: S.string(12).def('Draft').index(), created_by: S.bigint().nullable(), ...T(),
    });
    await S.create('crm_templates', { id: S.id(), number: S.string(24).unique(), name: S.string(120), category: S.string(40), channel: S.string(8).index(), subject: S.string(200).nullable(), body: S.text(), language: S.string(5).def('en'), variables: S.json().nullable(), status: S.string(10).def('Draft').index(), approval: S.string(10).def('Pending'), version: S.integer().def(1), created_by: S.bigint().nullable(), updated_by: S.bigint().nullable(), ...T() });
    await S.create('crm_template_versions', { id: S.id(), template_id: S.bigint().index(), version: S.integer(), subject: S.string(200).nullable(), body: S.text(), changed_by: S.bigint().nullable(), ...T() });
    await S.create('crm_comm_campaigns', {
      id: S.id(), number: S.string(24).unique(), name: S.string(160), type: S.string(20).def('Promotional'), channel: S.string(8).index(), segment: S.json().nullable(), template_id: S.bigint().nullable(), subject: S.string(200).nullable(), body: S.text().nullable(), sender: S.string(120).nullable(),
      mkt_campaign_id: S.bigint().nullable().index(), scheduled_at: S.timestamp().nullable().index(), timezone: S.string(40).def('Africa/Douala'), owner_id: S.bigint().nullable(), status: S.string(12).def('Draft').index(), total: S.integer().def(0), run_token: S.string(40).nullable(), started_at: S.timestamp().nullable(), finished_at: S.timestamp().nullable(), created_by: S.bigint().nullable(), ...T(),
    });
    await S.create('crm_comm_logs', {
      id: S.id(), number: S.string(24).unique(), customer_id: S.bigint().nullable().index(), contact_ref: S.string(160).nullable(), campaign_id: S.bigint().nullable().index(), mkt_campaign_id: S.bigint().nullable(), template_id: S.bigint().nullable(), channel: S.string(8).index(),
      kind: S.string(14).def('Promotional'), subject: S.string(200).nullable(), body: S.text(), status: S.string(12).def('Queued').index(), provider_ref: S.string(120).nullable().index(), failure: S.string(255).nullable(), opened_at: S.timestamp().nullable(), clicked_at: S.timestamp().nullable(),
      consent: S.string(80).nullable(), idem_key: S.string(80).nullable().unique(), sent_at: S.timestamp().nullable(), attempts: S.integer().def(0), ...T(),
    });
    await S.create('crm_preferences', { id: S.id(), customer_id: S.bigint().unique(), promo_email: S.boolean().def(false), promo_sms: S.boolean().def(false), promo_push: S.boolean().def(false), consent_source: S.string(40).nullable(), consent_at: S.timestamp().nullable(), unsubscribed_at: S.timestamp().nullable(), ...T() }); // transactional messages are never gated by these
    await S.create('crm_suppressions', { id: S.id(), channel: S.string(8), address: S.string(160), reason: S.string(40).def('Opt-out'), customer_id: S.bigint().nullable(), ...T() });
    await S.index('crm_suppressions', ['channel', 'address'], { unique: true, name: 'crm_suppr_unique' });
    await S.create('crm_audit', { id: S.id(), user_id: S.bigint().nullable(), action: S.string(60).index(), entity: S.string(20), entity_id: S.bigint().nullable(), detail: S.json().nullable(), ip: S.string(45).nullable(), ...T() });
    const t = new Date();
    await qi.bulkInsert('crm_stages', STAGES.map(([name, p], i) => ({ name, position: i + 1, probability: p, is_won: name === 'Won', is_lost: name === 'Lost', active: true, created_at: t, updated_at: t })));
  },
  async down({ context: qi }) {
    for (const n of ['audit', 'suppressions', 'preferences', 'comm_logs', 'comm_campaigns', 'template_versions', 'templates', 'mkt_campaigns', 'redemptions', 'offers', 'contacts', 'accounts', 'activities', 'opportunities', 'stages', 'leads']) await qi.dropTable('crm_' + n);
  },
};
