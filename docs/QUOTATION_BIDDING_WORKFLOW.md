# Quotation → Transporter Bidding Workflow

Implements `ASHIA_Complete_Quotation_and_Bidding_Workflow.pdf`. Code: `src/services/Bidding.js` (new), hooks in `src/services/SmartAlert.js`, admin API in `src/routes/smartAlert.js`, transporter API in `src/routes/partner.js`, admin UI in `public/book/book.js` (`bidCard`), migration `2027_03_23_000142_create_transporter_bids.js`, tests `tests/api/bidding.test.js`.

## 1. Gap analysis (what existed → what changed)

| Existing | Problem vs. the PDF | Change |
|---|---|---|
| Booking approval called `SmartAlert.distributeAfterApproval` → transporters alerted immediately | Transporters must **never** be told before the customer accepts a quotation | Approval no longer alerts when `bidding_required=1` (default). Legacy behaviour = set it to `0`. |
| Transporters could **accept** a booking first-come (`/partner/smart/bookings/:id/accept`) | Admin must select; lowest ≠ winner | `acceptBooking` returns 409 while bidding is on. |
| Admin priced *after* transporter quotes, customer accepted *after* | Order is reversed | Customer quotation (`quotations`, versions via `revision/parent_id`) is accepted first; bid is a separate object. |
| Radius default 70 km | 90 km default | `transporter_bids.radius_km` defaults to 90 (`bid_radius_km` setting). Never auto-expands. |
| Eligibility: active + KYC + location + radius | Also vehicle category/capacity/availability/documents | `SmartAlert.vehicleGate` (verified, Available/Active, insurance/fitness/permit not expired, not committed to another trip on the pickup day, `payload_kg`/`max_load_kg` ≥ bid capacity, type match). |
| Selecting a quote = admin prices + customer re-accepts | Selection must auto-assign | `Bidding.select` is one DB transaction → assignment on the original booking. |

Reused: `booking_distributions` (= bid publication, now with `bid_id`), `booking_distribution_recipients` (= bid invites; unique per transporter/distribution, dedupes alerts), `smart_quotations` (= transporter quotations), `booking_offers` (= transporter assignment, customer price, payout, margin), `booking_status_history` (kind `bid`), `quotations` (= customer quotation versions), `partner_records` + `Push` (notifications/logs), `Dispatch.autoAssignForBooking`.

## 2. Flow and statuses

`PENDING_ADMIN_REVIEW → CUSTOMER_QUOTATION_SENT → CUSTOMER_QUOTATION_ACCEPTED | CUSTOMER_QUOTATION_REJECTED → BID_CREATED → BID_OPEN → TRANSPORTER_QUOTATION_SUBMITTED → BID_CLOSED → TRANSPORTER_SELECTED → TRANSPORTER_ASSIGNED → DRIVER_ASSIGNED → DRIVER_ACCEPTED → PRE_TRIP_INSPECTION → IN_TRANSIT → PICKUP_COMPLETED → DELIVERY_COMPLETED → COMPLETED`, plus `NO_ELIGIBLE_TRANSPORTERS`, `BID_FAILED`, `BID_CANCELLED`, `CANCELLED`.

* The booking lifecycle is **derived** (`Bidding.lifecycle`) from the customer quotation, the latest bid and `booking_offers`, so it cannot drift. Every action is also written to `booking_status_history` (`kind='bid'`).
* Bid transitions are defined in one place: `Bidding.TRANSITIONS`. After assignment the existing trip workflow (`booking_offers.booking_status`: payment → vehicle/driver → inspection → trip → POD → completion) is untouched.
* Customer price vs transporter price: transporter prices are returned only by admin endpoints (`/admin/smart-alert-api/bids/*`). The transporter bid view returns only the transporter's own quotation; customer APIs are unchanged and never expose payout/margin.

## 3. Database changes (migration 000142, additive, reversible)

* `transporter_bids` (booking, seq, status, radius_km=90, quote_deadline, vehicle_type, min_capacity_kg, requirements, distribution_id, selected_quotation_id/transporter_id/at/by, published_at/closed_at); unique `(booking_id, seq)`.
* `booking_distributions.bid_id`.
* `smart_quotations`: `bid_id, additional_charges, total, earliest_pickup_at, delivery_hours, vehicle_details, comments, version, submitted_at`.
* `smart_quotation_versions` (every submit/edit snapshot).
* New settings in `smart_alert_settings`: `bidding_required` (1), `bid_radius_km` (90), `bid_quote_hours` (24), `bid_allow_edit` (1), `bid_allow_withdraw` (1).

## 4. API

Admin (`/admin/smart-alert-api`, session + CSRF + `bookings` permission):

| Method & path | Purpose |
|---|---|
| `GET /bookings/:id/bid` | lifecycle, customer quotation versions/acceptance, latest bid, `can_create_bid` + reason |
| `GET /bookings/:id/lifecycle` · `/customer-quotations` | derived status + history · quotation versions |
| `POST /bookings/:id/bids` `{radius_km?, quote_hours?|quote_deadline?, vehicle_type?, min_capacity_kg?, special_requirements?, notes?, publish?}` | create (409 unless customer accepted; one active bid per booking) |
| `POST /bids/:bid/publish` · `/extend-radius` `{radius_km?, quote_hours?}` | publish / widen + republish (already-alerted transporters are not re-alerted) |
| `GET /bids` · `/bids/:bid` · `/bids/:bid/comparison` | list · detail · comparison (lowest highlighted, `margin_if_selected`) |
| `POST /bids/:bid/select` `{quotation_id, note?, exception_reason?}` | atomic selection + automatic assignment; idempotent |
| `POST /bids/:bid/cancel` `{reason}` · `POST /bookings/:id/rebid` `{reason}` | cancel · release assigned transporter before pickup and re-bid |
| `GET/PUT /bidding/settings` | the settings above |

Transporter (`/partner/smart/...`): existing `GET /alerts`, `GET /bookings/:id`, `POST|DELETE /bookings/:id/quotation`; quotation body now also accepts `additional_charges, earliest_pickup_at, delivery_hours, vehicle_details, comments`. New `GET /partner/smart/bookings/:id/bid` → bid terms, deadline, `can_submit/can_edit/can_withdraw`, own quotation, result (`SELECTED`/`NOT_SELECTED`). `PUT /alerts/:id/viewed` acknowledges/dismisses the alert.

### Transporter app contract

* `POST /partner/smart/bookings/:id/quotation` body: `amount`, `additional_charges`, `earliest_pickup_at` (alias `earliest_pickup`), `delivery_hours` or `eta_days`, `vehicle_details`, `vehicle_capacity`, `comments` (alias `terms`). `total` is computed server-side; a sent `total` is ignored. Closed/late bid returns **422 `Bidding closed`** (`code: BIDDING_CLOSED`).
* `GET /partner/smart/bookings/:id/bid` returns `bid_status`, `deadline`/`bid_deadline`/`quote_deadline`, `radius_km`, `distance_km`, `can_submit/can_edit/can_withdraw`, `result`, and only the caller's `my_quotation` (`amount, additional_charges, total, vehicle_details, vehicle_capacity, earliest_pickup, eta_days, terms`).
* `GET /partner/smart/alerts` lists only invited bids. Statuses: `SENT, VIEWED, QUOTED, SELECTED, NOT_SELECTED, BID_CLOSED, EXPIRED, CANCELLED, WITHDRAWN`.
* On selection the booking is `TRANSPORTER_ASSIGNED` (`acceptance_source='admin_bid'`), the first step of the trip flow (same position as `CONFIRMED`) with no customer-payment gate. `POST .../trip` and the pre-trip inspection work unpaid, and a later payment does not reset the status. `PUT .../assignment` only changes vehicle/driver after the driver is assigned.
* Push: selected transporter gets `quotation_selected`; the others get `quotation_rejected` plus a silent refresh, and their alert rows become `NOT_SELECTED`.
* **116:** once a transporter is selected (or accepts), the other alerted transporters still see the booking in `GET /partner/smart/alerts` and `GET /partner/smart/bookings/{id}` with `taken_by_other: true`, `status: "NOT_SELECTED"`. Street addresses, map points, notes, access details and photos are `null` / empty; the winner and any price other than their own quotation are never sent. A new or edited quotation returns **409** `Booking already taken`. A silent `booking_taken` push (`action: refresh_alerts`) is sent. `GET /partner/smart/summary` counts these as `closed`, and they are not counted as unread.

## 5. Reliability rules implemented

* Select = one transaction with compare-and-set on the bid row (`UPDATE … WHERE status IN ('BID_OPEN','BID_CLOSED') RETURNING id`): two admins → one wins, the other gets 409; retry with the same quotation returns `already: true` without a second assignment.
* Revalidated at selection: bid state, customer acceptance, booking not cancelled, no existing assignment, transporter active + KYC, a suitable vehicle still available, margin guard (exception reason required if the cost exceeds the customer price net of tax).
* Late submissions rejected server-side; `expireBids()` (run by the existing scheduler/`expireDue`) closes bids: `BID_CLOSED` (offers) or `BID_FAILED` (none) and alerts admins.
* One active quotation per transporter per bid (unique `(booking_id, transporter_id)`); edits/withdrawals only while `BID_OPEN` and before the deadline, per `bid_allow_edit/withdraw`.
* Notifications: in-app `partner_records` + push; one alert per transporter/bid pair (unique recipient row, prior status carried across republish); Android/iOS delivery depends on OS permissions/battery settings — no audible alarm is promised.

## 6. Tests and known limitations

`node scripts/test-isolated.js tests/api/bidding.test.js` → 13/13 pass (acceptance gate, rejection/revision, 90 km + vehicle eligibility, dedupe, widening, privacy, edit/withdraw/duplicate, deadline, lowest-vs-higher selection, concurrent admins, idempotent retry, no-eligible/republish/cancel).

* `tests/api/smart_alert.test.js` now switches `bidding_required` off for its own run (it covers the legacy flow). Three of its later tests fail for reasons independent of this work (the driver duty gate `requireOnDuty` in `advanceTrip`, committed earlier, is not satisfied by that test).
* Not built here: Customer/Transporter/Driver **mobile app** UI (this repo is the admin portal + backend; the APIs above are what the apps consume); a customer-facing push for "quotation sent" reuses the existing quotation notifications.
* Pickup-schedule compatibility is checked per day: a vehicle already committed to another unfinished trip on the same pickup day is not eligible (at publish and again at selection). There is no per-time-slot calendar.
* Bidding settings are editable in the admin UI: Bookings > Smart Alert & Geofence Settings > "Transporter bidding" card (also via `GET/PUT /bidding/settings`).

## 7. Deployment and rollback

`npm run migrate` (adds tables/columns only). Default behaviour changes immediately: approval no longer alerts transporters. Rollback: `PUT /admin/smart-alert-api/bidding/settings {"bidding_required": false}` restores the previous approval-time alerts without a schema change; `npm run migrate:down` removes the new tables/columns.

## Automatic road flow (items 119–125)

Setting `road_flow_mode` = `auto` (default) or `admin` (`PUT /admin/smart-alert-api/bidding/settings`, or the selector on Admin > All Bookings). It applies to domestic Road Freight FTL / LTL and household bookings that were sent to transporters while customer selection is on. International, parcel and warehousing are unchanged.

In `auto`:
* No review, approval, admin pricing or admin transporter selection (those endpoints answer **409**).
* No dispatch release approval: `release_status` is `approved` / `released: true` for the driver app. Instead the server refuses (**422**) an unverified, inactive or expired-document vehicle or driver.
* Pre-trip inspection is approved automatically; any failed item rejects it, with the reason, so the transporter can resubmit.
* Delivered + proof of delivery = `COMPLETED`. Earnings stay pending for **48 hours** (127), then are released (payout `ELIGIBLE`) only if the customer raised no complaint, claim, ticket or payment dispute. Otherwise an admin releases them (`release_earnings` override).
* **126:** `GET /partner/smart/alerts` and `/partner/smart/bookings/{id}` return `needs_confirmation` and `confirmed_at`. Show **Confirm** while `needs_confirmation` is true and call `POST /partner/smart/bookings/{id}/confirm`. Accepting the linked `DJ-n` job also confirms the booking.
* Admin: `GET /admin/bookings-api/needs-attention`, `GET /admin/bookings-api/{id}/monitor`, `POST /admin/bookings-api/{id}/override` `{action: reassign|move_stage|widen_radius|refund|release_earnings|cancel, reason, …}`.
* KYC, documents, withdrawals, refunds, disputes and driver extra charges still need admin.
* **115, automatic republish:** every minute, a `NO_ELIGIBLE_TRANSPORTERS` bid is republished at its own radius once a transporter is eligible (skipped for cancelled bookings and past pickup dates). Widening the radius stays a manual admin action.
* **Customer list:** `GET /customer/bookings/{id}/transporter-quotes` returns `status` (`submitted` | `selected` | `confirmed`) and `confirmed` on each quotation. Show **Pay now** when `status` is `confirmed`; `selected` (boolean) stays true for the chosen quotation.
* **Customer list, pickup and terms:** each quotation has `earliest_pickup_at` (ISO 8601, UTC), `eta_days` (number) and `terms` (text); any of them is `null` if the transporter did not send it. `estimated_pickup_at`, `estimated_delivery_hours` and `remarks` are still returned.
* **Payment waits for confirmation:** until the chosen transporter confirms, customer booking endpoints return `customer_status: "Waiting for transporter to confirm"` (`customer_status_key: awaiting_transporter`), `payment_required: false` and `can_pay: false`, and `POST /payments/intents` answers 409. After confirmation: `Awaiting payment`, `payment_required: true`, and the top-level `status` of `transporter-quotes` changes from `TRANSPORTER_SELECTED` to `CONFIRMED`.
* Trip updates, admin stage moves, admin payment entry and the offer-payment webhook are also refused (409) until the transporter confirms. The admin booking page and the customer dashboard do not count these bookings as awaiting payment.
* **Who is alerted:** every active, KYC-approved transporter with alerts on whose saved location is within the radius (90 km default). Vehicle size, class, documents and other trips no longer exclude anyone from the alert; they are checked when the transporter quotes, is selected or assigns a vehicle, and the reason is returned. This replaces the vehicle filtering described in sections 1 and 5.
