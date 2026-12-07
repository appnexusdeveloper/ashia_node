# Bookings & Requests: implementation report

**Scope:** Existing Express/EJS/SQLite/PostgreSQL application. Booking APIs follow the portal convention at `/admin/bookings-api`; the customer application uses its existing customer-scoped routes.

## 1. Files reviewed

Main files reviewed for this work: `package.json`, `scripts/test-isolated.js`, `src/routes/web.js`, `src/routes/bookingOps.js`, `src/controllers/WorkflowController.js`, `src/controllers/ScreenController.js`, `src/services/BookingOps.js`, `src/services/Workflow.js`, `src/services/ShipmentOps.js`, `src/support/BookingConfig.js`, `src/support/screens/Part2.js`, `src/models/Booking.js`, `src/models/Warehouse.js`, `src/views/screens/bookings.ejs`, `public/book/book.js`, `database/migrations/2026_12_14_000044_create_booking_operations.js`, and the booking, workflow, capture, and reference API tests.

## 2. Files created

- `docs/bookings-requests-final-report.md` — this report.

## 3. Files modified

- `src/services/BookingOps.js` — operational warehouse filtering and validation; warehouse names/status in booking detail data; PostgreSQL-compatible date expression for booking list filters.
- `src/controllers/WorkflowController.js` — the legacy booking approval URL delegates new bookings to `BookingOps` and does not create a shipment. Older validated customer-freight bookings are marked approved without creating a shipment; their linked shipment activates only after the customer accepts the priced quote.
- `src/support/screens/Part2.js` — removed sample booking customers, prices, and KPI figures from the old registry; registry entries now contain labels and descriptions only.
- `public/book/book.js` — optional operational pickup and destination warehouse selectors and warehouse display in address details.
- `tests/api/bookings_ops.test.js` — optional/operational warehouse integration coverage.
- `tests/api/workflow.test.js` — verifies legacy approval cannot skip the new gates and exercises confirmed bookings through the shipment lifecycle.
- `tests/api/capture.test.js`, `tests/api/reference.test.js` — align checks with the database-backed booking interface and whole-unit XAF display.

- `tests/api/masterdata.test.js` uses the workflow service for fixture shipment setup, preserving the portal approval and confirmation gates.
- `tests/api/oplogs.test.js` verifies webhook delivery from the modern booking approval workflow; `BookingOps.approve` dispatches the existing `BookingApproved` event.

## 4. Database tables and relationships

Migration `2026_12_14_000044_create_booking_operations.js` adds lifecycle and approval fields to `bookings`, then creates `booking_addresses`, `booking_cargo_details`, `booking_transport_requirements`, `booking_pricing`, `booking_documents`, `booking_status_history`, `booking_reviews`, `booking_approvals`, `booking_modifications`, and `booking_cancellations`. These reference existing customers, users, shipments, warehouses, transporters, vehicles, drivers and quotations where applicable. Invoices and payment records remain in their existing tables and are read from the linked shipment. The migration was already applied to the configured database before this turn; no migration or seed was run against that database during this work.

## 5. Frontend routes

The eight sidebar entries remain unchanged and render through `/admin/bookings/:screen`:

- `/admin/bookings/all-bookings`
- `/admin/bookings/create-booking`
- `/admin/bookings/booking-details`
- `/admin/bookings/booking-approval`
- `/admin/bookings/domestic-freight`
- `/admin/bookings/international-booking`
- `/admin/bookings/special-cargo`
- `/admin/bookings/booking-modification`

Booking detail pages use `/admin/bookings/booking-details/:id`; edit pages use `/admin/bookings/create-booking/:id/edit`. Missing IDs and genuinely invalid screens return 404.

## 6. API endpoints

All endpoints are mounted under `/admin/bookings-api`, protected by session authentication, CSRF for writes, portal access, and booking permissions.

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | Searchable, filterable, sorted, paginated booking list |
| POST | `/`, `/manual`, `/domestic`, `/international`, `/special-cargo` | Create through the common booking service |
| GET | `/reference`, `/customers`, `/customers/:cid`, `/fleet` | Dynamic form reference data |
| POST | `/price` | Price from tariff/quotation/manual inputs |
| GET | `/dashboard/statistics`, `/approval-dashboard`, `/pending-approval` | Database-derived dashboard and approval queues |
| GET | `/domestic`, `/international`, `/special-cargo`, `/modifications`, `/cancellations` | Category and request queues |
| GET | `/:id`, `/:id/review` | Booking detail and review data |
| PUT, PATCH | `/:id` | Edit an editable booking |
| DELETE | `/:id` | Delete drafts only |
| POST | `/:id/submit`, `/:id/review`, `/:id/request-information`, `/:id/send-for-approval` | Submission and review transitions |
| POST | `/:id/approve`, `/:id/reject`, `/:id/confirm`, `/:id/reference`, `/:id/close` | Decision and confirmation operations |
| POST | `/:id/shipment` | Create one shipment after confirmation |
| GET | `/:id/shipments`, `/:id/history`, `/:id/approval-history` | Linked shipment and audit history |
| GET, POST | `/:id/documents` | List and upload protected documents |
| POST | `/:id/documents/:docId/verify` | Verify or reject uploaded document |
| GET | `/:id/documents/:docId/file` | Authorized document download/view |
| GET, POST | `/:id/modifications` | View and submit a modification |
| POST | `/:id/modifications/:rid/approve`, `/:id/modifications/:rid/reject` | Decide a modification |
| GET | `/:id/cancellation`, `/:id/cancellation/quote` | View cancellation history and charge/refund estimate |
| POST | `/:id/cancellation`, `/:id/cancellation/approve`, `/:id/cancellation/reject`, `/:id/cancellation/refund` | Request/decide cancellation and record an actual refund reference |

Related shipment, customer, quotation, WMS, payment and notification APIs remain in their owning modules. The legacy `/admin/workflow/bookings/:booking/approve` route uses `BookingOps.approve` for new bookings and records only the staff decision for older validated customer-freight bookings. In the latter flow, customer quote acceptance is the explicit confirmation that activates its shipment.

## 7. Eight submenu behavior

All eight pages use the shared database-backed booking interface: dashboard and queue; nine-step manual wizard; booking detail/review tabs; approval queue; domestic filter/form; international exporter/importer, route and document rules; special-cargo permits/equipment/level-2 approval; modification/cancellation queue with history and refund handling.

## 8. Lifecycle

`Draft → Submitted → Under Review → Pending Approval → Approved → Confirmed → Shipment Created → Closed` with separate approval and payment statuses. Requests for more information return to review. Rejection does not create a shipment. Modification and cancellation requests retain prior values/status and require decisions. A confirmed booking creates at most one shipment; cancellation of a linked shipment must pass the shipment cancellation workflow. The older customer-freight flow treats acceptance of its priced quote as confirmation.

## 9. Integrations

- Customer selector searches actual active customer records and the existing customer app restricts customer bookings to the caller.
- Pricing uses the tariff engine or an approved quotation when selected; manual charges are explicit and versioned.
- Fleet references filter to active/verified resources; shipment assignment revalidates eligibility and availability.
- Confirmed bookings create a linked shipment visible in Shipments Management. Shipment assignment and status use `ShipmentOps` lifecycle checks.
- Pickup/destination warehouses are optional; only operational warehouses appear in selectors and selected links are stored on the booking address.
- Invoices and payments are read from existing shipment/billing records. The existing delivery workflow issues invoices; no fake payment/refund transactions are inserted.
- Required documents vary by booking type, transport mode, configured rules, and special cargo. Customer notifications are recorded through the existing notifier.

## 10. Functional testing

The dedicated booking suite covers validation, drafts, domestic/international/special workflows, pricing/quotations, approval levels, notifications, document verification, modification history, cancellation/refund handling, shipment linkage and role permissions. Route tests cover all eight menu paths, detail/edit routes, assets, invalid IDs and genuine 404s. The legacy shipment workflow test now exercises the current shipment lifecycle rather than direct shipment creation on approval.

## 11. API testing

The booking suite checks valid/invalid requests, missing fields, duplicate request keys, access control, invalid transitions, document validation, approval/rejection, duplicate shipment prevention, fleet eligibility, and cancellation/refund behavior. Tests run on throwaway SQLite databases. Fresh full-suite result: `npm.cmd test` — 162/162 passed, including the previously failing fleet, compliance/credit and webhook tests. The booking list query was also exercised read-only against the configured PostgreSQL database after fixing its DATE/text COALESCE type mismatch; it now passes for the modification picker status filters.

## 12. Route testing and browser coverage

Automated HTTP tests verify the booking pages and API routes and check static assets. Node syntax checks cover the booking client script. No browser binary or browser automation package is installed in this workspace, so a real click-through with browser console/network inspection was not available; browser rendering remains the one unverified test method.

## 13. Remaining issues and dependencies

- Browser-based visual and interaction testing requires a browser/automation runner that is not present here.
- The customer-facing booking APIs remain the existing customer app routes, which scope results to the authenticated customer; the portal API itself is staff/admin scoped.
- Invoice timing follows the existing delivery/billing workflow rather than issuing an invoice at booking submission. Refund settlement records a reference only after the payment channel confirms the transaction.
