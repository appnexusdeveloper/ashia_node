# ASHIA Smart-Alert Booking Workflow — Implementation Notes & API List

Written for: the ASHIA admin/backend team and the Customer / Transporter (Flutter) app developers.

## 1. Flow as implemented

1. Customer creates a booking (no transporter/vehicle/driver choice).
2. Admin approves it (existing `POST /admin/bookings-api/:id/approve`).
3. **After the approval commits**, a background job runs the radius match (default 70 km, circle from exact pickup lat/lng, boundary inclusive) and creates recipient records + in-app alerts. Approving twice never duplicates the distribution.
4. Transporters see the alert, submit/update a quotation before the deadline (default 24 h).
5. Admin compares quotations, selects one, sets **customer price** and **transporter payout** independently (margin computed, below-cost needs an exception reason, every change audited).
6. Customer sees only the final price, accepts or rejects.
7. Payment is recorded only from a server-verified source (idempotent on `gateway_ref`); the booking then becomes CONFIRMED.
8. Transporter moves the trip: VEHICLE_ASSIGNED → DRIVER_ASSIGNED → PICKED_UP → IN_TRANSIT → DELIVERED.
9. Admin verifies delivery → payout ELIGIBLE → PROCESSING → PAID (or FAILED / ON_HOLD).

Separate statuses (columns on `booking_offers` / other tables):
- Booking: WAITING_FOR_QUOTATIONS, WAITING_FOR_ADMIN_PRICING, WAITING_FOR_CUSTOMER_ACCEPTANCE, WAITING_FOR_PAYMENT, CONFIRMED, VEHICLE_ASSIGNED, DRIVER_ASSIGNED, PICKED_UP, IN_TRANSIT, DELIVERED, COMPLETED, CANCELLED
- Payment: UNPAID, PARTIALLY_PAID, ADVANCE_PAID, FULLY_PAID
- Distribution: MATCHING, COMPLETED, PARTIALLY_FAILED, STOPPED
- Recipient alert: CREATED, QUEUED, SENT, VIEWED, QUOTED, EXPIRED, CANCELLED, FAILED
- Quotation: SUBMITTED, UNDER_REVIEW, SHORTLISTED, SELECTED, REJECTED, WITHDRAWN, EXPIRED
- Payout: PENDING, ELIGIBLE, PROCESSING, PAID, FAILED, ON_HOLD

## 2. What was changed in the codebase

| File | Change |
|---|---|
| `database/migrations/2027_02_01_000101_create_smart_alert_workflow.js` | New. Adds to `transporters`: `base_lat/lng`, `live_lat/lng`, `live_updated_at`, `alerts_opt_out`; to `booking_addresses`: `latitude/longitude` (if missing). New tables: `smart_alert_settings`, `booking_distributions`, `booking_distribution_recipients`, `smart_quotations`, `booking_offers`, `offer_payments`, `pricing_audit_logs`. |
| `src/services/SmartAlert.js` | New. All business logic (haversine matching, distribution, quotations, pricing/margin, customer offer, payment, trip, payout, expiry, cancel). |
| `src/routes/smartAlert.js` | New. Admin JSON API at `/admin/smart-alert-api`. |
| `src/routes/web.js` | Mounts the admin router. |
| `src/routes/partner.js` | Adds `/partner/smart/*` endpoints for the Transporter app. |
| `src/routes/api.js` | Adds `/customer/bookings/:id/offer*` endpoints for the Customer app. |
| `src/services/BookingOps.js` | `approve()` now triggers the distribution after commit. |
| `tests/api/smart_alert.test.js` | New. 6 tests (radius, idempotency, quotations, privacy, payment idempotency, payout lifecycle, expiry). |

Run `npm run migrate` on every environment before deploying.

## 3. API list

Base URLs: apps use `/api/v1` (Bearer token). Admin uses the portal session + CSRF header. Responses: `{ success, data, message }`.

### 3.1 Transporter app (`/api/v1`, partner must be Active)

| Method | Path | Body | Purpose |
|---|---|---|---|
| PUT | `/partner/smart/location` | `latitude, longitude` | Update live operating location |
| PUT | `/partner/smart/base-location` | `latitude, longitude` | Set registered base location (fallback) |
| PUT | `/partner/smart/opt-out` | `opt_out` (bool) | Stop/resume booking alerts |
| GET | `/partner/smart/alerts` | – | List alerts (notification_id, booking_id, pickup/destination city, goods_type, pickup_date, distance_km, status, quote_deadline) |
| PUT | `/partner/smart/alerts/:notification_id/viewed` | – | Mark alert opened (stops ringing) |
| POST | `/partner/smart/bookings/:booking_id/quotation` | `amount, eta_days?, terms?, currency?` | Submit or update a quotation |
| DELETE | `/partner/smart/bookings/:booking_id/quotation` | – | Withdraw quotation |
| POST | `/partner/smart/bookings/:booking_id/trip` | `status` | Advance trip (next step only) |

### 3.2 Customer app (`/api/v1`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/customer/bookings/:id/offer` | Final payable price, tax, payment policy, amount due now, balance, status. Never returns quotation, payout or margin. |
| POST | `/customer/bookings/:id/offer/accept` | Accept the offer |
| POST | `/customer/bookings/:id/offer/reject` | Reject (admin re-prices) |

### 3.3 Admin panel (`/admin/smart-alert-api`)

| Method | Path | Purpose |
|---|---|---|
| GET / PUT | `/settings` | Radius (30/50/70/100/custom), quote hours, live-location freshness, base fallback, payment policy, advance % |
| GET | `/bookings/:id/preview?radius_km=` | Preview eligible/excluded transporters with distance and reason |
| POST | `/bookings/:id/distribute` | Manual/retry distribution; `{redistribute:true, radius_km, quote_hours, note}` for a new round |
| GET | `/bookings/:id/distribution` | Distributions + every recipient (distance, source, status) |
| POST | `/bookings/:id/extend-deadline` | `{hours}` – extend quotation window (recorded) |
| POST | `/expire-due` | Close windows past deadline (call from a scheduler) |
| GET | `/bookings/:id/quotations` | Compare received quotations |
| PUT | `/bookings/:id/pricing` | `{quotation_id, customer_price, transporter_payout, tax_amount?, payment_policy?, advance_amount?, exception_reason?, reason?}` |
| GET | `/bookings/:id/offer` | Internal offer incl. margin + audit history |
| POST | `/bookings/:id/payment` | `{gateway_ref, amount}` – record a **verified** payment (idempotent) |
| POST | `/bookings/:id/trip` | `{status}` – admin override of trip step |
| POST | `/bookings/:id/payout/:action` | `verify_delivery`, `hold`, `release_hold`, `initiate`, `mark_paid` (needs `reference`), `mark_failed` |
| POST | `/bookings/:id/cancel` | Stop alerts, cancel open opportunities, hold payout |

Errors: 403 not offered / not yours, 404 not found, 409 invalid state, 422 validation (`errors` object).

## 4. What the apps must do

### Transporter app
- Send location: call `PUT /partner/smart/location` on app open and when the user taps "update location"; let the user set a base location once. Coordinates must be real (0,0 is rejected).
- Register the FCM token via the existing `POST /partner/devices`.
- Alerts screen from `GET /partner/smart/alerts` (unread count = status not VIEWED/QUOTED, plus history). Foreground: show in-app alert and play sound; background/terminated: use an Android notification channel with sound. Call `…/viewed` on open/dismiss to stop ringing; never re-ring a handled alert.
- Booking detail + quotation form (amount, ETA, terms) with the deadline shown; allow edit/withdraw until deadline.
- After the admin confirms (booking CONFIRMED), show the assignment and drive the trip with `/trip` in order; vehicle/driver assignment screens map to VEHICLE_ASSIGNED / DRIVER_ASSIGNED.
- Show payout status (from existing payout screens) – read-only.
- Add an "alerts on/off" switch (`opt-out`).

### Customer app
- Booking form must capture **pickup latitude/longitude** (map pin or geocode) — without it the booking cannot be distributed. Remove any transporter/vehicle/driver selection.
- Offer screen: poll or react to push, call `GET …/offer`; show final price, taxes, "pay now" amount and balance; Accept / Reject buttons.
- Payment: pay ASHIA through the gateway. The app's success redirect is **not** proof of payment; the backend must confirm it (see backend to-do).
- Show booking progress and payment status; never show payout/margin.

### Admin panel (UI still to build)
- Booking approval screen: after approve, show distribution result (matched count, zero-match warning with "expand radius" button).
- Quotation comparison table, pricing form (live margin display), offer history/audit, payout actions, settings page.

## 5. Backend to-do (not done yet)
1. Gateway integration: server-side verification + authenticated webhook that calls `recordVerifiedPayment` (idempotent already); refunds and reconciliation.
2. FCM push for transporter alerts (alerts are in-app records now); Android channel sound payload; delivery receipts.
3. Scheduler for `/expire-due` and admin notification on zero matches / no quotes at deadline.
4. Cancellation/refund policy per stage; delivery proof upload and dispute handling; financial ledger entries.
5. Existing `partner_app` tests currently fail from other uncommitted work (phone-verification / PARTNER_NOT_ACTIVE gating) – fix separately.

## 6. Update (items 107-120, 124, 128)

**Migrations:** run `npm run migrate` (adds `2027_02_02_000102`: `vehicle_id`, `driver_id`, `hold_reason`, `currency`, `valid_until` on `booking_offers`). Restart the server (it also starts the 1-minute expiry scheduler).

**New / changed Transporter endpoints** (`/api/v1`)
- `GET /partner/smart/location` → `{ live{latitude,longitude,updated_at,source}|null, base{latitude,longitude}|null, opt_out, radius_km }`; the three PUTs return the same object. 0,0 is rejected with a clear message.
- `GET /partner/smart/alerts?status=` → rows + `meta { unread, total, paged:false }`; each row has `my_quotation_amount`.
- `GET /partner/smart/bookings/{id}` → pickup/destination, goods, weight, pickup_date, special_instructions, distance_km, quote_deadline, alert `status`, `my_quotation`, `selected`, `booking_status`, `payment_status`, `assignment{vehicle,driver}`. Never customer price, margin or other quotations.
- `POST /partner/smart/bookings/{id}/trip` body `{status, vehicle_id?, driver_id?}` - `vehicle_id` required with VEHICLE_ASSIGNED, `driver_id` with DRIVER_ASSIGNED (must belong to the transporter and be free). Returns `{booking_status, vehicle_id, driver_id}`; 409 when out of order or not CONFIRMED.
- `GET /partner/bookings/{id}/payout` → `{ agreed_payout, currency, payout_status, hold_reason }`.
- Push: channel `ashia_booking_alerts`, sound `booking_alert`, high priority, `notification_type` = `new_booking_available | quotation_selected | quotation_rejected | booking_confirmed | booking_cancelled`.
- Widening the radius (`distribute` with `redistribute:true`) alerts only newly included transporters. A transporter with no live location uses the base location if the "base fallback" setting is on; with neither, no alert.

**Customer endpoints**
- `GET /customer/bookings/{id}/offer` → under `data`: `status, currency, final_price, tax_amount, amount_due_now, balance, payment_policy, valid_until (null until an expiry is set), booking_status, payment_status`. Accept/reject return the offer; repeated accept changes nothing.
- `GET /customer/bookings/{id}/payment-status` → `{ verified, payment_status, booking_status, amount_due_now, paid_amount, balance, balance_due_date, last_attempt, refund_status }`. `verified:true` only after server-side verification.
- All customer booking list/detail/recent responses now carry `booking_status`, `payment_status` (workflow values, e.g. `UNPAID`, `FULLY_PAID`) and `customer_status_text`. **Contract change:** `payment_status` used to be lowercase (`unpaid`, `paid`).
- Pushes to the customer (data `type, booking_id, status`): final offer ready, payment verified/failed, booking confirmed, vehicle/driver assigned, picked up, in transit, delivered.
- `POST /api/v1/webhooks/offer-payment` (header `X-Webhook-Secret` = env `OFFER_PAYMENT_WEBHOOK_SECRET`), body `{booking_id, gateway_ref, amount, status:'success'|'failed'}`. Idempotent on `gateway_ref`. Real gateway signature checks still to be added per provider.

**Booking draft:** vehicle is optional; `pickup_latitude/longitude` and `delivery_latitude/longitude` are accepted; submit/review return a field error on `pickup_latitude` when there is no pin and the pickup cannot be geocoded.

**Admin:** `POST /admin/push/test-token` now takes `channel_id`, `sound`, `data` (JSON object). New `POST /admin/push/test-device {kind: partner|driver|customer, id, ...same fields}`. Zero matches and "no quotation by deadline" are written to the admin action log (`page = smart-alert`). The vehicle edit form no longer blanks the fuel dropdown and no longer shows "(null)".

**Still open:** admin screens (125), admin map pickers (123), refunds and gateway signature (120), wallet/credit decision, driver app items 121-122, ops items 126, 127, 129, 130.

## 7. Driver trip link (new)
When the transporter sends DRIVER_ASSIGNED (vehicle + driver both set), the server now: creates the booking's shipment if missing, opens a dispatch job (transporter/vehicle/driver filled in, job left in its normal Pending state for admin follow-up), creates the `dispatches` row the Driver app reads, sets the vehicle and driver to On Trip, and pushes the driver `type = trip_assigned`, `assignment_id`, `booking_id`. The `/trip` response now includes `assignment_id` and `dispatch_linked`. On DELIVERED the dispatch is completed and the vehicle/driver are set Available again. The driver then reports PICKED_UP / IN_TRANSIT / DELIVERED with `POST /driver/assignments/{assignment_id}/milestones`.
Not tested yet.

### 7a. Same records for transporter, driver and customer (item 147)
- Every trip step (transporter `/trip` or driver `/milestones`) now also updates the shipment status (Picked Up / In Transit / Delivered), writes a `shipment_tracking_events` row (used by customer tracking) and a driver trip-state row (`loaded` / `in_transit` / `delivered`) so the Driver app shows the same state.
- `trip_assigned` push now carries `type, assignment_id, booking_id, status`.
- Change of vehicle/driver: `PUT /api/v1/partner/smart/bookings/{id}/assignment` (admin: `PUT /admin/smart-alert-api/bookings/{id}/assignment`), body `{vehicle_id?, driver_id?}`, allowed from DRIVER_ASSIGNED until before DELIVERED. It updates the booking offer, dispatch job and driver trip record, frees the old vehicle/driver, pushes the old driver `trip_unassigned` and the new driver `trip_assigned`, and notifies the customer. The old driver's list no longer contains the trip.
- A booking only appears in a driver's list once a driver is assigned (the list reads the dispatch record that is created at DRIVER_ASSIGNED).
- Not tested.

## 8. Update (items 124, 125, 132, 135, 146) - not tested
- **146:** `is_estimate: true` is returned on the quote calculate, draft review and submit responses, and on customer booking list/detail/recent until Admin has issued the final offer; then `false`. `POST /quotes/calculate` no longer needs `vehicle_class` (defaults to heavy). An estimate can never be paid: only the accepted offer (`/offer`, `/payment-status`) takes payment.
- **132:** `/partner/depots` accepts and returns `type` (`yard|hub|fuel|border|customer|parking|other`), `address`, `notes` (migration `2027_02_03_000103`). Polygons are not supported yet (circles only).
- **135:** `GET /partner/smart/bookings/{id}/route-plan` (selected transporter, CONFIRMED or later): `distance_km` (straight line), `corridor_width_km` (10), `checkpoints[]` = pickup, the transporter's depots within the corridor, delivery. Statuses are WAITING/REACHED only for now; no Admin editor yet.
- **125:** zero-match and no-quotation alerts now appear in the Admin top-bar bell. `POST /admin/smart-alert-api/test-alert {transporter_id, origin?, destination?, goods_type?, pickup_date?, weight_kg?, quote_hours?}` creates a `TST-...` booking at that transporter's location and alerts only them.
- **124:** each row of "Transporter and driver devices" has a "Send test" button (uses `/admin/push/test-device`).

## 9. Geofence / route alerts, GPS pings, alert settings (items 133, 134, 137, 144) - not tested
Migration `2027_02_04_000104`: run `npm run migrate`, restart.
- **Pings (137):** `POST /driver/assignments/{id}/locations` and `/locations/batch` store `captured_at` (also `device_time`/`recorded_at`/`timestamp`), `lat`, `lng`, `accuracy`, `speed`, `heading`, `is_mock`; the batch returns `{saved, skipped, server_time}`. Every stored location now goes through `TripGeo` (replaces the old single-ping enter/exit detector).
- **Rules (133):** events use `captured_at`, late batches are replayed in time order, an enter/leave needs 2 qualifying pings in a row (accuracy <= 50 m, not mock), one alert per event, mock pings are stored but ignored, tracking stops 30 min after DELIVERED. Tunable by env: `GEO_ACCURACY_M`, `GEO_CONFIRM_PINGS`, `GEO_GPS_LOST_MIN` (10), `GEO_STOP_MIN` (30), `GEO_CORRIDOR_KM` (10).
- **Events raised:** `entered`, `left` (depots), `off_route` (2 pings outside the 10 km corridor of the straight pickup-delivery line; one alert until back inside), `stopped_too_long` (no move > 100 m for 30 min, outside depots), `gps_lost` (scheduler, every minute). **Not raised yet:** `missed_checkpoint`, `late` (no planned windows exist).
- **Feed:** `GET /partner/geofence-events` rows now carry `event` (entered|left|off_route|stopped_too_long|gps_lost), `depot_id/depot_name` (nullable), `checkpoint_name`, `minutes`, `booking_id`; `?event=` accepts those names.
- **Settings (134):** `GET|PUT /partner/geofence/settings` `{events:{entered,left,off_route,stopped,late,missed_checkpoint,gps_lost}, quiet_hours:{enabled,from,to}}` (HH:mm). A disabled event is still stored but not pushed. In quiet hours the push is sent on channel `ashia_quiet` with no sound (the Transporter app must create that silent channel).
- **Test tool (144):** `POST /admin/smart-alert-api/test-pings {dispatch_id, pings:[{lat,lng,accuracy?,is_mock?,captured_at?}], sweep?:true}` replays a path (use `captured_at` to simulate time; `sweep:true` also checks gps_lost). Combine with `test-alert` to get a booking. A "create test trip" tool is still missing.

## 10. Customer checkpoints and fleet positions (items 138, 139) - not tested
- **138:** `GET /customer/shipments/{id}/milestones` now adds checkpoint events to `events` (`type: 'checkpoint'`): "Picked up in {origin}", "Left {origin}", "Arrived {destination}" and "Passed a route checkpoint" (border/hub depot entered). Transporter depot names are never shown. The response also has `eta_at` (from the live position and delivery point, straight line x 1.3; falls back to the shipment ETA) and `eta_basis`; `tracking_freshness` and `location_updated_at` were already there. Customer pushes with data `type = trip_milestone`, `booking_id`, `status` go out when the trip is picked up, in transit, delivered, and when a border/hub checkpoint is passed.
- **139:** `GET /partner/fleet/positions` rows now include `accuracy`, `booking_id`, `next_checkpoint {kind,name}` and `eta {distance_km, minutes, arrival_at, basis}`. `state`: `moving` above 5 km/h, `idle` once stationary 5 minutes (within 100 m, env `FLEET_IDLE_MS`), `offline` after 10 minutes without a fix (env `FLEET_FRESH_MS`). The `next_checkpoint` is only the pickup or the delivery for now (depots are not on the route list yet).
