# Cross-border road freight: what the mobile apps must change

For the Customer, Driver and Transporter (partner) app teams. **Full request and response shapes: [CROSS_BORDER_APP_ANSWERS.md](CROSS_BORDER_APP_ANSWERS.md), which wins where the two differ.** Base URL `/api/v1`. All endpoints need the normal app login. Every `POST` that changes state should send an `idempotency_key` (body) or `Idempotency-Key` header, so retries and offline sync are safe.
Admin portal APIs are not listed here.

> `/corridors`, `/document-requirements`, `/permit-types`, `/partner/corridors` and the driver `/assignments/:id/border/*` routes were added by someone else (`routes/crossBorderApp.js`, `CrossBorderApp.js`). They are not covered here; confirm them with whoever owns that code.

## 1. Customer app

### Booking form (cross-border bookings)
Send these extra fields with the booking: `corridor_id`, `incoterm`, `customs_responsibility`, `hs_code`, `declared_value`, `declared_currency`, `consignee_tax_id`, `import_permit_ref`, `border_post_id` (preferred post, optional).
Submit is rejected (422) if the corridor is suspended, the cargo is prohibited/restricted, or required documents/licences are missing. Show the message to the user.
`consignee_tax_id` is stored encrypted and returned masked (e.g. `*****567`).

### Lookups
`GET /countries`, `/countries/transit-options`, `/countries/:code/cities`, `/border-posts`, `/incoterms`, `/hs-codes?q=` (autocomplete).

### Quote
| Call | Purpose |
|---|---|
| `GET /customer/bookings/:id/cross-border-quote` | Customer-safe quote (no provider cost/margin): total, currency, FX valid-until, transit days. Show an expiry countdown. |
| `POST .../cross-border-quote/accept` | Accept. Fails (409) if the quote or its FX rate expired, so refresh and ask for a new quote. Creates the advance invoice. |
| `POST .../cross-border-quote/reject` `{reason}` | Reject. |
| `GET/POST .../cross-border-quote/questions` `{body}` | Ask a question; the answer comes back on GET (`status: answered`). |

### Documents
`GET /customer/bookings/:id/cross-border-documents` (checklist: required, uploaded, status, reject reason), `POST` same path to upload (new version; goes "under review"), `GET .../cross-border-documents/:doc/url` returns a 5-minute signed `url` (open it right away; don't cache it).

### Tracking and money
- `GET .../cross-border-tracking`: milestones, ETA window, border status card. A hold reason shows only if the admin shared it.
- `GET .../extra-charges`, `POST .../extra-charges/:cid/decision` `{decision: approve|reject, reason}`. Approve/reject extra charges raised on the road; delivery is held while duties are unpaid.
- `GET .../consignment-note` returns `{number, html}`.
- `GET .../cross-border-downloads`: approved documents (with signed URLs), invoices, customs release receipt, whether POD exists.
- `GET /customer/cross-border-statement?currency=USD`: invoices converted to the chosen currency, with total/paid/outstanding.

### New push/notification types
Border arrival, customs hold, cleared, delivered, quote ready, extra charge awaiting decision, corridor suspended/reopened (booking flagged). Make sure these deep-link to the booking.

## 2. Driver app (`/api/v1/driver`, trip id = assignment id)

Every border event must be signed and queued offline.

1. **Pre-trip checklist** (required before `INSPECTION_PASSED`):
   `GET/POST /trips/:id/checklist` `{items:[{item, passed, photo_ref, note}]}`. Items: `tyres, brakes, lights, seals, documents, fire_extinguisher`. A photo is mandatory for each item.
2. **Border events**: `POST /trips/:id/border-events/sync` `{events:[{idempotency_key, type, event_time, device_time, lat, lng, border_post_id, evidence, signature}]}`.
   - Response is per event: `accepted | duplicate | rejected` with a message. Show rejections; never silently drop them.
   - Types the driver may send are listed in CROSS_BORDER_APP_ANSWERS.md, section 1.1. Clearances (`EXPORT_CLEARED`, `IMPORT_CLEARED`, `FEE_PAID`) are entered by the office. Send `CLEARANCE_RECEIPT` with the stamped receipt photo.
   - Evidence by type (configurable by admin): receipt for clearance/fee, photo for `SEAL_CHECK`. `DELIVERED` needs `receiver_name` and `customs_release_ref`; if a seal number was recorded, send `seal_number` (same value) or `new_seal_reason` if customs re-sealed.
   - Events must be in order; the server rejects out-of-order ones.
3. **Signing**: `GET /trips/:id/signing-key` returns the trip key. `signature = HMAC-SHA256(key, idempotency_key|TYPE|event_time)` as hex (`event_time` exactly as sent). Store the key securely and delete it when the trip ends. If the server enables `XB_REQUIRE_SIGNED=1`, unsigned events are rejected.
4. **Positions**: `POST /trips/:id/positions` `{lat, lng, recorded_at}` every few minutes, one point per call. Response `near_border_post` tells you when the truck is inside a border geofence; use it to prompt "Arrived at border?". Arrival is not recorded automatically.
5. **Incidents**: `POST /trips/:id/incidents` `{kind: sos|accident|breakdown|refused_entry|cargo_seized, reason, lat, lng}`. `refused_entry`/`cargo_seized` pause the legs. Add a prominent SOS button.
6. **Relay handover**: `GET /trips/:id/handover`; the outgoing driver `POST .../handover/giver` (seals before, quantity, photos); the incoming driver `POST .../handover/receiver` with the handover code or signature.
7. **Extra charges**: `POST /trips/:id/extra-charges` (amount, currency, receipt photo required), `GET` same path for status.
8. **Partial delivery**: `POST /trips/:id/delivery-lines` `{lines:[{consignee, ordered_qty, delivered_qty, evidence}]}`; shortfalls need evidence.
9. **Languages**: `GET /trips/:id/border-languages` for the border phrase cards.
10. **Trip blocked**: if the driver's passport/licence is expired or unapproved, events are rejected with the reason; show "contact your transporter".

## 3. Transporter (partner) app (`/api/v1/partner/cross-border`)

| Call | Purpose |
|---|---|
| `GET /compliance` | Permit/driver/vehicle compliance summary. |
| `GET /permit-types` | Permit types to pick from. |
| `POST /permits` | Provider permit (with file). |
| `POST /vehicles/:id/permits` | Vehicle cross-border permit. |
| `POST /drivers/:id/travel-documents` | Passport / visa / licence (stored encrypted; shown masked). |
| `POST /partners` | Link a partner company. |
| `GET /opportunities`, `POST /opportunities/:id/quotation` | Corridor opportunities; submit a quotation. |
| `GET /legs` | My legs and status. |
| `POST /legs/:id/respond` `{decision, reason}` | Accept/reject an offered leg before `response_due`. |
| `POST /legs/:id/resources` `{vehicle_id, driver_id, trailer_ref}` | Assign vehicle and driver. Rejected if the permit/visa/passport/licence is missing or expires before the leg ends, or the vehicle type isn't cross-border eligible. |
| `POST /legs/:id/closure` `{note}` | Submit the leg for closure/expense review (Finance approves or rejects with a reason). |
| `GET /payouts` | Payout status; held until POD, invoice and customs/claims clear. |

## 4. Behaviour all apps must handle
- Errors use the standard `{success:false, message}` shape with 4xx; show `message`.
- A suspended corridor or border post blocks new bookings and flags existing ones; expect "On Hold" shipments and customer notices.
- Money is decimal strings; respect the currency's decimals (XAF has none).
- Offline: queue events with `idempotency_key`; resend is safe.
- Do not log or cache document numbers, signing keys or signed URLs.

## 5. Changes from the Cross-Border Implementation Guide (30 December 2026)

**Driver app: action needed**
- `POST /trips/:id/customs-release` now returns `status: pending_verification`. The office must release the import filing before delivery proof is accepted. Until then `POST /assignments/:id/pod` returns 409 `CUSTOMS_RELEASE_REQUIRED`. Show "waiting for verification", let the driver retry, and do not treat the upload as clearance. `status: verified` means it is already released.
- New, separate from customs: `GET/POST /trips/:id/immigration` `{direction: exit|entry, country, reference?, evidence?, border_post_id?, event_time?, idempotency_key}`. Records start as `reported`; the office sets `verified` or `exception`. Do not send passport or visa numbers.

**Driver and transporter apps**
- On corridors with transit countries, `TRANSIT_COUNTRY_ENTERED` and `TRANSIT_CLEARED` can no longer be skipped, and entry needs an approved transit declaration.

**Customer app**
- `GET /document-requirements` rows now also carry `source`, `authority`, `effective_from`, `last_verified_on` (may be null). Booking checklists apply the rules in force on the pickup date; this public lookup applies today's.
## 6. Further changes (30 December 2026)

**Driver app: action needed**
- A first border event sent mid-trip no longer skips checks. It returns 422 until the pre-trip checklist is complete (`/trips/:id/cross-border-checklist` or `/trips/:id/checklist`), the packing list and commercial invoice are approved, and the office has passed the cargo check. Show the message and keep the event queued for retry.

**Customer and transporter apps**
- `GET /corridors` also returns `conditional` and `review` (manual review) corridors, each with `status` and `status_reason`. Show the reason as a warning. `suspended` and `blocked` corridors are not listed.
