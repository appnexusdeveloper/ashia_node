# Smart WMS — mobile app & device integration guide

The mobile app code is not part of this repo; the server side is complete. Same router, two mounts:

| Client | Base URL | Auth |
|---|---|---|
| Web portal | `/admin/wms/api` | session + `X-CSRF-TOKEN` |
| Mobile apps | `/api/v1/warehouse` | `Authorization: Bearer <access token>` (existing login) |
| IoT / GPS devices | `/api/v1/warehouse/ingest/sensor`, `/ingest/gps` | `X-Device-Token` (issued by *IoT & Device Management → Register device*) |

Mobile screens map to endpoints: scan → `GET /lookup?code=`; receiving → `POST /receipts`, `POST /receipts/:id/advance`; dispatch → `/dispatches/...`; stock → `/crud/wms_stock`, `/inventory/:id/adjust|transfer`; pallets/containers → `/pallets/:id`, `/containers/:id`; customer app → `/customer/*` (tenant-isolated). Errors: `{success:false,error:{message,field_errors}}`. Permissions are enforced server-side per role.

Sensor payload: `{"temperature":4.2,"humidity":61,"recorded_at":"2026-11-30T10:00:00Z"}`. GPS: `{"lat":4.05,"lng":9.70}`.

Going live: set `WMS_INGEST_TOKEN`, provider URL/credentials, `WMS_MQTT_URL`, `WMS_CCTV_URL` (see `src/integrations/wms`), optional `WMS_AUTO_BILLING=true`. Until then those screens show "Awaiting Integration" — no data is simulated.

## Warehouse workflow (booking to closure)

Paths are relative to `/api/v1/warehouse` (mobile) or `/admin/wms/api` (portal).

| Step | Customer app | Staff |
|---|---|---|
| Request | `POST /customer/bookings` `{warehouse_id, service_model: storage\|fulfilment\|crossdock\|bonded, goods, quantity, weight?, declared_value?, start_date, end_date, needs_cold?, pickup_required?}` | `POST /bookings` |
| Validate + quote | `POST /customer/bookings/:id/quote` | `POST /bookings/:id/quote` `{extras?}` |
| Accept + capacity hold | `POST /customer/bookings/:id/accept` `{quote_version?}` | `POST /bookings/:id/accept` |
| Pay | `POST /customer/bookings/:id/payments` `{gateway_ref, amount, method}` (stays PENDING) | `POST /payments/:id/verify` `{approve}` or `POST /bookings/:id/credit` `{note}` |
| Inbound | | `POST /receipts` with `storage_booking_id` |
| Discrepancy | `GET /customer/discrepancies`, `POST /customer/discrepancies/:id/acknowledge` | `POST /discrepancies/:id/resolve` `{disposition}` |
| Collectors | `GET/POST /customer/collectors`, `PUT/DELETE /customer/collectors/:id` | `POST /collectors/:id/status` |
| Release | `POST /customer/dispatches/:id/release-code` (after gate pass) | `POST /dispatches` with `collector_id`; send `release_code` at the `Dispatched` step |
| Claims | `GET/POST /customer/claims` | `POST /claims/:id/status` |
| Money and closure | | `POST /billing/generate` (applies the deposit), `POST /bookings/:id/refund`, `POST /bookings/:id/close`, `POST /settlements` |

**Payment gateway callback:** `POST /api/v1/warehouse/payments/webhook` with `{reference, transaction_id, amount, currency, status}` and `X-Signature` = hex HMAC-SHA256 of the raw body using `WMS_PAYMENT_SECRET`. Without the secret the endpoint answers 503.

**Retries:** send an `Idempotency-Key` header on any POST to make a retry return the first result. Devices send `event_id` with buffered readings.

**Policy settings** (Warehouse Settings, key/value): `booking_hold_hours` 24, `quote_valid_days` 7, `deposit_pct` 100, `dual_approval_units` 100, `block_release_on_overdue` 0, `restricted_goods` empty. These defaults are placeholders until the business confirms them.

Release note: the generic `/crud` routes no longer edit or archive ledger and workflow records (stock, movements, receipts, dispatches, invoices, audit log).

## Exceptions and housekeeping

| Action | Call |
|---|---|
| Cycle count (difference needs second approval) | `POST /inventory/:id/count` `{counted, reason?}` |
| Batch recall | `POST /inventory/recall` `{product_id, batch_no, reason}` |
| Gate pass check | `GET /gate-pass/:no` |
| Failed delivery / return | `POST /dispatches/:id/delivery-exception` `{note}`, `POST /dispatches/:id/return` `{reason, items?}` |
| Credit note / invoice dispute | `POST /billing/invoices/:id/credit`, `POST /billing/invoices/:id/dispute`, customer: `POST /customer/invoices/:id/dispute` |
| Import a customer-app warehousing booking | `POST /bookings/from-app/:bookingId` `{quantity}` |
| Revoke a device | `POST /devices/:id/revoke` |

Rate cards take `free_days` (newly received units are not charged for that many days) and `min_days` (minimum period, applied to quotes).
Every 5 minutes the server expires unpaid holds and dated stock, marks silent sensors offline and warns 30 days before a bond licence expires.
