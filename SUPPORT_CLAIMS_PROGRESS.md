# Support & Claims Module — Final Report

## Existing state
The module already existed: migration `2027_01_20_000090`, `src/routes/supportDesk.js`, `src/services/support/*`, `public/support/*.js`. It extends `tickets`, `ticket_messages`, `complaints` and `claims`. It adds `support_activities`, `support_attachments`, `support_settings`, `support_sla_policies`, `support_refund_requests` and `support_escalations`. No duplicate tables or APIs were created.

## Changes made
| Area | Change |
|---|---|
| Subcategories | Dependent subcategory (datalist follows category) on all ticket forms. Stored as configurable JSON in `support_settings.subcategories`. New migration `2027_02_06_000106_support_subcategories.js` (additive, never overwrites). |
| Routes | `/admin/support/<screen>/create` redirects to the new-record form. `/<screen>/<id>/edit` redirects to the record. Non-numeric IDs and unknown screens still return 404. |
| Dependent lookups | Shipments, bookings and vehicles filter by selected transporter or driver. New `trips` lookup (dispatch = shipment + vehicle + driver). |
| Auto-fill | A trip fills shipment and vehicle. A driver fills their latest vehicle. A transporter fills the contact person. Changing the party clears dependent fields. |
| Categories | The spec's transporter, driver and complaint categories were added as a superset of the existing lists. Mobile-app codes are unchanged. Accident/Incident Reporting triggers the emergency flow. |
| Customer app API | Ticket creation accepts `description` as an alias of `message`. |
| Tests | Fixed stale assertions. Added a data fixture, because the test DB had no shipments, so claim tests were silently skipping. Added `tests/api/support_flow.test.js`. |

## Test results (isolated SQLite, `node scripts/test-isolated.js`)
All 14 tests across `support_flow`, `support_claims` and `customer_support` **pass**.

Covered:
- 8 screens render; bad IDs and unknown screens return 404; anonymous access is blocked.
- `/create` and `/edit` redirects.
- Dashboard: 21 KPIs, 13 charts, filters accepted.
- Customer app ticket → admin handling. Internal notes never reach the customer. Other customers get 404.
- Transporter and driver tickets: dependent lookups, trip → shipment/vehicle link, assign, priority, resolve, close, and an invalid shipment ID rejected.
- Complaint → investigate → propose → claim linked to the complaint.
- Claim → assign → investigate → verify (needs a document) → assess → submit → approve.
  - The submitter cannot approve (separation of duties).
  - A second approver can approve.
  - Reject needs a reason.
- Approval auto-creates one refund request. A duplicate request is blocked.
- Refund → submit, verify, approve → process → confirm payment.
  - Approval alone never marks the refund Paid.
  - Processing leaves it in "Processing".
  - Paid only after a payment reference is confirmed.
- Escalation: create at level 2, assign, resolve (root cause required), close, history.
- Auditor role is read-only. Exports to CSV and PDF work.

## Not verified / remaining
- **Browser check not done.** The UI was verified through its API and a script syntax check. Loading states, modals and visual layout were not opened in a browser.
- **Migration on real PostgreSQL not run.** It was only run on the throwaway SQLite DB used by tests. Run `npm run migrate` on staging first.
- **Full `npm test`:** a full run earlier showed 21 failures in other modules (driver/partner apps, bookings, dispatch, campaigns, KYC and others). None are in support tests. I did not investigate them. They overlap with your uncommitted changes in those areas.
- **Categories** are constants in code. Only subcategories, SLA, escalation levels and refund limits are configurable settings.
- **Status names:** the existing names (e.g. "Pending Customer Response") differ from the spec wording. They were kept because the mobile apps use them.
- **Attachment upload via multipart** is implemented but not exercised by tests. The tests insert attachment rows directly.
- **No real payment gateway.** Refunds use manual processing with a payment reference, never auto-paid.

## Manual configuration
Review SLA policies, escalation levels, refund approval limits and subcategories under Support settings.
