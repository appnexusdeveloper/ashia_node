# ASHIA LOGISTICS - Customer Mobile App: API Endpoint List

Base URL: `/api/v1` (Node.js + Express, Flutter client). The customer mobile API routes are registered under `/api/v1`.
Common headers: `Accept-Language` (fr|en|ar), `Idempotency-Key` (booking/payment POSTs).
Rules: Express calculates all prices (Flutter never does); money = `amount_minor` + `currency`; every authenticated endpoint checks customer ownership (no IDOR).
Items marked **(new)** are additional endpoints inferred from the provided screen flows.

Source: Customer app screen flows attached in the request and the customer app specification referenced by the user.


## Express route naming and implementation status

The route names below describe the mobile API contract. Authenticated booking routes are customer-owned; draft IDs belonging to another customer return 404. Booking prices are calculated from active admin-configured tariffs and are never guessed.
---

## Step 1: Splash & Welcome
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/mobile/config` | App Config **Public** | `mobile.app.config.public` |
| GET | `/mobile/onboarding` | Onboarding Slides **Public** | `mobile.onboarding.slides.public` |
| GET | `/services?view=intro` | Service Catalogue (short) **Public** | `mobile.service.catalogue.short.public` |

## Step 2: Language, Country & Authentication
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/languages` | List Languages **Public** | `mobile.list.languages.public` |
| PATCH | `/customer/settings/language` | Save Language | `mobile.save.language` |
| GET | `/countries?search=` | List / Search Countries **Public** | `mobile.list.search.countries.public` |
| PATCH | `/customer/settings/country` | Save Country | `mobile.save.country` |
| POST | `/auth/login` | Login (email or mobile) | `mobile.login.email.or.mobile` |
| POST | `/auth/google` | Google Login **(new)** | `mobile.google.login.new` |
| POST | `/auth/register` | Register (individual / business) | `mobile.register.individual.business` |
| GET | `/legal/terms` | Terms & Conditions **Public** | `mobile.terms.conditions.public` |
| GET | `/legal/privacy` | Privacy Policy **Public** | `mobile.privacy.policy.public` |
| POST | `/customer/consents` | Record Consent | `mobile.record.consent` |
| GET | `/auth/me` | Current User | `mobile.current.user` |
| POST | `/auth/refresh` | Refresh Token **(new)** | `mobile.refresh.token.new` |
| POST | `/auth/logout` | Logout | `mobile.logout` |

## Step 3: Account Security
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| POST | `/auth/otp/request` | Request OTP | `mobile.request.otp` |
| POST | `/auth/otp/verify` | Verify OTP | `mobile.verify.otp` |
| POST | `/auth/otp/resend` | Resend OTP **(new)** | `mobile.resend.otp.new` |
| POST | `/auth/email/verification/send` | Send Email Verification Link **(new)** | `mobile.send.email.verification.link.new` |
| POST | `/auth/email/verification/resend` | Resend Verification Email **(new)** | `mobile.resend.verification.email.new` |
| GET | `/auth/email/verify/{token}` | Confirm Email Link **(new)** | `mobile.confirm.email.link.new` |
| POST | `/auth/password/forgot` | Send Reset Link | `mobile.send.reset.link` |
| POST | `/auth/password/forgot/whatsapp` | Reset via WhatsApp **(new)** | `mobile.reset.via.whatsapp.new` |
| POST | `/auth/password/reset` | Reset / Create New Password | `mobile.reset.create.new.password` |
| POST | `/auth/password/change` | Change Password | `mobile.change.password` |
| POST | `/auth/2fa/verify` | Verify 2FA | `mobile.verify.2fa` |

## Step 4: Customer Profile
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| PATCH | `/customer/account-type` | Set Account Type | `mobile.set.account.type` |
| GET | `/customer/profile` | Get Profile | `mobile.get.profile` |
| PATCH | `/customer/profile` | Update Personal Info | `mobile.update.personal.info` |
| PATCH | `/customer/profile/contact` | Update Contact Info | `mobile.update.contact.info` |
| POST | `/customer/profile/phone/verify` | Verify Alternate Phone **(new)** | `mobile.verify.alternate.phone.new` |
| GET | `/meta/industries` | List Industries | `mobile.list.industries` |
| GET | `/services` | List Services | `mobile.list.services` |
| PATCH | `/customer/preferences` | Save Preferences | `mobile.save.preferences` |
| PATCH | `/customer/profile/preferences` | Save Business Profile Preferences | `mobile.save.profile.preferences` |
| PATCH | `/customer/notification-preferences` | Notification Preferences | `mobile.notification.preferences` |

## Step 5: Business Registration & KYC
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/customer/company` | Get Company | `mobile.get.company` |
| PUT | `/customer/company` | Save Company Info | `mobile.save.company.info` |
| GET | `/meta/business-types` | Business Types | `mobile.business.types` |
| GET | `/meta/legal-entities` | Legal Entities | `mobile.legal.entities` |
| PUT | `/customer/company/registration` | Save Registration (RCCM, NIF, capital) | `mobile.save.registration.rccm.nif.capital` |
| GET | `/customer/kyc-requirements` | Required KYC Documents | `mobile.required.kyc.documents` |
| GET | `/customer/kyc-documents` | List Uploaded KYC Documents | `mobile.list.kyc.documents` |
| POST | `/customer/kyc-documents` | Upload KYC Document | `mobile.upload.kyc.document` |
| POST | `/customer/kyc-documents/{id}/replace` | Replace KYC Document | `mobile.replace.kyc.document` |
| DELETE | `/customer/kyc-documents/{id}` | Delete KYC Document | `mobile.delete.kyc.document` |
| GET | `/customer/verification` | Verification Status | `mobile.verification.status` |
| POST | `/customer/verification/resubmit` | Resubmit Documents | `mobile.resubmit.documents` |

## Step 6: Address & Location
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/customer/addresses?type=pickup\|delivery` | List Addresses |
| POST | `/customer/addresses` | Add Pickup / Delivery Address | `mobile.add.pickup.delivery.address` |
| GET | `/customer/addresses/{id}` | View Address | `mobile.view.address` |
| PATCH | `/customer/addresses/{id}` | Edit Address | `mobile.edit.address` |
| DELETE | `/customer/addresses/{id}` | Delete Address | `mobile.delete.address` |
| GET | `/countries/{code}/cities` | Cities by Country | `mobile.cities.by.country` |
| GET | `/locations/reverse-geocode?lat=&lng=` | Reverse Geocode | `mobile.reverse.geocode` |
| GET | `/locations/search?q=` | Place Search | `mobile.place.search` |
| POST | `/service-availability` | Validate Route / Address Support | `mobile.validate.route.address.support` |

## Step 7: Customer Dashboard
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/customer/dashboard` | Home Summary | `mobile.home.summary` |
| GET | `/customer/announcements` | Banners & Notices | `mobile.banners.notices` |
| GET | `/customer/dashboard/statistics?range=30d` | Shipment Statistics | `mobile.shipment.statistics` |
| GET | `/customer/dashboard/statistics/trend` | Shipment Trend | `mobile.shipment.trend` |
| GET | `/customer/dashboard/statistics/service-breakdown` | Service Breakdown | `mobile.service.breakdown` |
| GET | `/services?view=booking` | Quick Booking Services | `mobile.quick.booking.services` |
| GET | `/shipments/track/{trackingNo}` | Track by Number | `mobile.track.by.number` |
| GET | `/shipments/{id}/tracking` | Tracking Timeline | `mobile.tracking.timeline` |
| GET | `/customer/bookings?limit=` | Recent Bookings | `mobile.recent.bookings` |
| GET | `/customer/notifications` | List Notifications | `mobile.list.notifications` |
| GET | `/customer/notifications/unread-count` | Unread Count | `mobile.unread.count` |
| PATCH | `/notifications/{id}/read` | Mark Read | `mobile.mark.read` |
| PATCH | `/customer/notifications/read-all` | Mark All Read | `mobile.mark.all.read` |

## Step 8: Service Catalogue
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/services` | Catalogue | `mobile.catalogue` |
| GET | `/services/{id}` | Service Detail | `mobile.service.detail` |
| GET | `/services/{id}/sub-services` | Sub-services | `mobile.sub.services` |

## Step 9: Domestic Road Freight (Locations & Routes)
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/services/domestic_road_freight` | Service Intro | `mobile.service.intro` |
| GET | `/service-availability` | Check Availability | `mobile.check.availability` |
| GET | `/meta/delivery-types` | Delivery Types | `mobile.delivery.types` |
| POST | `/routes/calculate` | Distance, Route & ETA | `mobile.distance.route.eta` |
| POST | `/customer/bookings/drafts` | Create Draft Booking | `mobile.create.draft.booking` |
| PATCH | `/customer/bookings/drafts/{id}` | Update Draft | `mobile.update.draft` |

## Step 10: Cargo & Vehicle Selection
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/meta/cargo-categories` | Cargo Categories | `mobile.cargo.categories` |
| GET | `/meta/cargo-natures` | Cargo Natures | `mobile.cargo.natures` |
| GET | `/meta/special-handling` | Special Handling Options | `mobile.special.handling.options` |
| POST | `/cargo/calculate` | Calculate Volume | `mobile.calculate.volume` |
| GET | `/meta/vehicle-types` | Truck Types & Capacity | `mobile.truck.types.capacity` |
| GET | `/vehicles/availability` | Vehicle Availability | `mobile.vehicle.availability` |
| PUT | `/customer/bookings/drafts/{id}/cargo` | Save Cargo | `mobile.save.cargo` |
| PUT | `/customer/bookings/drafts/{id}/vehicle` | Select Vehicle | `mobile.select.vehicle` |
| POST | `/customer/bookings/drafts/{id}/photos` | Upload Cargo Photos | `mobile.upload.cargo.photos` |

## Step 11: Scheduling, Handling & Quotation
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/schedule/slots?date=&service=` | Pickup Slots | `mobile.pickup.slots` |
| PUT | `/customer/bookings/drafts/{id}/schedule` | Save Schedule | `mobile.save.schedule` |
| GET | `/meta/loading-options` | Loading Options | `mobile.loading.options` |
| GET | `/meta/unloading-options` | Unloading Options | `mobile.unloading.options` |
| PUT | `/customer/bookings/drafts/{id}/handling` | Save Loading / Unloading | `mobile.save.loading.unloading` |
| GET | `/meta/additional-services` | Additional Services | `mobile.additional.services` |
| PUT | `/customer/bookings/drafts/{id}/additional-services` | Save Add-ons | `mobile.save.add.ons` |
| GET | `/customer/bookings/drafts/{id}/review` | Booking Review | `mobile.booking.review` |
| POST | `/quotes/calculate` | Calculate Price | `mobile.calculate.price` |
| POST | `/quotes` | Request Quotation | `mobile.request.quotation` |

## Booking draft request and response contract

Create a draft as soon as the customer selects a service. `service` is required; route cities and locations may be supplied later using PATCH, so draft creation does not require `origin` or `destination`.

```http
POST /api/v1/customer/bookings/drafts
Authorization: Bearer <token>
Content-Type: application/json
```
```json
{ "service": "domestic_road_freight_ftl" }
```

Update the route and parties. The canonical contact keys are `pickup_contact_name`, `pickup_contact_phone`, `delivery_contact_name`, and `delivery_contact_phone`. Existing `origin`, `destination`, `pickup_address`, and `delivery_address` remain supported. `pickup_city` / `delivery_city` and nested `pickup` / `delivery` objects (`city`, `address`, `name`, `phone`, optional `country`) are also accepted.

```http
PATCH /api/v1/customer/bookings/drafts/{id}
```
```json
{
  "origin": "Douala",
  "destination": "Yaoundé",
  "pickup_address": "Bonabéri",
  "pickup_contact_name": "Amina N.",
  "pickup_contact_phone": "+237600000001",
  "pickup_country": "Cameroon",
  "delivery_address": "Mvan",
  "delivery_contact_name": "Paul N.",
  "delivery_contact_phone": "+237600000002",
  "delivery_country": "Cameroon",
  "delivery_type": "door_to_door"
}
```

Cargo must include a category, non-empty description, positive `weight_kg`, and a positive integer `quantity` (package count). The `packages` alias is accepted for quantity; `packages` may alternatively be an array of package objects, in which case quantities/weights are aggregated.

```http
PUT /api/v1/customer/bookings/drafts/{id}/cargo
```
```json
{
  "category": "food",
  "nature": "bagged",
  "description": "Rice bags",
  "weight_kg": 9000,
  "quantity": 9,
  "special_handling": []
}
```

Select a vehicle class served by an active tariff for this route:

```http
PUT /api/v1/customer/bookings/drafts/{id}/vehicle
{ "vehicle_class": "heavy" }
```

Schedule and handling steps:

```http
PUT /api/v1/customer/bookings/drafts/{id}/schedule
{ "pickup_date": "2027-01-15", "slot": "08:00-10:00" }

PUT /api/v1/customer/bookings/drafts/{id}/handling
{ "loading": "dock", "unloading": "forklift", "instructions": "Call on arrival" }

PUT /api/v1/customer/bookings/drafts/{id}/additional-services
{ "addons": ["insurance"] }
```

Once route and vehicle are saved, `GET /customer/bookings/drafts/{id}/review` calculates and returns the server price. The mobile review screen should use `data.pricing.total`; it does not need to call `POST /quotes/calculate` for its review display. That endpoint remains available for an explicit quote preview. If no active tariff exists, review returns `pricing: null`, a `pricing_error`, and `ready_to_submit: false`; vehicle selection and submit return a field-specific 422. No booking is created.

Example review data:

```json
{
  "route": {
    "origin": "Douala",
    "destination": "Yaoundé",
    "pickup_address": "Bonabéri",
    "pickup_contact_name": "Amina N.",
    "pickup_contact_phone": "+237600000001",
    "delivery_address": "Mvan",
    "delivery_contact_name": "Paul N.",
    "delivery_contact_phone": "+237600000002"
  },
  "cargo": { "description": "Rice bags", "weight_kg": 9000, "quantity": 9 },
  "pricing": {
    "currency": "XAF",
    "freight": 220000,
    "addons": [],
    "total": 220000,
    "tariff_id": 1
  },
  "missing_sections": [],
  "missing_fields": {},
  "pricing_error": null,
  "ready_to_submit": true
}
```

Submit with an empty JSON body. On success, the server creates the booking plus the admin-readable pickup/delivery address, cargo, transport, and current pricing records. The response includes numeric `amount` and `currency`.

```http
POST /api/v1/customer/bookings/drafts/{id}/submit
{}
```
```json
{
  "id": 123,
  "number": "BKG-92001-ABC",
  "status": "Pending",
  "amount": 220000,
  "currency": "XAF"
}
```

Incomplete route/cargo/vehicle/schedule/handling fields are returned as 422 `errors` keyed by canonical field path (for example `route.pickup_contact_name`, `cargo.weight_kg`, `cargo.quantity`, and `vehicle.vehicle_class`). Invalid or unavailable pricing is never replaced with zero or a default.

`POST /customer/bookings` is a supported one-step compatibility endpoint, but it has the same completeness and tariff requirements. It requires `service`, route/contacts/addresses, `pickup_date`, `cargo_category`, `cargo_description`, positive `weight_kg`, positive integer `quantity`, and `vehicle_class`. New wizard implementations should use the draft endpoints above.

No schema migration is required: submitted records use the existing `booking_addresses`, `booking_cargo_details`, `booking_transport_requirements`, and `booking_pricing` tables. Active routes/rates are environment data; `npm run seed` loads the existing business tariff catalogue from `database/seeders/DatabaseSeeder.js`. Do not add a tariff for an unsupported route without an approved business rate.

## Step 12: International Freight
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/services?group=international` | International Services | `mobile.international.services` |
| GET | `/countries/transit-options` | Transit Countries | `mobile.transit.countries` |
| POST | `/routes/international` | Multi-Country Route | `mobile.multi.country.route` |
| GET | `/meta/airports?search=` | Airports | `mobile.airports` |
| GET | `/meta/air-service-types` | Air Service Types | `mobile.air.service.types` |
| GET | `/meta/ports?search=` | Ports | `mobile.ports` |
| GET | `/meta/container-types` | Container Types | `mobile.container.types` |
| GET | `/service-requirements/documents?service=&route=` | Required Documents | `mobile.required.documents` |
| POST | `/customer/bookings/drafts/{id}/documents` | Upload Booking Document | `mobile.upload.booking.document` |
| GET | `/meta/hs-codes?search=` | HS Codes | `mobile.hs.codes` |
| GET | `/meta/incoterms` | Incoterms | `mobile.incoterms` |
| PUT | `/customer/bookings/drafts/{id}/customs` | Save Customs Declaration | `mobile.save.customs.declaration` |
| POST | `/quotes` | Submit International Booking Request | `mobile.submit.international.booking.request` |

## Step 13: Specialized Logistics
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/meta/parcel-service-levels` | Parcel Service Levels | `mobile.parcel.service.levels` |
| GET | `/warehouses` | Warehouses | `mobile.warehouses` |
| GET | `/meta/storage-types` | Storage Types | `mobile.storage.types` |
| GET | `/meta/storage-conditions` | Storage Conditions | `mobile.storage.conditions` |
| GET | `/meta/lifting-requirements` | Lifting Requirements | `mobile.lifting.requirements` |
| GET | `/meta/specialized-cargo-types` | Specialized Cargo Types | `mobile.specialized.cargo.types` |
| GET | `/meta/bulk-cargo-types` | Bulk Cargo Types | `mobile.bulk.cargo.types` |
| POST | `/quotes` | Submit Parcel / Warehouse / Heavy / Specialized / Bulk Request (`service_code`) | `mobile.submit.parcel.warehouse.heavy.specialized.bulk.request.service.code` |

## Step 14: Booking, Shipment & Customer Management
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| GET | `/quotes` | List Quotes | `mobile.list.quotes` |
| GET | `/quotes/{id}` | Quote Detail | `mobile.quote.detail` |
| GET | `/quotes/{id}/options` | Compare Quotes | `mobile.compare.quotes` |
| POST | `/quotes/{id}/negotiate` | Negotiate **(new)** | `mobile.negotiate.new` |
| POST | `/quotes/{id}/accept` | Accept Quote | `mobile.accept.quote` |
| POST | `/quotes/{id}/decline` | Decline Quote | `mobile.decline.quote` |
| POST | `/quotes/{id}/revision` | Request Revision | `mobile.request.revision` |
| GET | `/payments/methods` | Payment Methods | `mobile.payment.methods` |
| POST | `/payments/intents` | Create Payment | `mobile.create.payment` |
| GET | `/payments/{id}` | Payment Status | `mobile.payment.status` |
| POST | `/payments/{id}/retry` | Retry Payment | `mobile.retry.payment` |
| GET | `/customer/wallet` | Wallet Balance **(new)** | `mobile.wallet.balance.new` |
| POST | `/bookings/{id}/confirm` | Confirm Booking | `mobile.confirm.booking` |
| GET | `/customer/bookings/{id}` | Booking Detail | `mobile.booking.detail` |
| GET | `/customer/bookings/{id}/download-url` | Download Booking PDF | `mobile.download.booking.pdf` |
| GET | `/customer/shipments?status=` | My Shipments | `mobile.my.shipments` |
| GET | `/customer/shipments/{id}` | Shipment Detail | `mobile.shipment.detail` |
| GET | `/shipments/{id}/tracking` | Live Tracking & History | `mobile.live.tracking.history` |
| GET | `/customer/shipments/{id}/documents` | Shipment Documents | `mobile.shipment.documents` |
| GET | `/documents/{id}/download-url` | Document Download Link | `mobile.document.download.link` |
| GET | `/customer/shipments/{id}/pod` | Proof of Delivery | `mobile.proof.of.delivery` |
| POST | `/documents/share` | Share Documents **(new)** | `mobile.share.documents.new` |
| GET | `/customer/invoices` | List Invoices | `mobile.list.invoices` |
| GET | `/customer/invoices/{id}` | Invoice Detail | `mobile.invoice.detail` |
| GET | `/customer/payments` | Payment History | `mobile.payment.history` |
| GET | `/customer/payments/{id}/receipt` | Receipt | `mobile.receipt` |
| GET | `/customer/tickets` | List Tickets | `mobile.list.tickets` |
| POST | `/customer/tickets` | Create Ticket | `mobile.create.ticket` |
| GET | `/customer/tickets/{id}` | Ticket Conversation | `mobile.ticket.conversation` |
| POST | `/customer/tickets/{id}/messages` | Ticket Reply **(new)** | `mobile.ticket.reply.new` |
| POST | `/customer/claims` | Submit Claim | `mobile.submit.claim` |
| GET | `/customer/claims/{id}` | Claim Status | `mobile.claim.status` |
| GET | `/support/faq` | FAQ | `mobile.faq` |
| GET | `/support/contact` | Contact Info | `mobile.contact.info` |
| GET | `/customer/payment-methods` | Saved Payment Methods **(new)** | `mobile.saved.payment.methods.new` |
| POST | `/customer/payment-methods` | Add Payment Method **(new)** | `mobile.add.payment.method.new` |
| DELETE | `/customer/payment-methods/{id}` | Remove Payment Method **(new)** | `mobile.remove.payment.method.new` |
| GET | `/customer/sessions` | Active Sessions | `mobile.active.sessions` |
| DELETE | `/customer/sessions/{id}` | Terminate Session | `mobile.terminate.session` |
| POST | `/customer/account-closure` | Account Closure Request | `mobile.account.closure.request` |

## From the PDF (no dedicated screen in the images)
| Method | Endpoint | Name | Express Route Name |
|---|---|---|---|
| POST | `/bookings/{id}/modify` | Modification Request | `mobile.modification.request` |
| POST | `/bookings/{id}/reschedule` | Reschedule Request | `mobile.reschedule.request` |
| POST | `/bookings/{id}/cancel` | Cancel Booking | `mobile.cancel.booking` |
| GET | `/bookings/{id}/cancellation-policy` | Cancellation Policy | `mobile.cancellation.policy` |
| GET | `/customer/bookings/{id}/approval` | Corporate Approval Status | `mobile.corporate.approval.status` |
| GET / POST / PATCH | `/customer/corporate/users` | Corporate Users & Roles | `mobile.corporate.users.roles` |
| PATCH | `/customer/shipments/{id}/delivery-instructions` | Update Delivery Instructions / Receiver | `mobile.update.delivery.instructions.receiver` |
| GET | `/customer/account-statement` | Statement & Outstanding Balance | `mobile.statement.outstanding.balance` |
| GET | `/customer/refunds` | Refund Status | `mobile.refund.status` |
| POST | `/customer/payments/{id}/dispute` | Payment Dispute | `mobile.payment.dispute` |
| POST | `/customer/devices` | Register Push Token | `mobile.register.push.token` |

---

Standard response: `{ "success": true, "data": {} }`
Standard error: `{ "success": false, "error": { "code": "ROUTE_NOT_AVAILABLE", "message": "...", "field_errors": {}, "request_id": "req_..." } }`

