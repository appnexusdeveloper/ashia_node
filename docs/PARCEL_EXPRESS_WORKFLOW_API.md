# Parcel & Express: API for the Customer, Transporter and Driver apps

Source: ASHIA_Parcel_Express_Workflow.pdf v3.0. Base path `/api/v1`, Bearer token as for other endpoints. One service code: `parcel_express` (`express_parcel` is accepted and converted). The server sets every status and price.

## Customer app

1. `POST /parcel/quote` with `origin, destination, weight_kg, length_cm, width_cm, height_cm, pickup_date`. Each available level returns `total`, `currency`, `quote_id`, `valid_until`. Show `currency` from the response; do not hard-code XAF. A level past its cut-off has `available:false` and `reason`.
2. `PUT /customer/bookings/drafts/{id}/parcel`: send the chosen `quote_id` so the shown price holds. Without it the price is calculated again at submit, so label it an estimate. An expired or changed quote gives 422 on `quote_id`.
3. `POST /customer/bookings/drafts/{id}/submit`: returns the invoice. Pay it with the existing payment endpoints. Do not show "pricing is under review" when `requires_quote` is false.

| Method and path | Body | Use |
|---|---|---|
| GET `/customer/parcels`, `/customer/parcels/{id}` | | status, `timeline`, `label`, `revised_quote`, `refund`, `claim` |
| POST `…/{id}/revised-quote` | `approve` | after approval, pay the invoice balance; the parcel then resumes |
| POST `…/{id}/cancel` | `reason` | before pickup |
| POST `…/{id}/delivery-address` | `delivery_address, destination` | city can change only after assignment (re-priced) |
| POST `…/{id}/reschedule` | `date` | |
| POST `…/{id}/claim` | `reason, type` | |

The delivery code goes to the receiver by SMS. The customer is told it was sent, not the code.

## Transporter app

| Method and path | Body | Use |
|---|---|---|
| GET `/partner/parcels/opportunities` | | jobs offered to you, with `offer_deadline`, pieces, weight, size, level, `promised_at` |
| POST `/partner/parcels/assign` | `parcel_ids[], driver_id` | accept and put on one run |
| POST `/partner/parcels/{id}/decline` | `reason` | |
| GET `/partner/parcels?status=` , `/partner/parcels/{id}` | | includes failed and returning parcels |
| GET `/partner/parcels/earnings` | | fare, commission, net |
| POST `/partner/parcels/hub-scan` | `barcode, hub_code, scan: arrival/departure, manifest_code` | |
| POST `/partner/parcels/manifest-arrival` | `manifest_code, barcodes[]` | unscanned parcels are held |

## Driver app

Do not open Seal & Container Details for parcels (`requires_seal:false`). Files are multipart field `photo`. Send a unique `event_id` with every action: a replay returns `duplicate:true`; an action that conflicts with a newer status returns 409 `SYNC_CONFLICT` and is kept for review. Show "Delivered" only after the server confirms it.

| Method and path (`/driver/parcels/…`) | Body |
|---|---|
| GET `run` | stops for the driver |
| POST `{id}/pickup` | `sender_verified, barcode, pieces, weight_kg, length_cm, width_cm, height_cm, photo`; may return `ON_HOLD` |
| POST `{id}/pickup-failed` | `reason, photo` |
| POST `{id}/out-for-delivery` | |
| POST `{id}/otp` | sends the code (receiver, or sender during a return) |
| POST `{id}/deliver` | `receiver_name, otp, photo` (`otp` not needed after an approved fallback) |
| POST `{id}/otp-fallback` | `reason, id_type, id_number, photo` |
| POST `{id}/failed-attempt` | `reason: absent/refused/wrong_address/other, note, photo` |
| POST `{id}/hold` | `reason, type: damaged/lost`, `photo` |
| POST `{id}/return/start` | |
| POST `{id}/return/complete` | `otp, photo` |

## Admin

Shipments > Parcel & Express (`/admin/shipments/parcel-express`): queue, holds, OTP fallback approval, returns, cancellations, refunds, claims, hubs, scans and rules. Actions: super admin, operations manager, dispatcher.

## Behaviour to know

- Offers go to one eligible (Active) transporter at a time. A declined or lapsed offer moves to the next.
- A failed attempt never becomes a return by itself. At the attempt limit no further attempt starts; operations authorises the return.
- Refunds are recorded here after they are paid; no money is sent by this module.
- The transporter is paid on delivery, less commission. Without a commission setting, or with an open claim, the parcel stays `DELIVERED` and is retried or waits.
- Parcel prices are kept in XAF. Domestic Indian parcels are converted with the stored exchange rate; with no rate they stay in XAF and say so.
- Bookings submitted before this release have no parcel record and continue on the old booking screens.

## Not built

- Cash on delivery (the workflow document leaves it as a decision).
- Claims are tracked on the parcel; they are not copied into Support & Claims.
