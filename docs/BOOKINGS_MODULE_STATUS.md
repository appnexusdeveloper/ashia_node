# Bookings & Requests Module: Status Report

**Overall: about 80% complete.** The backend, the pages and the dedicated booking test suite work. Three older tests in the full suite fail and are not yet investigated, the browser UI has not been exercised, and some spec items are open.

## Done and verified

### Database
- Migration: `database/migrations/2026_12_14_000044_create_booking_operations.js`
- Extends `bookings` with:
  - `booking_type`, `approval_status`, `payment_status`
  - `booking_reference`, `quotation_id`, `approval_level`, and others
- New child tables:
  - `booking_addresses`
  - `booking_cargo_details`
  - `booking_transport_requirements`
  - `booking_pricing` (versioned)
  - `booking_documents`
  - `booking_status_history`
  - `booking_reviews`
  - `booking_approvals`
  - `booking_modifications`
  - `booking_cancellations`
- It was applied to the configured database with `npm run migrate`. It only adds columns and tables.

### Backend
- `src/services/BookingOps.js`: the booking service.
- `src/support/BookingConfig.js`: reference data and business rules. These cover geography, ports, status transitions, approval levels, cancellation charges and document rules.
- `src/routes/bookingOps.js`: about 60 endpoints under `/admin/bookings-api`. The suggested `/api/bookings/*` paths are not mounted.
- Edits to `src/routes/web.js` and `src/controllers/ScreenController.js`.

### Frontend
- `src/views/screens/bookings.ejs`, `public/book/book.js` and `public/book/book.css`.
- All 8 submenus return 200. The detail and edit pages work, and invalid URLs return 404.

### Tests
- `tests/api/bookings_ops.test.js`: **13 of 13 pass** on the throwaway SQLite database.
- They cover:
  - routes and validation
  - drafts
  - the lifecycle through to a single shipment
  - rejection
  - documents
  - international document rules
  - special-cargo permit gating and level-2 approval
  - pricing from the tariff engine and quotations
  - modifications with preserved history
  - cancellation with shipment and refund handling
  - role permissions
  - customer notifications

## Not finished

1. **Full `npm test` result: 158 of 161 pass.** I have not yet checked whether I caused these three failures:
   - "bookings: load type, handling and offer codes; cancellations flow through"
   - "finance figures come from invoices, payouts and expenses"
   - "KPIs on previously blank screens equal database figures"
   - The likely cause is that I widened `bookings.status` and added columns that older code reads.
2. **The browser UI has not been exercised.** `book.js` passes a syntax check and the pages load. I have not clicked through the 9-step wizard, the modals or the tabs. Expect some UI bugs.
3. **Spec gaps:**
   - The existing `Workflow` approval endpoint still creates a shipment on approval, bypassing the new confirm and shipment gates.
   - The warehouse link is only a column. There is no UI or logic for it.
   - Invoices are only read. They are issued by the existing delivery listener, not by bookings.
   - The mock KPI numbers in `src/support/screens/Part2.js` were not removed.
   - A customer-scoped booking API was not built. The existing customer app API already scopes by customer.
4. **The final 13-section deliverables report has not been written.** It lists files inspected, created and modified, the tables, the routes and endpoints, the lifecycle, and the test reports.

## Next steps
1. Investigate the 3 failing tests and fix any regression I caused.
2. Click through every submenu in a browser and fix UI bugs.
3. Gate the legacy `Workflow` approve endpoint and clean up the mock KPIs.
4. Write the final deliverables report.
