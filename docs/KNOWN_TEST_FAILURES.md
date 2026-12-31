# Known test failures (29 December 2026)

These 100 tests fail on both the old code (522f91e) and the new release. To be fixed after this release.
Compared by test name, on copies without storage/, PDFs and reference screenshots. Causes are not yet investigated.

- 18-19 currency rule and freight-type components: INR domestic, USD international air, no silent switch
- 6-12 draft is invisible; finalize sends one numbered quotation; customer sees the full breakdown and accepts
- A26/A28/A30: documents, KYC submit sync, admin verify/reject/purge, approval
- A5-A8: generic booking endpoints share one stage, plane icon, creation event, UTC timeline
- B1: partner wallet, payout credit, refund to wallet
- B1: payment gate blocks approve / shipment until paid or on credit
- B1: wallet - balance, ledger, admin credit/debit, test top-up, pay from wallet, refund
- EXPORT: agricultural sea FCL with container allocation, loading, export + destination customs
- IE2: customs declaration - direction match, items, versions, lock after submit, customs activity
- IE2: documents - metadata, expiry, replace/version history, generation
- IE2: freight bookings are mode-specific, de-duplicated and sync to the order on confirmation
- IE2: legacy rules show Active; shipment detail links warehouse/dispatch/payments/freight
- IE2: staff creates an export order; duplicate sales order refs blocked; goods + totals
- IE3: customer-scoped API exposes only the customer own orders and shipments
- IE3: payments are only linked when verified; warehouse handover and dispatch link use existing workflows
- IE3: submit / approve / reject endpoints use the strict stage engine
- IE3: transit declaration against a real transit record
- IE: customs clearance cannot be Cleared without evidence
- IE: international transit entry/exit rules, timeline and shipments overview
- IE: pages render, access control, 404 for invalid
- IE: setup an approved import order with a shipment
- IMPORT: create FMCG/electronics/car orders, docs, verification gate, quotation, full lifecycle
- N'Djamena to Moundou fixed price creates one customer-payable invoice
- SMS campaigns send through the configured gateway and every attempt is logged
- Transporter app contract: field aliases, alert statuses, TRANSPORTER_ASSIGNED without payment gate, 422 when bidding is closed
- UNREGISTERED token is switched off automatically
- acceptance, verified payment idempotency, trip and payout lifecycle
- admin UI uses translations, fallback and RTL direction
- admin answers a counter-offer: list shows it, accept sets the quote to the offer, reject keeps the price
- admin approves/rejects transporter submissions with real effects
- admin hides the derived weight of quote-only bookings (quote list and bookings list)
- admin notification bell lists quote requests, parcel and warehouse bookings and payments with links
- admin page: key saved from the portal, status shown, screen renders
- admin sees the quote request with its booking and prices it
- admin selects a HIGHER offer: atomic, idempotent, others NOT_SELECTED, assigned to the original booking
- admin test push reports per device; logout stops pushes
- app section keys heavy / specialized / bulk are accepted and validated
- approval never alerts transporters; bid is blocked until the customer accepts the quotation
- auth rules, onboarding, KYC, payout accounts
- availability, vehicle, dashboard
- awarded job lifecycle with state guards
- back-office review: decisions have real effects on the driver
- booking quote block with amount, ISO valid_until, requires_quote until accepted, balanced line items
- bookings: load type, handling and offer codes; cancellations flow through
- bulk: request then bulk section (no weight sent) submits with derived cargo
- comparison highlights the lowest total but selects nothing
- contracts: validation, lifecycle, special rate takes precedence, discount never doubled, expired/suspended ignored, versions kept, document
- create + publish: 90 km default, only eligible transporters (vehicle, status, radius), no duplicate bid
- customer status fields, failed payment and payment-status
- customer: profile, bookings, shipments, invoices are scoped to the caller
- declared value adds insurance; facilities and express add lines
- department headcount drives vacancies
- draft photos/documents, booking PDF, shipment documents, share links
- draft wizard: validation, ownership, review gating, submit creates a Submitted booking
- driver_type: validate, store, default, list, and lock against the Driver app
- earnings, settlements, invoices, reports
- event push: notification + data payload via FCM v1, with the in-app record
- failed and successful sign-ins are recorded
- fleet and drivers
- fleet map: positions, depots, geofence events, load coordinates
- gate on by default: accept -> invoice exists -> approve blocked -> pay from wallet -> approve allowed
- global operations: exceptions are validated; delayed, at-risk and live lists come from real shipments
- hazardous: compliance documents upload (own route and /documents) count toward the hazardous rule
- integrations: customs gateway submit + webhook, email + SMS channels (local stub servers)
- live-location returns the same latest fix as fleet positions
- logout by device token, currency on loads, job_id
- lookup endpoints for forms
- main_driver_id + activation_blockers in driver payloads
- manual pricing: quote request is created, priced by staff, accepted, paid -> booking Confirmed
- marketplace: browse, watch, bid, negotiate, award
- master data pages render and routes work end-to-end
- outbound e-mail is logged and feeds the channels dashboard
- ownership isolation, money, messaging, support, settings, security
- partner registration, address phones and vehicle compliance follow app contract
- payments: methods, intent validation, duplicate guard, retry and receipt rules
- payments: mode flag, mobile-money payer validation, card / bank responses
- project_heavy / hazardous / bulk: sections, validation, quote request on submit, admin Service Details
- push_enabled=false suppresses push but keeps the in-app record
- quotations: customer request from the app, rejection, new revision supersedes, expiry, specialized needs a super admin, tampering
- quotations: generate -> submit -> approve -> send -> customer accepts -> booking; approvals, revisions, locks, PDF, security
- quote accepted: history, customer status text and stage
- quote options: the quoted price is an option, staff alternatives are added, selecting one accepts it
- quote status on booking, negotiation events (offer/sender, no derived kg), VAT from rate
- quote-only booking detail: real entered values, no derived kg/vehicle, total null until priced
- reference screens start empty (no demo rows) and KPIs follow user entries
- rules by type, verification queue, push-ready decisions and activation
- same-state booking gets CGST + SGST
- screens: all 9 pricing routes render, detail/create pages work, invalid ones are real 404s, anonymous is blocked
- security: role permissions on tariffs, contracts, approval; no-module users are denied
- statistics, announcements, refunds, dispute, confirm, policy, approval
- support, messaging, team, settings, security, sync, audit
- system settings: validation, audit, reset, sensitive, enforced booking rule via HTTP
- tax rules: effective-date lookup, overlap rejected, document rules scoped
- tickets: linked to customer & shipment; dashboard KPIs come from the database
- tiered cancellation fee by stage; unpaid = 0; delivered not allowed
- token storage: upsert, no duplicates, refreshed token replaces old, status active
- tracking links give open rate and conversions; push goes through its gateway
- transporter views: location, alerts meta, repeated viewed, redistribute does not re-alert
- trip lifecycle with state guards
- unsupported routes and zero-price tariffs never create a booking

## Run of 30 December 2026
538 tests: 435 passed, 103 failed. 99 of the failures are in the list above. The other 4 also fail on 522f91e and 7dc15d7:

* login + 2FA + every portal screen renders (`master/push-notifications` returns 500, from `push-admin.ejs:55`)
* A. receive 100, reserve 40, dispatch 25 (`wms_integrity.test.js:27`, hook error)
* B. dispatch beyond available stock and concurrent reservations never oversell (same hook)
* C. transfer, adjustment, damaged and expired stock stay consistent (same hook)

One listed test no longer appears among the failures: tickets: linked to customer & shipment; dashboard KPIs come from the database.

## Run of 31 December 2026 (uncommitted working copy)
584 tests: 575 passed, 9 failed. All 13 tests in the two failing files passed when those files were run on their own.

* 8 in `quote_workflow.test.js`: the server answered 503 `SERVER_BUSY` during a slow run (35 minutes)
* 1 in `capture.test.js`: SMS campaigns (1 message received where 2 were expected)

The lists above are from earlier runs and are out of date.
