# Air Freight (specification v1.1)

What the backend and admin portal now do, what the three apps need to call, and what is not done.
The specification says Laravel; this backend is Node/Express, so it is built here with the same rules.

## Where it lives
| Part | File |
|---|---|
| Status table, scopes, default rules, dashboard queues | `src/support/AirConfig.js` |
| Engine (transaction, idempotency, events, audit, notifications) | `src/services/AirFreightCore.js` |
| Booking, quotes, confirmation, payment, cancellation, refunds | `src/services/AirFreight.js` |
| Documents, KYC, airline, flights, road legs, customs, delivery | `src/services/AirFreightOps.js` |
| Exceptions, charges, claims, settlement, override, split, rules, views | `src/services/AirFreightControl.js` |
| Routes | `src/routes/airFreight.js` |
| Admin screen | `/admin/international/air-freight` |
| Tables (`af_*`) | `database/migrations/2027_04_04_000156_air_freight_workflow.js` (`npm run migrate`) |

## Status map (section 2.6)
`SUBMITTED → SOURCING → QUOTED → CUSTOMER_ACCEPTED → AWAITING_PAYMENT → CONFIRMED → BOOKED → PICKED_UP → AT_ORIGIN → (AWAITING_ADJUSTMENT) → READY_FOR_CARRIAGE → IN_TRANSIT → ARRIVED → (IMPORT_CLEARANCE) → RELEASED → OUT_FOR_DELIVERY | AWAITING_COLLECTION → (PARTIALLY_DELIVERED) → DELIVERED → CLOSED`.
The full table is `NEXT` in `AirConfig.js`. A blocking exception holds the current status. Admin override needs a reason and is audited.
One move is outside the table: a heavier re-weigh on a `READY_FOR_CARRIAGE` shipment returns it to `AWAITING_ADJUSTMENT` (audited as an override), so unpaid cargo cannot be tendered.

## App API
Bearer token, envelope `{success,data,message}`. Send `Idempotency-Key` (or `idempotency_key`) on retries and offline replays.
Files are multipart (pdf, png, jpg, webp). `evidence` accepts a file or a reference string where noted in the spec.

### Customer — `/api/v1/customer/air-freight`
- `GET /options`, `GET /shipments`, `GET /shipments/:id`, `GET /shipments/:id/documents/:doc/file`
- `POST /shipments` — `scope, origin_country, destination_country, origin_airport, destination_airport, commodity, declared_value, currency, ready_date, pieces[{length_cm,width_cm,height_cm,gross_kg}], shipper{name,phone,...}, consignee{...}`; door scopes add `pickup_address` / `delivery_address`; international adds `trade_terms{incoterm,named_place,duty_payer}`; special cargo adds `special[]` and `special_details{}`; `submit:false` keeps a draft
- `POST /shipments/:id/` + `submit`, `quote-decision {decision,quote_version}`, `documents {doc_type, file}`, `trade-terms {ior_name,ior_registration}`, `change-request {reason,changes}`, `authorised-collector {name,id_number}`, `claims {type,description,amount}`, `confirm-delivery`, `payment-status`
- Payment: the existing `/api/v1/payments/intents` with the `invoice_id` from the shipment's `invoices`

### Transporter — `/api/v1/partner/air-freight` (active, approved partner)
- `GET /shipments`, `GET /shipments/:id`
- `POST /shipments/:id/` + `response {decision,reason}`, `quote {airline,currency,rate_per_kg,transit_days,surcharges[],flight_legs[],minimum_charge,valid_hours}`, `confirm {decision,price}`, `airline-booking {airline,reference,cutoff_at,legs[]}`, `waybills {type,number,master_number}`, `documents`, `driver-assignment {type,driver_id}`, `terminal-receipt {pieces,evidence}`, `acceptance {screening,pieces[],rejected,note,evidence}`, `tender {accepted,reason,evidence}`, `flight-events {leg_id,type,reason,evidence}`, `reroute {legs[],reason}`, `customs {direction,status,release_ref,evidence}`, `release {evidence}`, `collection {receiver_name,id_type,id_number,evidence}`, `agent-updates {action,evidence}`, `exceptions`, `charges {kind,amount,reason,evidence}`, `invoice {invoice_ref,amount}`

### Driver — `/api/v1/driver/air-freight`
- `GET /tasks`, `GET /shipments/:id`
- `POST /tasks/:task_id/events` — `action`: pickup `arrived | picked_up {pieces,condition} | handed_over`; delivery `collected {pieces} | arrived | delivered {receiver_name,pieces,damaged} | failed {reason}`; all but `arrived` need `evidence`

## Admin configuration
Rules tab on the screen. Publishing creates a new version; existing shipments keep the version they were booked under.
Editable: volumetric divisor, rounding, minimum and tolerance weight, time windows, prohibited commodities, blocked routes, disabled airports, document requirements, cancellation fee percentages.
Default values are starting points. Check them (especially the India and customs documents) with a broker before going live.

## Additional rules (Rules tab; an empty list means no restriction)
| Key | Effect |
|---|---|
| `airlines` | enabled carriers and agents, route cover, carrier divisor and piece limit |
| `airports` | piece limit, special cargo handled, hours between handover and cut-off |
| `provider_eligibility` | route and cargo cover, licence and insurance expiry |
| `tax_rates` | tax added to the customer quote when Admin leaves tax blank |
| `auto_approve_sourcing`, `adjustment_auto_approve_max` | approval rules |
| `sla_hours` | when arrival and collection reminders fire |
| `notification_overrides` | change or switch off a notification by its title |

Also: corporate credit limits are checked before credit is approved; refunds and payouts can go to the wallet (same currency only); bookings accept `insurance`; an assigned transporter sees only its own uploads and the operational documents.

## Not done, or simpler than the specification
- **Flutter apps:** not in this repository. The APIs above still have to be wired into them.
- **Workflow stages:** fixed to the section 2.6 table. Only documents per stage are configurable.
- **Bank refunds and payouts:** recorded with a reference; no money is sent to a bank.
- **Consolidation and split:** HAWBs link to a MAWB number; a split keeps price and payout on the parent. Partial flight arrival is handled by splitting.
- **Not captured:** minimum-rate tables, GST e-invoicing, tax on weight adjustments and extra charges, data retention.
- **External systems:** no airline, customs or screening integration. Events are manual entries with source and evidence.
- The older air booking tab under International → Air Cargo Carriers is unchanged.

## Test status (31 December 2026, SQLite)
- `tests/api/air_freight.test.js`: 16 of 16 pass.
- Full suite: 561 of 577 pass, 16 fail. The same tree without the air freight changes fails the same 16 (545 of 561 pass), so they are not caused by this work.
- Not run on PostgreSQL; the screen has not been clicked through in a browser.
