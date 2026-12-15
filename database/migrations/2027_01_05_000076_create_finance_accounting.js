'use strict';
const schema = require('../schema');

/**
 * Finance & Accounting: double-entry general ledger + the finance workflow columns on the tables that already exist
 * (invoices, payments, expenses, transporter_payouts, driver_payouts). Agents/commissions reuse the International Agents tables.
 * Money is DECIMAL(18,2); every posted journal is balanced and immutable (reversals only).
 */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    const T = () => S.timestamps();
    const M = () => S.decimal(18, 2).def(0);

    await S.create('chart_of_accounts', {
      id: S.id(), code: S.string(20).unique(), name: S.string(120), type: S.string(20).index(), subtype: S.string(30).nullable().index(), parent_id: S.bigint().nullable(),
      description: S.string(255).nullable(), currency: S.string(3).nullable(), is_active: S.tinyint().def(1), is_system: S.tinyint().def(0), bank_account_id: S.bigint().nullable(), ...T(),
    });
    await S.create('financial_periods', { id: S.id(), code: S.string(10).unique(), start_date: S.date().index(), end_date: S.date(), status: S.string(10).def('open'), closed_by: S.bigint().nullable(), closed_at: S.timestamp().nullable(), ...T() });
    await S.create('fx_rates', { id: S.id(), currency: S.string(3).unique(), rate: S.decimal(18, 6), note: S.string(120).nullable(), updated_by: S.bigint().nullable(), ...T() });
    await S.create('journal_entries', {
      id: S.id(), number: S.string(24).unique(), posting_key: S.string(140).nullable().unique(), entry_date: S.date().index(), period_id: S.bigint().nullable().index(), memo: S.string(255).nullable(),
      source_type: S.string(40).nullable().index(), source_id: S.bigint().nullable(), status: S.string(10).def('posted').index(), currency: S.string(3).def('XAF'), fx_rate: S.decimal(18, 6).def(1),
      branch_id: S.bigint().nullable().index(), total_debit: M(), total_credit: M(), reversal_of: S.bigint().nullable(), reversed_by: S.bigint().nullable(), created_by: S.bigint().nullable(), posted_by: S.bigint().nullable(), posted_at: S.timestamp().nullable(), ...T(),
    });
    await S.create('journal_entry_lines', {
      id: S.id(), entry_id: S.fk('journal_entries').index(), line_no: S.integer().def(1), account_id: S.fk('chart_of_accounts').index(), debit: M(), credit: M(), txn_amount: M(), currency: S.string(3).nullable(),
      party_type: S.string(20).nullable(), party_id: S.bigint().nullable(), branch_id: S.bigint().nullable().index(), memo: S.string(255).nullable(), ...T(),
    });

    await S.create('finance_settings', { key: S.string(60).pk(), value: S.string(255), ...T() });
    await S.create('approval_policies', { id: S.id(), entity_type: S.string(30).index(), min_amount: M(), max_amount: S.decimal(18, 2).nullable(), approver_roles: S.string(200), require_separation: S.tinyint().def(1), is_active: S.tinyint().def(1), ...T() });
    await S.create('financial_approval_records', { id: S.id(), entity_type: S.string(30).index(), entity_id: S.bigint().index(), action: S.string(30), from_status: S.string(30).nullable(), to_status: S.string(30).nullable(), amount: S.decimal(18, 2).nullable(), user_id: S.bigint().nullable(), user_name: S.string(120).nullable(), remarks: S.string(500).nullable(), ...T() });
    await S.create('financial_audit_logs', { id: S.id(), entity: S.string(40).index(), entity_id: S.bigint().nullable(), action: S.string(40), details: S.text().nullable(), user_id: S.bigint().nullable(), user_name: S.string(120).nullable(), ...T() });
    await S.create('finance_notifications', { id: S.id(), type: S.string(40).index(), title: S.string(160), body: S.string(500).nullable(), audience: S.string(20).def('staff').index(), recipient_id: S.bigint().nullable().index(), ref: S.string(60).nullable(), read_at: S.timestamp().nullable(), ...T() });

    // revenue recognised from completed services (one record per billable service)
    await S.create('revenue_records', {
      id: S.id(), ref: S.string(24).unique(), source_key: S.string(60).unique(), customer_id: S.bigint().nullable().index(), booking_id: S.bigint().nullable().index(), shipment_id: S.bigint().nullable().index(), order_ref: S.string(40).nullable(),
      category: S.string(40).index(), service_type: S.string(40).nullable(), branch_id: S.bigint().nullable().index(), base_amount: M(), additional_charges: M(), discount: M(), taxes: M(), net_revenue: M(), total: M(),
      currency: S.string(3).def('XAF'), revenue_date: S.date().index(), status: S.string(12).def('Posted').index(), invoice_id: S.bigint().nullable().index(), journal_entry_id: S.bigint().nullable(), notes: S.string(255).nullable(), created_by: S.bigint().nullable(), ...T(),
    });

    // customer invoicing (extends the existing invoices / payments tables)
    await S.addColumns('invoices', {
      workflow_status: S.string(20).def('Issued').index(), subtotal: M(), discount_total: M(), tax_total: M(), additional_charges: M(), payment_terms: S.string(60).nullable(), billing_period: S.string(40).nullable(),
      notes: S.string(500).nullable(), revenue_id: S.bigint().nullable(), created_by: S.bigint().nullable(), approved_by: S.bigint().nullable(), approved_at: S.timestamp().nullable(), issued_at: S.timestamp().nullable(),
      sent_at: S.timestamp().nullable(), cancel_reason: S.string(255).nullable(), service_type: S.string(40).nullable(), pickup_location: S.string(120).nullable(), delivery_location: S.string(120).nullable(), is_legacy: S.tinyint().def(0),
    });
    await S.create('invoice_items', { id: S.id(), invoice_id: S.fk('invoices').index(), description: S.string(255), quantity: S.decimal(14, 3).def(1), unit_price: M(), tax_rate: S.decimal(6, 2).def(0), discount: M(), line_total: M(), ...T() });
    await S.create('credit_notes', { id: S.id(), number: S.string(24).unique(), kind: S.string(8).def('credit'), invoice_id: S.fk('invoices').index(), customer_id: S.bigint().index(), amount: M(), tax: M(), reason: S.string(255), status: S.string(20).def('Pending Approval').index(), currency: S.string(3).def('XAF'), created_by: S.bigint().nullable(), approved_by: S.bigint().nullable(), posted_at: S.timestamp().nullable(), ...T() });
    await S.addColumns('payments', { reference: S.string(60).nullable().index(), idempotency_key: S.string(80).nullable().unique(), bank_account_id: S.bigint().nullable(), received_by: S.bigint().nullable(), notes: S.string(255).nullable(), reversed_at: S.timestamp().nullable() });

    // outgoing/incoming money movements (the single source reconciliation matches against)
    await S.create('payment_transactions', {
      id: S.id(), reference: S.string(60).unique(), idempotency_key: S.string(80).nullable().unique(), direction: S.string(4).def('out').index(), payee_type: S.string(20).nullable().index(), payee_id: S.bigint().nullable(), payee_name: S.string(160).nullable(),
      ap_id: S.bigint().nullable().index(), source_type: S.string(30).nullable(), source_id: S.bigint().nullable(), amount: M(), currency: S.string(3).def('XAF'), method: S.string(30).nullable(), bank_account_id: S.bigint().nullable().index(),
      status: S.string(12).def('Completed').index(), paid_on: S.date().index(), proof_path: S.string(255).nullable(), notes: S.string(255).nullable(), journal_entry_id: S.bigint().nullable(), created_by: S.bigint().nullable(), branch_id: S.bigint().nullable(), ...T(),
    });
    await S.create('payment_webhook_events', { id: S.id(), provider: S.string(30), event_id: S.string(80).unique(), signature_ok: S.tinyint().def(0), event_type: S.string(40).nullable(), payload: S.text().nullable(), outcome: S.string(60).nullable(), ...T() });

    // payables: every approved obligation (transporter, driver, agent, vendor, expense) is exactly one row
    await S.create('accounts_payable', {
      id: S.id(), ref: S.string(24).unique(), payee_type: S.string(20).index(), payee_id: S.bigint().nullable().index(), payee_name: S.string(160), source_type: S.string(30).index(), source_id: S.bigint().nullable(), source_ref: S.string(60).nullable(),
      invoice_ref: S.string(60).nullable(), txn_ref: S.string(60).nullable(), invoice_date: S.date(), due_date: S.date().index(), total: M(), paid_amount: M(), currency: S.string(3).def('XAF'), status: S.string(16).def('Open').index(),
      scheduled_on: S.date().nullable(), branch_id: S.bigint().nullable().index(), journal_entry_id: S.bigint().nullable(), created_by: S.bigint().nullable(), verified_by: S.bigint().nullable(), approved_by: S.bigint().nullable(), notes: S.string(255).nullable(), ...T(),
    });
    await S.index('accounts_payable', ['source_type', 'source_id'], { unique: true, name: 'ap_source_unique' });
    await S.create('ar_reminders', { id: S.id(), invoice_id: S.fk('invoices').index(), customer_id: S.bigint().index(), channel: S.string(20).def('in_app'), note: S.string(255).nullable(), sent_by: S.bigint().nullable(), ...T() });

    // transporter settlements
    await S.addColumns('transporter_payouts', {
      agreed_amount: M(), additional_charges: M(), deductions: M(), penalties: M(), withholding: M(), net_payable: S.decimal(18, 2).nullable(), currency: S.string(3).def('XAF'), trip_ref: S.string(60).nullable(), branch_id: S.bigint().nullable(),
      verified_by: S.bigint().nullable(), verified_at: S.timestamp().nullable(), approved_at: S.timestamp().nullable(), scheduled_on: S.date().nullable(), paid_amount: M(), paid_on: S.date().nullable(), payment_ref: S.string(60).nullable(),
      proof_path: S.string(255).nullable(), hold_reason: S.string(255).nullable(), notes: S.string(500).nullable(), created_by: S.bigint().nullable(),
    });
    // driver payments
    await S.addColumns('driver_payouts', {
      period: S.string(30).nullable(), base_salary: M(), trip_allowance: M(), daily_allowance: M(), night_allowance: M(), food_allowance: M(), accommodation_allowance: M(), fuel_reimbursement: M(), other_allowance: M(),
      deductions: M(), advance_recovery: M(), net_payable: S.decimal(18, 2).nullable(), currency: S.string(3).def('XAF'), trip_ref: S.string(60).nullable(), shipment_ref: S.string(60).nullable(), branch_id: S.bigint().nullable(),
      verified_by: S.bigint().nullable(), verified_at: S.timestamp().nullable(), approved_at: S.timestamp().nullable(), paid_amount: M(), paid_on: S.date().nullable(), payment_ref: S.string(60).nullable(), proof_path: S.string(255).nullable(), notes: S.string(500).nullable(), created_by: S.bigint().nullable(),
    });
    await S.create('driver_advances', { id: S.id(), ref: S.string(24).unique(), driver_id: S.bigint().index(), amount: M(), recovered: M(), reason: S.string(255).nullable(), status: S.string(16).def('Pending').index(), created_by: S.bigint().nullable(), approved_by: S.bigint().nullable(), ...T() });

    // expenses
    await S.addColumns('expenses', {
      subcategory: S.string(60).nullable(), description: S.string(255).nullable(), department: S.string(60).nullable(), related_order: S.string(40).nullable(), related_shipment_id: S.bigint().nullable(), vehicle_id: S.bigint().nullable(), driver_id: S.bigint().nullable(),
      transporter_id: S.bigint().nullable(), vendor_id: S.bigint().nullable(), tax: M(), payment_method: S.string(30).nullable(), receipt_no: S.string(60).nullable(), verified_by: S.bigint().nullable(), verified_at: S.timestamp().nullable(),
      approved_at: S.timestamp().nullable(), rejection_reason: S.string(255).nullable(), paid_on: S.date().nullable(), payment_ref: S.string(60).nullable(), paid_amount: M(), reimbursable: S.tinyint().def(0),
    });
    await S.create('expense_attachments', { id: S.id(), expense_id: S.fk('expenses').index(), filename: S.string(160), path: S.string(255), mime: S.string(80).nullable(), size: S.integer().def(0), uploaded_by: S.bigint().nullable(), ...T() });

    // bank / mobile money
    await S.create('bank_accounts', {
      id: S.id(), kind: S.string(12).def('bank').index(), provider: S.string(80), account_name: S.string(160), account_number: S.string(40), account_type: S.string(30).nullable(), currency: S.string(3).def('XAF'), branch_id: S.bigint().nullable(),
      opening_balance: M(), opening_date: S.date().nullable(), status: S.string(12).def('Active'), gl_account_id: S.bigint().nullable(), created_by: S.bigint().nullable(), ...T(),
    });
    await S.create('bank_statement_imports', {
      id: S.id(), account_id: S.fk('bank_accounts').index(), period_start: S.date(), period_end: S.date(), opening_balance: M(), closing_balance: M(), file_name: S.string(160).nullable(), file_hash: S.string(64),
      row_count: S.integer().def(0), duplicates: S.integer().def(0), status: S.string(12).def('Imported'), imported_by: S.bigint().nullable(), ...T(),
    });
    await S.index('bank_statement_imports', ['account_id', 'file_hash'], { unique: true, name: 'bank_import_dupe' });
    await S.create('bank_statement_transactions', {
      id: S.id(), import_id: S.fk('bank_statement_imports').index(), account_id: S.bigint().index(), txn_date: S.date().index(), reference: S.string(80).nullable().index(), description: S.string(255).nullable(),
      debit: M(), credit: M(), balance: S.decimal(18, 2).nullable(), match_status: S.string(20).def('Unmatched').index(), matched_type: S.string(24).nullable(), matched_id: S.bigint().nullable(), notes: S.string(255).nullable(), ...T(),
    });
    await S.create('reconciliation_records', {
      id: S.id(), ref: S.string(24).unique(), account_id: S.fk('bank_accounts').index(), import_id: S.bigint().nullable(), period_start: S.date(), period_end: S.date(), opening_balance: M(), statement_closing: M(), book_closing: M(), difference: M(),
      status: S.string(14).def('In Progress').index(), notes: S.string(500).nullable(), created_by: S.bigint().nullable(), completed_by: S.bigint().nullable(), completed_at: S.timestamp().nullable(), ...T(),
    });
    await S.create('reconciliation_matches', {
      id: S.id(), txn_id: S.fk('bank_statement_transactions').index(), record_id: S.bigint().nullable().index(), action: S.string(10).def('match'), matched_type: S.string(24).nullable(), matched_id: S.bigint().nullable(), method: S.string(10).def('manual'),
      amount: M(), remarks: S.string(255).nullable(), user_id: S.bigint().nullable(), ...T(),
    });
  },
  async down({ context: qi }) {
    await schema(qi).drop('reconciliation_matches', 'reconciliation_records', 'bank_statement_transactions', 'bank_statement_imports', 'bank_accounts', 'expense_attachments', 'driver_advances', 'ar_reminders', 'accounts_payable',
      'payment_webhook_events', 'payment_transactions', 'credit_notes', 'invoice_items', 'revenue_records', 'finance_notifications', 'financial_audit_logs', 'financial_approval_records', 'approval_policies', 'finance_settings', 'journal_entry_lines', 'journal_entries', 'fx_rates', 'financial_periods', 'chart_of_accounts');
  },
};
