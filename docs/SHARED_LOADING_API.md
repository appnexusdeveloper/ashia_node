# Shared truck loading (several customers in one truck)

Status: on the local / test server only. **Not tested.**

All paths start with `/api/v1`, use the same login token as today, and answer `{ success, data, message }`. Full truck bookings are unchanged.

## Customer app

### Book
`PUT /customer/bookings/drafts/{id}/cargo` (the existing cargo step) takes these extra fields:

| Field | Values |
|---|---|
| `load_type` | `full` (default) or `shared` |
| `date_flex_days` | `0`, `1` or `2` (shared only) |
| `weight_kg` | as today |
| `volume_m3` | or `packages[]` with `quantity`, `length_m`, `width_m`, `height_m` on every package |

Send these fields again each time the cargo step is saved; leaving out `load_type` means `full`. Only road freight can be shared. Hazardous goods are refused (`422`, field `load_type`). Submit, quotes, selection, payment, cancellation and refund are the existing calls, per booking.

### Follow
`GET /customer/bookings/{id}/shared`

- Full truck booking: `{ load_type: "full" }`
- Shared, not yet on a trip: `load_type, booking_id, weight_kg, volume_m3, packages, date_flex_days, on_trip: false`
- On a trip, also: `trip_date`, `pickup_code`, `delivery_code`, `stops[]` (this booking's two stops only): `type, address, status, package_count, counted, arrived_at, done_at, estimated_arrival_at, photo { url, expires_at }`

**Show the codes to the customer.** The sender gives `pickup_code` to the driver at pickup; the receiver gives `delivery_code` at delivery.

`estimated_arrival_at` is a rough estimate (straight-line distance, 40 km/h, 15 minutes a stop). It is `null` until the trip's first stop is finished.

## Transporter app

Alerts and booking detail now include `load_type`, `date_flex_days`, `shared_volume_m3`. Quoting, confirming and payment are unchanged: the price is for that booking only.

| Call | Body | Use |
|---|---|---|
| `GET /partner/shared/vehicles` | | Vehicles with `max_weight_kg`, `max_volume_m3` |
| `PUT /partner/shared/vehicles/{id}/space` | `max_weight_kg`, `max_volume_m3` | **Required once per vehicle**: no vehicle has a volume recorded yet |
| `GET /partner/shared/bookings` | | Paid shared bookings waiting for a trip, with `can_join_trip_ids` |
| `POST /partner/shared/trips` | `vehicle_id`, `driver_id`, `booking_id`, `trip_date?` | Start a trip with its first booking |
| `POST /partner/shared/trips/{trip_id}/bookings` | `booking_id` | **Add a booking to a trip** |
| `DELETE /partner/shared/trips/{trip_id}/bookings/{booking_id}` | | Remove it (before the first pickup); it goes back to Confirmed |
| `PUT /partner/shared/trips/{trip_id}/stops/order` | `stop_ids[]` (every stop, in order) | Reorder before the trip starts |
| `GET /partner/shared/trips`, `GET /partner/shared/trips/{trip_id}` | | Trip, stops, space |

A trip returns `trip_id, status (planned, in_progress, completed, cancelled), trip_date, vehicle, driver, space { max_weight_kg, max_volume_m3, peak_weight_kg, peak_volume_m3, bookings, max_bookings }, bookings[] { booking_id, booking_number, weight_kg, volume_m3, packages, cargo_description, my_payout, currency }, stops[] { stop_id, seq, type, booking_id, address, city, position, package_count, status, arrived_at, done_at }`.

A shared booking gets its vehicle and driver **only** through a trip: the old `/partner/smart/bookings/{id}/trip` answers `409 USE_SHARED_TRIP`. A trip with one booking is fine.

Error codes: `NOT_YOUR_BOOKING, NOT_SHARED, TRANSPORTER_NOT_CONFIRMED, NOT_CONFIRMED_AND_PAID, ALREADY_ON_TRIP, TRIP_FULL, TRIP_STARTED, NO_SPACE, DATE_MISMATCH, DROP_BEFORE_PICKUP, VEHICLE_SPACE_MISSING, VEHICLE_NOT_FREE, DRIVER_NOT_FREE, LOCATION_MISSING, LOAD_UNKNOWN, DISPATCH_LINK_FAILED`.

## Driver app

| Call | Body |
|---|---|
| `GET /driver/shared-trips`, `GET /driver/shared-trips/{trip_id}` | List: open trips first, then trips completed in the last 7 days (`status: completed`, all stops `done`) |
| `POST /driver/shared-stops/{stop_id}/arrive` | `lat`, `lng` |
| `POST /driver/shared-stops/{stop_id}/complete` (multipart) | `count`, `receiver_code`, `photo`; optional `count_note`, `receiver_name`, `lat`, `lng` |

Both posts return the updated trip. Each stop has `stop_id, seq, type, booking_id, booking_number, address, city, position, package_count, cargo_description, contact_name, contact_phone, status (pending, arrived, done), next`. No prices and no codes are sent.

- Stops are done in order (`409 NOT_NEXT_STOP`). Arrive first (`409 ARRIVE_FIRST`).
- `complete` means loaded at a pickup and delivered at a drop. Delivery of one booking is complete while others are still on the way.
- A count different from `package_count` needs `count_note`. Wrong code: `422 WRONG_CODE`; after 5 wrong codes the stop locks for 10 minutes (`429 CODE_LOCKED`).
- The existing delivery distance check applies to drops (`409 NOT_AT_DELIVERY`), so keep sending location as today.
- These bookings also appear in the normal assignment list. Their action calls there answer `409 USE_SHARED_STOPS` with `shared_trip_id`; show the stop list instead.

## Alerts

As today, transporters within 90 km of pickup are alerted. For a shared booking, a transporter is also alerted when they have a planned trip with room, the trip date is within the booking's `date_flex_days` of its pickup date, and both pickup and drop are **within 30 km** of the trip's route, in the same direction. The route is measured as straight lines between its stops, not by road.

## Admin
Global Operations → Shared Trips (`/admin/global-ops/shared-trips`): bookings, stops, space used, timeline. Monitoring only.
