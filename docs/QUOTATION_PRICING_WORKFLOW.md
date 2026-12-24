# Pricing-first quotation workflow (Pricing > Quotation Approval)

Customer booking request -> admin prices it -> preview -> **Finalize & Send** -> customer accepts / rejects -> booking approval. Nothing priced is visible to the customer before the send.
Code: `src/services/QuoteWorkflow.js` (new), `public/shared/quote-math.js` (calculation shared by server and browser), `public/pricing/quote-form.js` + `src/views/screens/quote-pricing-form.ejs` (the form), `src/views/blocks/quote_pricing.ejs` (request list), migration `2027_03_25_000144_quotation_revisions.js`, tests `tests/api/quote_workflow.test.js`.

## Audit: what existed -> what changed

| Existing | Problem | Change |
|---|---|---|
| "Price & send" = 3 fields (base, fuel, handling) in an inline row, **sends immediately** | No draft, no preview, no per-component decision | Dedicated page `/admin/pricing/quote-request/:id`: 9 catalogue components + custom charges, Applicable / Not applicable per row, draft, preview, finalize |
| `QuotePricing.price()` overwrote `quotations.amount/lines` on re-price | A sent quotation was lost | Every priced version is a row in `quotation_revisions`; a sent revision is never edited (revise = revision N+1, old one `SUPERSEDED` and kept). Legacy `price()` still works and now records a revision too |
| VAT 19.25% for everything but international | Hard-coded tax | Tax lines are explicit and editable (GST / IGST / CGST+SGST / VAT, 3-decimal rates); defaults are only suggestions |
| Float maths (`Math.round(sub * rate / 100)`) | Drift, grand total could disagree | Integer minor units, one file used by server and browser; server result is authoritative; a typed/stale `expected_total` that disagrees is refused |
| Currency `<select>` hard-coded `XAF / USD / EUR`; `ensureRecords` inserted quotes with `'XAF'` | **Cause of the XAF (admin) vs INR (customer app) mismatch**: an INR booking had no matching option, the browser sent the first one (XAF) and `CurrencyRule` rejected it; pending quotes carried a placeholder XAF | Allowed currencies come from `CurrencyRule` (domestic = country currency, international = USD/EUR/CNY); quote currency defaults to the booking's; placeholders replaced by the rule default. A different currency on an international booking records `from / to / rate / source` (no silent change). `/quotes/:id/terms` no longer returns a fixed `XAF` / 7 days |
| Customer saw the internal `QT-…` request number as the quote number | Number existed before pricing | Official number `QTN-YYYY-000123` (`-R2`, `-R3` for revisions) is created at finalize; customer APIs return `quotation_number: null` until then |
| Accept / decline | No revision check, race on double tap, decline reason not kept | Accept is compare-and-set, takes an optional `revision` (409 if outdated), stores acceptance time + revision; decline stores the reason; expiry is applied on read/accept and notified once |
| `booking_status_history` insert for "Quote accepted" used the customer's app-account id as `performed_by` (FK to `users`) and failed silently | Customer acceptance never reached the booking timeline | Logged without a user id |

## Statuses
Pricing status (admin list): `PENDING_PRICING -> DRAFT -> SENT -> ACCEPTED | REJECTED | EXPIRED`, `NEGOTIATION` (customer counter-offer, legacy), `REVISION_DRAFT` (a new revision is being prepared; the sent one stays active). Customer status: Under review / Quoted / Accepted / Declined / Expired (`quotations.status`).
Revision status: `DRAFT, SENT, ACCEPTED, REJECTED, EXPIRED, SUPERSEDED`.

## Rules implemented
* Components: Base Freight (must be applicable and > 0), Fuel Adjustment, Toll, ARTO / Permit, Packing, GPS Tracking, Security Escort, SMS Delivery Alerts, Cargo Insurance, plus any number of custom charges. Relevance by booking: toll / GPS only for road, ARTO and escort for international or special cargo (heavy, hazardous, bulk, project); irrelevant ones are not shown but can be added as optional (and removed again). Every shown component must be decided; a blank is never zero.
* `Subtotal = sum(applicable)`, `Tax = taxable amount x rate` per tax line (round half up per line), `Grand total = subtotal + tax + rounding` (rounding `none` or to the nearest whole unit). Negative amounts, more decimals than the currency allows (XAF none, INR/USD/EUR 2) and rates outside 0-100 are rejected.
* Finalize validation: booking not cancelled/rejected, every component decided, valid amounts, currency allowed, tax lines valid, validity 1-90 days, total > 0, no identical active quotation. Errors are returned per field (`components.toll`, `taxes.VAT`, `currency`, `validity_days`, `total`) and shown under the field.
* Finalize is one DB transaction: draft -> SENT (compare-and-set), previous SENT -> SUPERSEDED, `quotations` updated (amount, currency, validity, itemised `lines`, `official_number`, `current_revision`), event + history written. A repeated click or concurrent finalize gets 409.
* Customer-visible data comes only from `quotations` after finalize; drafts exist only in `quotation_revisions`.

## Admin API (`/admin/pricing-api/quote-requests`, session + CSRF + `pricing` module; `quote` permission to change, `send` to finalize)
`GET /` list (pricing_status, actions, quotation amount only when sent) - `GET /:id` form context (booking, relevant components, currency rule, taxes, draft, revisions) - `POST /:id/draft` - `DELETE /:id/draft` - `POST /:id/preview` - `POST /:id/finalize` - `POST /:id/revise`.
Body: `{ currency, components:[{code,label?,description?,applicable:true|false,amount,taxable?,custom?}], taxes:[{code,label,rate}], rounding:'none'|'unit', validity_days, terms, note, expected_total? }`.

## Customer API changes (additive)
`GET /quotes/:id`, `GET /quotes`, `GET /customer/freight/bookings/:id` now return `quotation_number`, `revision`, `subtotal`, `taxes[]`, `tax_total`, `rounding`, `currency_symbol`, `terms`, `response_reason`, `pricing_under_review`, `pricing_message` (all empty / null until sent). `POST /quotes/:id/accept|decline` accept `{ revision }`; decline accepts `{ reason }`; accept returns `accepted_at`, `accepted_revision`.

## Notifications (existing infrastructure: in-app + FCM + e-mail/SMS where configured)
Booking request received (once, when the request row is created) - Quotation received / Quotation revised (at finalize) - Quotation expired (once, on the expiry transition). Admin side: quote history (`quote_events`, `pricing_history`), booking timeline, and the dashboard bell ("Quote Requests Awaiting a Price", "Quotes Accepted by Customers", "Quotes Rejected or Expired").

## Known limits
* Acceptance still uses the existing behaviour for manual-pricing bookings: the booking becomes Approved and an invoice is raised; paying it confirms the booking ("Booking confirmed" notification belongs to that existing payment flow). Bookings that need a further admin approval keep their own approval step.
* Currency conversion is recorded for reference only; amounts are always entered in the quotation currency. International quotes in a currency other than the booking's need exchange rates for both currencies under Pricing.
* The mobile app itself is outside this repo; the web customer app (`public/customer-app`) Booking Details already uses the new fields.

## App submit now enters this workflow (follow-up)
The Customer app shows an **estimate** (Road Pricing snapshot) on the draft review screen. Before this change, submitting with that estimate (`price_snapshot_id`) locked it as the booking's final price and raised an invoice immediately, so the quotation workflow never ran.
Now (`BookingFlowController.submit`): the booking is created with amount 0 and no invoice, the snapshot is attached only as a reference (`bookings.price_snapshot_id`, `quotations.lines.estimate_ref`) and a quote request is created (`PENDING_PRICING`). The booking detail API returns `pricing_under_review: true`, `pricing_message`, `pricing: null`, `services: []`, `amount: 0` until a quotation is sent. In the admin form the estimate is shown per charge as a hint ("Customer estimate: ..."), components the estimate priced count as relevant, and its tax lines are suggested; the admin still decides every component. On acceptance the itemised quotation is written into the booking's pricing (Pricing & Charges tab) and the invoice is raised as before.
Fixed-tariff submissions without an estimate keep their old behaviour.
