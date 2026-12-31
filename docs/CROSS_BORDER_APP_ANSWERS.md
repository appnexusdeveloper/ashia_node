# Cross-border: answers for the app teams

For the Driver, Transporter and Customer app teams. Base URL `/api/v1`, normal app login.

**Envelope.** Success: `{"success":true,"data":…,"message":"…"}`. Error: `{"success":false,"error":{"code","message","field_errors","request_id"}}`. The tables below show only `data`.
**Amounts** may arrive as a number or a decimal string; accept both. **Dates** from the database look like `2026-12-31 14:00:00` (UTC).
**Uploads** are `multipart/form-data`; accepted types are pdf, png, jpg, jpeg and webp.

## 1. Driver app

All paths start with `/driver`. `:id` in `/trips/:id` is the assignment id.

### 1.1 Trip events, in order

| # | Code | Who creates it | What the app sends |
|---|---|---|---|
| 1–7 | `VEHICLE_ASSIGNED`, `DRIVER_ASSIGNED`, `INSPECTION_PASSED`, `ARRIVED_PICKUP`, `LOADING_STARTED`, `PICKED_UP`, `IN_TRANSIT_ORIGIN` | **Server**, when your first border event arrives and the trip is in transit or later | nothing |
| 8 | `BORDER_ARRIVED_EXPORT` | Driver | `BORDER_ARRIVED` |
| 9 | `EXPORT_DOCS_SUBMITTED` | Driver | `DOCS_SUBMITTED` |
| 10 | `EXPORT_CLEARED` | Office | nothing |
| 11 | `BORDER_DEPARTED_EXPORT` | Driver | `BORDER_DEPARTED` |
| 12–13 | `TRANSIT_COUNTRY_ENTERED`, `TRANSIT_CLEARED` (transit corridors only) | Office | nothing |
| 14 | `BORDER_ARRIVED_IMPORT` | Driver | `BORDER_ARRIVED` |
| 15 | `IMPORT_DOCS_SUBMITTED` | Driver | `DOCS_SUBMITTED` |
| 16 | `IMPORT_CLEARED` | Office | nothing |
| 17 | `BORDER_DEPARTED_IMPORT` | Driver | `BORDER_DEPARTED` |
| 18 | `RELAY_HANDOVER_DONE` (relay only) | Server, when both drivers confirm | nothing |
| 19–23 | `IN_TRANSIT_DESTINATION`, `ARRIVED_DELIVERY`, `DELIVERED`, `POD_SUBMITTED`, `POD_APPROVED` | Office | nothing (proof of delivery uses `/assignments/:id/pod`) |

Repeatable at any time after the trip starts (driver): `CUSTOMS_HOLD`, `SEAL_CHECK`, `FEE_PAID`, `CLEARANCE_RECEIPT`.

- The only types the app may send are `BORDER_ARRIVED`, `DOCS_SUBMITTED`, `CUSTOMS_HOLD`, `SEAL_CHECK`, `FEE_PAID`, `CLEARANCE_RECEIPT`, `CLEARED` and `BORDER_DEPARTED`. The server picks export or import. `CLEARED` is always rejected for drivers: send `CLEARANCE_RECEIPT` instead.
- The automatic steps 1–7 still need their checks: the pre-trip checklist, an approved packing list and commercial invoice, and a passed cargo check. If one is missing your event gets 422; keep it queued.
- On a transit corridor, `BORDER_ARRIVED` on the import side is rejected until the office has recorded both transit steps.

### 1.2 Trip payload (cross-border trips)

Added fields: `corridor.transit_countries` (country codes), `seal_number` (last recorded, or null), `customs_release` `{status: not_submitted|pending_verification|verified, verified, reference}`, and `my_legs` `[{id, seq, leg_type, from, to, status}]`. Use `my_legs[].id` for the `/legs/:id/…` calls.

### 1.3 Event sync

`POST /trips/:id/border-events/sync` with `{"events":[…]}` (first 100 are processed).

Each event: `type` and `idempotency_key` (required, 80 characters at most); optional `event_time`, `device_time`, `lat`, `lng`, `border_post_id`, `reference`, `reason`, `amount`, `currency`, `seal_before`, `seal_after`, `new_seal_number`, `officer`, `doc_kind`, `hold_minutes`, `evidence` (file ref or array of refs), `signature`.
Evidence normally required: `SEAL_CHECK` a photo or seal number; `FEE_PAID` and `CLEARANCE_RECEIPT` a receipt file or `reference`.

Response: `{"results":[{"idempotency_key","status":"accepted|duplicate|rejected","event"?,"message"?}]}`.
`event`: `id, type, code, status_key, border_post_id, event_time, device_time, reference, reason, amount{amount,currency}, seal_before, seal_after, new_seal_number, officer, evidence[], idempotency_key`.

`POST /trips/:id/border-events` takes one event and returns `event` (201, or 200 for a duplicate). `GET` on the same path lists events.

### 1.4 Signing key

`GET /trips/:id/signing-key` → `{key, algorithm:"HMAC-SHA256", message:"idempotency_key|TYPE|event_time"}`.
`signature` is the hex HMAC, using the key string as returned. `TYPE` is the type you send (for example `BORDER_ARRIVED`), upper case. `event_time` is exactly as sent; if you send none, use `device_time`, else an empty string. A wrong signature rejects the event.

### 1.5 Positions

`POST /trips/:id/positions` `{lat, lng, recorded_at?}`, **one point per call** → `{recorded:true, near_border_post:{id,code,name}|null, location_verified}`.

### 1.6 Photo upload

`POST /trips/:id/border-events/evidence`, multipart, one or more files → `{files:[{ref,name,size}], evidence:[ref,…]}`. Put the refs in an event's `evidence`, a checklist `photo_ref` or an extra charge's `evidence`.

### 1.7 Extra charges

`POST /trips/:id/extra-charges`: `type` (`waiting|escort|fine|inspection_fee|border_fee|other`), `amount` (up to 2 decimals), `currency`, `reason` (3+ characters), `evidence` (object with `receipt`, `photo`, `timer` or `reference`), `idempotency_key` (body or `Idempotency-Key` header), optional `leg_id`, `emergency`.
Returns the saved charge (`id, type, amount, currency, reason, status, emergency, created_at`, …). `status` starts `requested`, or `paid_pending` for an emergency.
`GET` → `[{id,type,amount,currency,status,reason}]`.

### 1.8 Handover

By leg (use `my_legs`):

| Call | Request | Response |
|---|---|---|
| `GET /legs/:id/handover-code` (outgoing driver only) | | `{handover_code, handover_point, window_start, window_end}` |
| `GET /legs/:id/handover` | | `{id, status, handover_point, window_start, window_end, partner_transporter, handover_code, done_at, role: giver\|receiver}`; `status: not_planned` when there is none |
| `POST /legs/:id/handover` outgoing | `{seal_number, quantity, trailer_ref?, photos?, signature?}` | as `GET` |
| `POST /legs/:id/handover` incoming | `{handover_code or signature, seal_number, quantity}` | as `GET` |

`signature` is a PNG/JPEG data URL up to 300 KB. The older `GET /trips/:id/handover`, `POST …/handover/giver` `{seals_before, qty_given}` and `…/receiver` `{handover_code or signature, qty_received, seals_after?}` still work and return the raw handover row.

### 1.9 Border languages, immigration, customs release

- `GET /trips/:id/border-languages` → `{languages:["fr", …]}` (of the destination country).
- `GET /trips/:id/immigration` → list of records. `POST` `{direction: exit|entry, country, idempotency_key, reference?, evidence?, border_post_id?, event_time?}` → the record: `id, shipment_id, border_post_id, country, direction, reference, evidence, event_time, status (reported|verified|exception), review_note`.
- `POST /trips/:id/customs-release` `{reference, evidence?, event_time?}` (or multipart with a file) → `{reference, evidence, event_time, saved_at, status: pending_verification|verified}`.

## 2. Transporter app

### 2.1 `/partner/cross-border`

"Compliance object" = `{corridors[], permits[], vehicle_permits[], driver_docs[], partners[]}`. Each permit and document row has `document_type`, `driver_name`, `vehicle_plate` (null where not relevant), `number` (masked for driver documents), `expires_on`, `status`, `days_left`, `expired`.

| Call | Request | Response |
|---|---|---|
| `GET /compliance` | | compliance object |
| `GET /permit-types` | | `[{id, code, name, applies_to, …}]` |
| `POST /corridors` | `{corridor_id}` | compliance object |
| `POST /permits` | `{permit_type_id, number, expires_on: YYYY-MM-DD, issuing_country?}` | compliance object |
| `POST /vehicles/:id/permits` | `{permit_type_id, number, expires_on, countries?: "CM,TD"}` | compliance object |
| `POST /drivers/:id/travel-documents` | `{doc_type: passport\|visa\|licence, number, expires_on, countries?, licence_class?}` | compliance object |
| `POST /partners` | `{kind: transporter\|broker\|agent, name, country?, contact?}` | compliance object |
| `GET /permits`, `GET /vehicles/:id/permits` | | `[{id, permit_type, permit_type_name, number, issuing_country, expiry_date, has_file, status: valid\|pending\|rejected\|expired, blocks_assignment, days_left}]` |
| `GET /drivers/:id/travel-documents` | | `[{id, document_type: passport\|visa\|licence_class, number, issuing_country, licence_class, expiry_date, status, blocks_assignment, days_left}]` |
| `GET /opportunities?corridor=<id>` | | `[{booking_id, invite_status, corridor, corridor_name, origin, destination, pickup_date, weight_kg, cargo_description}]` + corridor fields (2.2) |
| `POST /opportunities/:booking_id/quotation` | `{items:[{kind, amount, currency}], pattern?: end_to_end\|relay, handover_point?, free_days?, waiting_rate?, waiting_currency?, transit_days?, expected_dwell_days?, valid_until?}` | the saved quotation |
| `GET /legs` | | `[{id, shipment_id, seq, leg_type, from_location, to_location, payout_amount, payout_currency, assignment_status, response_due, vehicle_id, driver_id, status, leg_end, closure_status, closure_rejection_reason}]` + corridor fields |
| `POST /legs/:id/respond` | `{decision: accept\|reject, reason}` (reason required to reject) | the leg |
| `POST /legs/:id/resources` | `{vehicle_id, driver_id, trailer_ref?}` | the leg |
| `POST /legs/:id/closure` | `{note}` | `{id, closure_status:"submitted"}` |
| `GET /payouts` | | `[{leg_id, shipment_id, amount, currency, reimbursements, status, released_at, hold_reason, hold_reasons[]}]` |

No files can be sent to these `POST` calls. To attach a file use `POST /partner/permits`, `/partner/vehicles/:id/permits` (`permit_type`, `number`, `expiry_date`, `issuing_country`, file) or `/partner/drivers/:id/travel-documents` (`document_type`, `number`, `expiry_date`, `issuing_country`, `licence_class`, file).
`closure_status` is null, `submitted`, `approved` or `rejected`. Company documents = `GET /permits`.

### 2.2 Corridor fields on opportunities, legs, jobs and bookings

`corridor_id`, `corridor_status`, `corridor_status_reason`, `transit_declarations: [{country, status: not_filed|pending|submitted|approved|rejected|released}]`. Domestic rows have null values and an empty list.
Present on `GET /partner/opportunities` (also `/recommended`, `/:id`), `/partner/jobs` (also `/:id`, `/:id/legs`), `/partner/awards`, `/partner/smart/alerts`, `/partner/smart/bookings/:id`, `/partner/cross-border/opportunities` and `/legs`.

## 3. Customer app

### 3.1 Quote and questions (`/customer/bookings/:id/cross-border-quote`)

- `GET` → null when there is no quote, else `{current, history[]}`. Each: `version, status (sent|accepted|rejected|expired|superseded), currency, total, total_money{amount,currency}, fx_rate, fx_valid_until, valid_until, exchange_rate{base,rates_to_usd,valid_until}, duties_and_taxes{excluded,estimated}, transit_days{min,max,note}, eta_min, eta_max, inclusions[], exclusions[], items[{kind,label,amount,currency,pass_through}]`.
- `POST …/accept` `{idempotency_key}` (or header) → `{accepted_version, duplicate, invoices?:{advance:{id,number,amount,currency}, balance}}`.
- `POST …/reject` `{reason}` → `{rejected_version}`.
- `GET …/questions` → `[{id, kind, body, answer, status: open|answered, answered_by, created_at}]`. `POST` `{body}` → `{status:"open"}`.

### 3.2 Documents

| Call | Request | Response |
|---|---|---|
| `GET /customer/bookings/:id/cross-border-documents?cargo=` | | `[{id, doc_code, name, provided_by, needed_before, mandatory, status: missing\|under_review\|approved\|rejected, reason, due_at, version, versions}]` (`id` null when missing) |
| `POST` same path (JSON) | `{doc_code, file_name, file_base64 (8 MB max), cargo_category?}` | all versions of that code, newest first |
| `POST /bookings/:id/compliance/documents` (multipart) | `doc_code`, `file`, `cargo?` | `{documents:[{code, name, status, reject_reason, required}]}` |
| `GET /bookings/:id/compliance-documents` | | same as the line above; domestic: `{scope:"domestic", documents:[]}` |
| `GET /customer/bookings/:id/cross-border-documents/:docId/url` | | `{url, expires_in:300}` |

### 3.3 Tracking, downloads, statement, consignment note, HS codes

- `GET …/cross-border-tracking` → `{milestones:[{type,at}], eta:{eta_min,eta_max,basis,updated_at}|null, border:{border_post,arrived_at,step}|null}`.
- `GET …/cross-border-downloads` → `{documents:[{id,doc_code,version,status,url}], invoices:[{id,number,status}], consignment_note: bool, customs_release_receipt, pod_available}`.
- `GET /customer/cross-border-statement?currency=USD` → `{currency,total,paid,outstanding,invoices:[{number,status,issued_on,original_currency,original_amount,amount,paid}]}`.
- `GET …/consignment-note` → `{number, html}`; 404 before a shipment exists.
- `GET /hs-codes?q=` → `[{code, description}]`, 20 at most.

### 3.4 Extra charges

| Call | Response / request |
|---|---|
| `GET /customer/bookings/:id/extra-charges` | `[{id,type,amount,currency,reason,evidence,status,customer_status,created_at}]` |
| `GET /bookings/:id/extra-charges` | same plus `money`; here `status` repeats `customer_status` when set |
| `POST /customer/bookings/:id/extra-charges/:chargeId/decision` | `{decision: approve\|reject, reason, idempotency_key}` → `{id,status,customer_status}` |
| `POST /extra-charges/:chargeId/customer-decision` | same body → the charge |

**Awaiting the customer: `customer_status == "pending"`.** Use this field on both lists. (`status` is `awaiting_customer` on the first list and `pending` on the second.) After a decision, `customer_status` is `approved` or `rejected`, and a rejected charge has `status: disputed`.

### 3.5 Notification codes

`type` is the category; `code` says what happened. Both are in the push data, with `booking_id`.

| `code` | `type` |
|---|---|
| `border_arrived`, `customs_hold`, `border_cleared`, `relay_handover_done`, `eta_changed` | `shipment` |
| `quote_ready`, `quote_expiring`, `quote_expired` | `quote` |
| `extra_charge_pending`, `invoice_ready`, `duty_invoice`, `route_affected` | `booking` |
| `document_correction` | `document` |

Other shipment notifications (exceptions, delivery) have a `type` but no `code`. There is no separate "corridor reopened" notification.
