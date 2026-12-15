# Finance & Accounting Module: Status Report

Written for: the project owner, as an honest progress report. It is not the final 29-point deliverable.

## Summary
The backend, admin API, mobile APIs and a first UI are written. Only part of it has been run. Tests have been executed once. The full suite has not been run, and the build has not been run.

## What exists

### Database
- Migration `database/migrations/2027_01_05_000076_create_finance_accounting.js`. It has been run on SQLite and applied cleanly.
- New tables:
  - Accounting: chart_of_accounts, financial_periods, fx_rates, journal_entries, journal_entry_lines, finance_settings
  - Approvals and audit: approval_policies, financial_approval_records, financial_audit_logs, finance_notifications
  - Revenue and invoicing: revenue_records, invoice_items, credit_notes
  - Payments: payment_transactions, payment_webhook_events, accounts_payable, ar_reminders
  - Drivers and expenses: driver_advances, expense_attachments
  - Bank: bank_accounts, bank_statement_imports, bank_statement_transactions, reconciliation_records, reconciliation_matches
- Added columns on invoices, payments, transporter_payouts, driver_payouts and expenses.

### Backend (`src/finance/`)
| File | Purpose |
|---|---|
| util.js | Money helpers (integer cents), SQL helpers, audit, notifications |
| Accounting.js | Chart of accounts, balanced and idempotent journals, period locks, reversals, FX |
| Perms.js | Permissions, role map, maker-checker and separation of duties, approval policies |
| Invoices.js | Revenue, invoice workflow, credit and debit notes, payments, AR, ageing, statements |
| Payables.js | AP, transporter and driver settlements, advances, expenses, agent wrappers |
| Sync.js | Moves legacy records (old payments, payouts, expenses, agent settlements) into the ledger |
| Bank.js | Statement import (CSV, XLSX, JSON), duplicate blocking, auto and manual match, reconciliation |
| Reports.js | P&L, balance sheet, trial balance, cash flow, profitability, dashboard, integrity check |
| Xlsx.js | Dependency-free xlsx and csv read and write |
| Pdf.js | Invoice, receipt, payment advice and report PDFs |

### Routes
- `src/routes/finance.js` has the 10 pages, detail pages and the `/admin/finance-api/*` API. It is mounted in `src/app.js`.
- `src/routes/financeMobile.js` has the following, mounted in `src/routes/api.js`, and the raw request body is now captured for signature checks:
  - `/api/v1/customer/finance/*`
  - `/api/v1/driver/finance/*`
  - `/api/v1/partner/finance/*`
  - `POST /api/v1/finance/webhooks/payments` (HMAC-SHA256 with `FINANCE_WEBHOOK_SECRET`, deduplicated on event id)

### UI
- `src/views/screens/finance.ejs` is one shared view for all 10 pages.
- `public/finance/finance.js` is a config-driven client. It provides KPI cards, tabs, search, paging, row actions with confirmation and reason prompts, and export links.
- **It is basic.** These are not built yet:
  - the new-invoice form
  - the payment form
  - the credit-note form
  - bank import upload
  - the report tabs (P&L, balance sheet and the rest)
  - charts

### Tests
- `tests/api/finance_module.test.js` has 5 tests: pages and 404, the invoice-to-payment flow, reports and integrity, webhook signature, and mobile isolation.

## What has actually been run
| Item | Result |
|---|---|
| `npm run migrate` | Passed |
| First run of `finance_module.test.js` | 3 passed, 2 failed |
| Fixes after that run | Two, listed below; **not confirmed** (the last command was interrupted) |
| Full `npm test` | **Not run** |
| `npm run build` | **Not run** |

The two failures in the first run:
1. `U.ins` in `src/finance/util.js` returned NaN on SQLite. It should read the row id from the result metadata (`meta.lastID`).
2. The test inserted a customer without the required `code`.

The fix for both was in the command that was interrupted. It may or may not have been written. Check `src/finance/util.js` and `tests/api/finance_module.test.js` before relying on it.

## Remaining work
1. Confirm or redo the two fixes, then re-run the finance test.
2. Run the full `npm test` to check for regressions in existing workflows.
3. Run `npm run build`.
4. Finish the UI: invoice, payment, credit-note, expense, settlement, advance and bank-import forms; report tabs; charts.
5. Add a periodic `Sync.run` timer at server start, disabled under test.
6. Add tests: transporter, driver and agent settlements, expenses, bank reconciliation, cross-driver and cross-transporter access, maker-checker with two users, and the period lock.
7. Write the final 29-point report once the above is verified.

## Known notes
- Branch scope uses `users.branch_id`.
- Customer payment initiation reuses the existing `/payments/intents`.
- The spec's `/api/v1/finance/*` paths map to `/admin/finance-api/*`.
- Set `FINANCE_WEBHOOK_SECRET` in `.env`, or the webhook returns 503.
- Whether a super admin can approve their own invoice (separation of duties) is untested. The test accepts either outcome.
