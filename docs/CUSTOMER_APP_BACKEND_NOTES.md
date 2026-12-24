# Customer app backend notes

## 1. Payments / `payment_status` / `balance_due`

`GET /api/v1/customer/bookings/{id}` derives the payment fields from the booking's invoices **and** their `Success` payments
(the larger of `invoices.paid` and the sum of Success payments, so a missed recalc cannot show a paid booking as unpaid):

| field | meaning |
|---|---|
| `payment_status` | `unpaid` / `partially_paid` / `paid` (refund states are kept) |
| `payment_status_label` | `"Fully paid"` once paid |
| `amount_paid`, `balance_due` | whole units; `balance_due` is `0` once paid |
| `is_paid` | `true` when fully paid. Hide the checkout form |
| `payment_pending` / `pending_payment` | a payment (e.g. bank transfer) is awaiting verification. Hide the checkout form, show "awaiting confirmation" |
| `can_pay` | `balance_due > 0` and nothing pending. Show checkout only when `true` |
| `payments[]` | every payment with its `status` (`Success` / `Pending` / `Failed`) |

`POST /api/v1/payments/intents` conflicts (HTTP 409) now carry a machine-readable code:
* `ALREADY_PAID`: invoice is fully paid (`field_errors.payment_status = ["paid"]`, `balance_due = ["0"]`). Treat as success and re-fetch the booking.
* `PAYMENT_PENDING`: a payment for the invoice is awaiting confirmation.

**Bank transfer:** the intent is created as `Pending` (with `bank_details` and `reference`) in every mode, including test mode.
The invoice is marked paid only after the back office verifies the deposit and sets the payment to `Success`.
Card, mobile money and wallet still settle immediately in test mode (`PAYMENT_MODE` not `live`).

## 2. Draft photos: `POST /api/v1/customer/bookings/drafts/{id}/photos`

* `multipart/form-data`, field name **`photos`** (repeat it for several files). Also accepted: `photos[]`, `photo`, `photo[]`, `image(s)`, `file(s)` (with or without `[]`).
* **Several files per request are accepted.** Maximum 8 photos per draft, 10 MB each, `jpg` / `png` / `webp` (content is checked, not just the extension).
* No file sent: `200` with the current photos (photos are optional).
* Response: the list of saved files `{ id, kind, original_name, mime, size }`.

## 3. Places autocomplete: `GET /api/maps/autocomplete?q=...`

* Restricted by design to the service area plus NG and IN (rate cards exist): `CM GA CF TD CG CD GQ NG IN`. India **is** included.
* Google Places allows at most 5 countries per request, so the list is searched in batches of 5 and the results are merged.
* For testing: `?country=IN` (or `?country=IN,NG`, or `?country=any`) on `/autocomplete` and `/geocode`, or set `MAPS_COUNTRIES="IN,CM"` / `MAPS_COUNTRIES="*"` in `.env` and restart.
* `GET /api/maps/config` lists the active countries. `GET /api/v1/locations/search` (OpenStreetMap) is not country-limited unless `?country=XX` is passed.
